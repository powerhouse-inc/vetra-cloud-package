/**
 * Who may have an environment deployed.
 *
 * The website asks for a licence before it creates one, but the document can
 * be written through the API as well, and an environment runs whatever code it
 * names inside our cluster. On 2026-12-08 somebody without a licence did just
 * that. So nothing is deployed until one of these is known:
 *
 *  - Vetra made it: the Studio pool, a licence for the Studio, or an App whose
 *    owner has a Studio licence names it in tables only our own code writes;
 *  - somebody with a valid Vetra Studio licence, or an admin, signed an
 *    operation on it.
 *
 * What the document says about itself (its owner, its App, who manages it)
 * proves nothing: whoever creates it chooses the state it starts with, and the
 * recorded protection owner follows that.
 */
import type { Kysely } from "kysely";
import { createHash } from "node:crypto";
import { createSignatureVerifier, fetchDelegationCredential } from "@renown/sdk/node";
import { childLogger } from "document-model";
import { holdsStudioLicence } from "../../subgraphs/vetra-licensing/studio-holder.js";
import { STUDIO_APP_ID } from "../../subgraphs/vetra-licensing/studio-app.js";

const logger = childLogger(["vetra-cloud-environment-deploy-gate"]);

export const APPROVALS_TABLE = "environment_deploy_approvals";
/** Older ones say nothing about who asks now. */
export const SIGNATURE_MAX_AGE_MS = 15 * 60_000;
/** Our own code may write its row only after it approved the environment. */
export const RECHECK_AFTER_MS = [2_000, 5_000, 15_000, 45_000, 120_000] as const;

export type DeployGateMode = "enforce" | "report" | "off";

/** VETRA_DEPLOY_GATE: `report` only logs what would be refused. */
export function deployGateMode(env: NodeJS.ProcessEnv = process.env): DeployGateMode {
  const value = env.VETRA_DEPLOY_GATE?.trim().toLowerCase();
  return value === "report" || value === "off" ? value : "enforce";
}

/**
 * VETRA_DEPLOY_LICENCE=enforce: a signature counts only with a valid Vetra
 * Studio licence. Until then any licence, also a lapsed one, still counts and
 * the log names whom the stricter rule would refuse.
 */
export type DeployLicenceMode = "enforce" | "report";
export const deployLicenceMode = (env: NodeJS.ProcessEnv = process.env): DeployLicenceMode =>
  env.VETRA_DEPLOY_LICENCE?.trim().toLowerCase() === "enforce" ? "enforce" : "report";

/** The parts of an operation the gate reads. */
export interface SignedOperation {
  action?: {
    id?: string;
    timestampUtcMs?: string;
    type: string;
    scope?: string;
    input?: unknown;
    context?: {
      signer?: {
        app?: { key?: string };
        user?: { address?: string; networkId?: string; chainId?: number };
        signatures?: unknown[];
      };
    };
  };
}

export interface DeployGateDeps {
  /** The environments' own namespace: poolState, and the approvals. */
  db: Kysely<any>;
  licensingDb: Kysely<any>;
  appsDb: Kysely<any>;
  /** Whether the wallet let this key sign for it, and still does. */
  delegated(address: string, chainId: number, appDid: string): Promise<boolean>;
  admins(): string[];
  now(): number;
  licence: DeployLicenceMode;
}

export interface DeployGate {
  /** Remembers an operation somebody with a licence signed. */
  observe(documentId: string, operation: SignedOperation): Promise<void>;
  /** Why the environment may be deployed; null when nothing says so. */
  reason(documentId: string): Promise<string | null>;
}

const UNDEFINED_TABLE = "42P01";

/** The first row, or nothing where the table isn't there (yet). */
async function first<T>(query: Promise<T | undefined>): Promise<T | undefined> {
  try {
    return await query;
  } catch (err) {
    if ((err as { code?: unknown }).code === UNDEFINED_TABLE) return undefined;
    throw err;
  }
}

/** JSON with sorted keys and without `undefined`, as signatures are made over. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((v) => canonical(v === undefined ? null : v)).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value).filter(([, v]) => v !== undefined);
    entries.sort(([a], [b]) => (a < b ? -1 : 1));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/**
 * What a signature of format v2 covers (document-model's action-signature.ts,
 * from Powerhouse 6.3 on, which this package doesn't have yet): the document,
 * the whole action and the wallet, so that one can't stand in for another.
 */
