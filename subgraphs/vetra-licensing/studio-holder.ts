import { createHash, timingSafeEqual } from "node:crypto";
import type { Kysely } from "kysely";
import { isLiveEntry } from "./lifecycle.js";
import { STUDIO_APP_ID } from "./studio-app.js";

/**
 * Whether this address holds a Vetra Studio licence that is valid now. Decided
 * from the grant and lifecycle rows only our own code writes. A licence for
 * another App doesn't count: any App's owner can give those away.
 */
export async function holdsStudioLicence(db: Kysely<any>, address: string, now: string): Promise<boolean> {
  const rows = (await db
    .selectFrom("app_license_grants as g")
    .innerJoin("license_lifecycle as l", "l.license_id", "g.license_id")
    .select(["l.status as status", "l.end_at as endAt"])
    .where("g.app_id", "=", STUDIO_APP_ID)
    .where((eb: any) => eb(eb.fn("lower", ["g.user_address"]), "=", address.toLowerCase()))
    .execute()) as Array<{ status: never; endAt: string | null }>;
  return rows.some((r) => isLiveEntry(r, now));
}

const ADDRESS = /^0x[0-9a-f]{40}$/i;
const MIN_TOKEN = 32;
const digest = (value: string) => createHash("sha256").update(value).digest();
const json = (status: number, body: unknown) =>
  Response.json(body, { status, headers: { "cache-control": "no-store" } });

/**
 * POST licences/studio/check {address} -> {allowed}: the registry asks before
 * it takes a package. Behind a shared token, because addresses are public and
 * an open answer would tell anybody who our customers are.
 */
export function createStudioCheck(deps: {
  db: Kysely<any>;
  token(): string | undefined;
  now(): string;
  warn(message: string): void;
}) {
  return async (request: Request): Promise<Response> => {
    const token = deps.token()?.trim() ?? "";
    if (token.length < MIN_TOKEN) return json(503, { error: "NOT_CONFIGURED" });
    const given = /^Bearer\s+(\S+)$/i.exec(request.headers.get("authorization") ?? "")?.[1] ?? "";
    if (!timingSafeEqual(digest(given), digest(token))) return json(401, { error: "UNAUTHENTICATED" });
    const body = (await request.json().catch(() => null)) as { address?: unknown } | null;
    const address = body?.address;
    if (typeof address !== "string" || !ADDRESS.test(address)) return json(400, { error: "BAD_USER_INPUT" });
    try {
      return json(200, { allowed: await holdsStudioLicence(deps.db, address, deps.now()) });
    } catch (err) {
      deps.warn(`[licensing] studio licence check failed: ${err instanceof Error ? err.message : String(err)}`);
      return json(503, { error: "SERVICE_UNAVAILABLE" });
    }
  };
}
