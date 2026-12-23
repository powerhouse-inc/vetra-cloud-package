import { PGlite } from "@electric-sql/pglite";
import { Kysely } from "kysely";
import { PGliteDialect } from "kysely-pglite-dialect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { STUDIO_APP_ID } from "../studio-app.js";
import { createStudioCheck, holdsStudioLicence } from "../studio-holder.js";

const NOW = "2026-12-23T10:00:00.000Z";
const at = (c: string) => `0x${c.repeat(40)}`;
const TOKEN = "t".repeat(40);
let db: Kysely<any>;

beforeEach(async () => {
  db = new Kysely<any>({ dialect: new PGliteDialect(new PGlite()) });
  const table = (name: string, ...columns: string[]) =>
    columns.reduce((t, c) => t.addColumn(c, "text"), db.schema.createTable(name)).execute();
  await table("app_license_grants", "license_id", "app_id", "user_address");
  await table("license_lifecycle", "license_id", "status", "end_at");
  const rows: Array<[string, string, string, string, string | null]> = [
    ["valid", STUDIO_APP_ID, at("A"), "ACTIVE", "2027-01-01T00:00:00.000Z"],
    ["old", STUDIO_APP_ID, at("a"), "EXPIRED", "2026-07-01T00:00:00.000Z"],
    ["over", STUDIO_APP_ID, at("b"), "ACTIVE", "2026-12-01T00:00:00.000Z"],
    ["revoked", STUDIO_APP_ID, at("c"), "REVOKED", null],
    ["app", "another-app", at("d"), "ACTIVE", null],
    ["open", STUDIO_APP_ID, at("e"), "ACTIVE", null],
  ];
  for (const [license_id, app_id, user_address, status, end_at] of rows) {
    await db.insertInto("app_license_grants").values({ license_id, app_id, user_address }).execute();
    await db.insertInto("license_lifecycle").values({ license_id, status, end_at }).execute();
  }
  await db
    .insertInto("app_license_grants")
    .values({ license_id: "unrecorded", app_id: STUDIO_APP_ID, user_address: at("f") })
    .execute();
});
afterEach(() => db.destroy());

it("counts only a Studio licence that is valid now", async () => {
  const holds = (c: string) => holdsStudioLicence(db, at(c), NOW);
  expect(await holds("a")).toBe(true);
  expect(await holds("A")).toBe(true);
  expect(await holds("e")).toBe(true);
  for (const c of ["b", "c", "d", "f", "9"]) expect(await holds(c), c).toBe(false);
});

describe("the check for the registry", () => {
  const ask = (body: unknown, token: string | null = TOKEN, configured: string | undefined = TOKEN) =>
    createStudioCheck({ db, token: () => configured, now: () => NOW, warn: vi.fn() })(
      new Request("https://x/check", {
        method: "POST",
        headers: token === null ? {} : { authorization: `Bearer ${token}` },
        body: typeof body === "string" ? body : JSON.stringify(body),
      }),
    );

  it("answers yes or no and nothing else", async () => {
    const yes = await ask({ address: at("a") });
    expect([yes.status, await yes.json(), yes.headers.get("cache-control")]).toEqual([200, { allowed: true }, "no-store"]);
    expect(await (await ask({ address: at("b") })).json()).toEqual({ allowed: false });
  });

  it("tells nobody without the token who holds a licence", async () => {
    for (const token of [null, "wrong", ""]) {
      const res = await ask({ address: at("a") }, token);
      expect(res.status).toBe(401);
      expect(await res.text()).not.toContain("allowed");
    }
  });

  it("is off without a token of decent length", async () => {
    for (const configured of ["", "short"]) {
      expect((await ask({ address: at("a") }, configured, configured)).status).toBe(503);
    }
  });

  it("refuses what isn't an address", async () => {
    for (const body of [{}, { address: "bob" }, { address: 1 }, "no json", "null"]) {
      expect((await ask(body)).status).toBe(400);
    }
  });

  it("says it can't tell when the database fails, never no", async () => {
    await db.schema.dropTable("license_lifecycle").execute();
    expect((await ask({ address: at("a") })).status).toBe(503);
  });
});