function coveredHash(documentId: string, action: NonNullable<SignedOperation["action"]>): string {
  const signer = action.context?.signer;
  const preimage = canonical([
    "v2",
    documentId,
    "main",
    action.scope,
    action.type,
    action.id,
    action.timestampUtcMs,
    action.input,
    signer?.user?.address ?? "",
    signer?.user?.networkId ?? "",
    signer?.user?.chainId ?? 0,
    signer?.app?.key ?? "",
  ]);
  return `v2:${createHash("sha256").update(preimage).digest("base64url")}`;
}

/**
 * Who signed an operation on this document just now, or null. Checks that the
 * signature covers this very action, that it is fresh, that the key made it,
 * and that the wallet it speaks for gave that key the right to.
 */
export async function signerOf(
  documentId: string,
  operation: SignedOperation,
  deps: Pick<DeployGateDeps, "delegated" | "now">,
): Promise<string | null> {
  const action = operation.action;
  const signer = action?.context?.signer;
  const address = signer?.user?.address?.toLowerCase();
  const key = signer?.app?.key;
  const signature = signer?.signatures?.at(-1);
  if (!action || !address || !key || !Array.isArray(signature)) return null;
  const [timestamp, , hash] = signature as string[];
  const age = deps.now() - Number(timestamp) * 1000;
  if (!Number.isFinite(age) || Math.abs(age) > SIGNATURE_MAX_AGE_MS) return null;
  if (hash !== coveredHash(documentId, action)) return null;
  try {
    const verify = createSignatureVerifier(true);
    if (!(await verify(operation as never, key))) return null;
  } catch {
    return null;
  }
  const chainId = Number(signer?.user?.chainId) || 1;
  return (await deps.delegated(address, chainId, key)) ? address : null;
}

export function createDeployGate(deps: DeployGateDeps): DeployGate {
  const { db, licensingDb, appsDb } = deps;

  /** Has, or had, a licence: what a lapsed one still allows is the keeper's. */
  const licensed = async (address: string): Promise<boolean> =>
    deps.admins().includes(address) ||
    !!(await first(
      licensingDb
        .selectFrom("app_license_grants")
        .select("license_id")
        // An App's owner gives away licences for that App, to themselves too.
        .where("app_id", "=", STUDIO_APP_ID)
        .where((eb: any) => eb(eb.fn("lower", ["user_address"]), "=", address))
        .executeTakeFirst(),
    ));

  /** Whether the owner of an App may have environments made for it. */
  const mayPublish = async (address: string | null | undefined): Promise<boolean> => {
    const owner = address?.toLowerCase();
    if (!owner) return false;
    if (deps.admins().includes(owner)) return true;
    if (await first(holdsStudioLicence(licensingDb, owner, new Date(deps.now()).toISOString()))) return true;
    return deps.licence !== "enforce" && (await licensed(owner));
  };

  /** Whether this signer may have something new deployed. */
  const mayDeploy = async (documentId: string, address: string): Promise<boolean> => {
    if (deps.admins().includes(address)) return true;
    if (await first(holdsStudioLicence(licensingDb, address, new Date(deps.now()).toISOString()))) return true;
    if (deps.licence === "enforce" || !(await licensed(address))) return false;
    logger.warn(`Would refuse environment ${documentId}: ${address} has no valid Vetra Studio licence`);
    return true;
  };

  const approval = (documentId: string) =>
    db
      .selectFrom(APPROVALS_TABLE)
      .select("reason")
      .where("document_id", "=", documentId)
      .executeTakeFirst() as Promise<{ reason: string } | undefined>;

  const approve = (documentId: string, reason: string) =>
    db
      .insertInto(APPROVALS_TABLE)
      .values({ document_id: documentId, reason, approved_at: new Date(deps.now()).toISOString() })
      .onConflict((oc: any) => oc.column("document_id").doNothing())
      .execute();

  /** An App's environment counts only while the App's owner has a licence. */
  const appOwner = async (documentId: string): Promise<string | null> => {
    const app = (id: string) =>
      first(
        appsDb.selectFrom("apps").select("owner_address").where("id", "=", id).executeTakeFirst(),
      ) as Promise<{ owner_address: string | null } | undefined>;
    const production = (await first(
      appsDb
        .selectFrom("apps")
        .select("owner_address")
        .where("production_environment_id", "=", documentId)
        .executeTakeFirst(),
    )) as { owner_address: string | null } | undefined;
    if (production) return production.owner_address;
    for (const table of ["app_previews", "instances"]) {
      const row = (await first(
        appsDb
          .selectFrom(table)
          .select("app_id")
          .where("environment_id", "=", documentId)
          .executeTakeFirst(),
      )) as { app_id: string } | undefined;
      if (row) return (await app(row.app_id))?.owner_address ?? null;
    }
    return null;
  };

  const madeByVetra = async (documentId: string): Promise<string | null> => {
    const pooled = (await db
      .selectFrom("environments")
      .select(["poolState", "claimedBy"])
      .where("id", "=", documentId)
      .executeTakeFirst()) as { poolState: string | null; claimedBy: string | null } | undefined;
    if (pooled?.poolState || pooled?.claimedBy) return "studio pool";
    for (const table of ["license_environments", "app_warm_pool"]) {
      const row = await first(
        licensingDb
          .selectFrom(table)
          .select("app_id")
          .where("environment_id", "=", documentId)
          .executeTakeFirst(),
      );
      if (!row) continue;
      const { app_id: appId } = row as { app_id: string };
      // The Studio is Vetra's own App; any other one is as good as its owner.
      if (appId === STUDIO_APP_ID) return table;
      const app = (await first(
        appsDb.selectFrom("apps").select("owner_address").where("id", "=", appId).executeTakeFirst(),
      )) as { owner_address: string | null } | undefined;
      return (await mayPublish(app?.owner_address)) ? table : null;
    }
    return (await mayPublish(await appOwner(documentId))) ? "app of a licensed owner" : null;
  };

  return {
    async observe(documentId, operation) {
      if (!operation.action?.context?.signer?.user?.address) return;
      if (await approval(documentId)) return;
      const address = await signerOf(documentId, operation, deps);
      if (!address || !(await mayDeploy(documentId, address))) return;
      await approve(documentId, `signed by ${address}`);
      logger.info(`Environment ${documentId} may be deployed: signed by ${address}`);
    },
    async reason(documentId) {
      const known = await approval(documentId);
      if (known) return known.reason;
      const reason = await madeByVetra(documentId);
      if (reason) await approve(documentId, reason);
      return reason;
    },
  };
}

/**
 * The approvals' table. Made for the first time, it takes over the
 * environments that run already: those of a licensed owner or an admin, and
 * those from a pool. The others have to show a reason like any new one.
 */
export async function setUpDeployGate(
  db: Kysely<any>,
  licensingDb: Kysely<any>,
  admins: string[],
  now: number,
): Promise<number> {
  const exists = (await db.introspection.getTables()).some((t) => t.name === APPROVALS_TABLE);
  if (exists) return 0;
  await db.schema
    .createTable(APPROVALS_TABLE)
    .ifNotExists()
    .addColumn("document_id", "varchar(255)", (c) => c.primaryKey())
    .addColumn("reason", "varchar(255)", (c) => c.notNull())
    .addColumn("approved_at", "varchar(32)", (c) => c.notNull())
    .execute();
  const grants =
    (await first(
      licensingDb
        .selectFrom("app_license_grants")
        .select("user_address")
        .execute() as Promise<Array<{ user_address: string | null }>>,
    )) ?? [];
  const known = new Set([...admins, ...grants.map((g) => g.user_address?.toLowerCase())]);
  const rows = (await db
    .selectFrom("environments")
    .select(["id", "owner", "status", "poolState"])
    .execute()) as Array<{ id: string; owner: string | null; status: string | null; poolState: string | null }>;
  const take = rows.filter(
    (r) => r.status && r.status !== "DRAFT" && (r.poolState || (r.owner && known.has(r.owner.toLowerCase()))),
  );
  for (const row of take) {
    await db
      .insertInto(APPROVALS_TABLE)
      .values({ document_id: row.id, reason: "ran before the check", approved_at: new Date(now).toISOString() })
      .onConflict((oc: any) => oc.column("document_id").doNothing())
      .execute();
  }
  return take.length;
}

/** The addresses in ADMINS, in lower case. */
export const adminsFromEnv = (env: NodeJS.ProcessEnv = process.env): string[] =>
  (env.ADMINS ?? "")
    .split(",")
    .map((a) => a.trim().toLowerCase())
    .filter(Boolean);

/** Asks Renown whether a wallet lets a key sign for it. */
export const delegatedByRenown: DeployGateDeps["delegated"] = async (address, chainId, appDid) =>
  !!(await fetchDelegationCredential({
    address,
    chainId,
    appDid,
    ...(process.env.RENOWN_WEB_URL ? { baseUrl: process.env.RENOWN_WEB_URL } : {}),
    verifySignature: true,
  }).catch(() => undefined));
