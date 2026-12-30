import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { Kysely, sql } from "kysely";
import { PGliteDialect } from "kysely-pglite-dialect";
import { up } from "./migrations.js";
import type { DB } from "./schema.js";
import { VetraCloudEnvironmentProcessor } from "./processor.js";
import { getTenantId } from "./gitops.js";

const removedFromGit = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("./gitops.js", async (original) => ({
  ...(await original<object>()),
  deleteEnvironmentFromGitops: removedFromGit,
}));

let db: Kysely<DB>;
beforeEach(async () => {
  db = new Kysely<DB>({ dialect: new PGliteDialect(new PGlite()) });
  await up(db as Kysely<any>);
});
afterEach(async () => {
  await db.destroy();
});

const ENV_TYPE = "powerhouse/vetra-cloud-environment";

const purgeTenant = vi.fn(async () => ({ envVars: 1, secrets: 1 }));
function processor() {
  const dispatch = { execute: vi.fn() };
  const documentView = { get: vi.fn() };
  return new VetraCloudEnvironmentProcessor(db, dispatch as never, documentView as never, { purgeTenant } as never);
}

/** One environment operation whose resulting state is `global`. */
function envOp(documentId: string, global: Record<string, unknown>) {
  return {
    operation: { index: 0, action: { type: "SET_LABEL", input: {}, context: {} } },
    context: { documentType: ENV_TYPE, documentId, resultingState: JSON.stringify({ global }) },
  } as never;
}

const state = (owner: string, label: string) => ({
  owner,
  label,
  genericSubdomain: "shop",
  status: "READY",
  packages: [],
  services: [],
});

describe("processor: a tenantId already deployed by another environment is refused", () => {
  // Same subdomain and same first 8 id characters: the same tenantId.
  const VICTIM = "abcdef12-0000-victim";
  const ATTACKER = "abcdef12-9999-attacker";

  it("does not project the colliding environment, and logs it", async () => {
    expect(getTenantId("shop", VICTIM)).toBe(getTenantId("shop", ATTACKER));
    const p = processor();
    await p.onOperations([envOp(VICTIM, state("0x5555555555555555555555555555555555555555", "Victim"))]);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await p.onOperations([envOp(ATTACKER, state("0x2222222222222222222222222222222222222222", "Attacker"))]);
    } finally {
      error.mockRestore();
    }
    const rows = await db.selectFrom("environments").select(["id", "owner", "tenantId"]).execute();
    expect(rows).toStrictEqual([{ id: VICTIM, owner: "0x5555555555555555555555555555555555555555", tenantId: "shop-abcdef12" }]);
  });

  it("keeps updating the environment that owns the tenantId", async () => {
    const p = processor();
    await p.onOperations([envOp(VICTIM, state("0x5555555555555555555555555555555555555555", "Victim"))]);
    await p.onOperations([envOp(VICTIM, state("0x5555555555555555555555555555555555555555", "Renamed"))]);
    const row = await db.selectFrom("environments").select(["name"]).executeTakeFirstOrThrow();
    expect(row.name).toBe("Renamed");
  });

  it("does not move an existing environment onto another's tenantId", async () => {
    const p = processor();
    await p.onOperations([envOp(VICTIM, state("0x5555555555555555555555555555555555555555", "Victim"))]);
    await p.onOperations([envOp(ATTACKER, { ...state("0x2222222222222222222222222222222222222222", "A"), genericSubdomain: "other" })]);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await p.onOperations([envOp(ATTACKER, state("0x2222222222222222222222222222222222222222", "A"))]);
    } finally {
      error.mockRestore();
    }
    const attacker = await db
      .selectFrom("environments")
      .select(["tenantId"])
      .where("id", "=", ATTACKER)
      .executeTakeFirstOrThrow();
    expect(attacker.tenantId).toBe("other-abcdef12");
  });
});

describe("processor: tenantId collisions only refuse a newcomer", () => {
  it("legacy rows already sharing a tenantId both keep updating (no freeze)", async () => {
    await db.insertInto("environments").values([
      { id: "abcdef12-0000-a", tenantId: "shop-abcdef12", subdomain: "shop", owner: "0x1111111111111111111111111111111111111111" },
      { id: "abcdef12-0000-b", tenantId: "shop-abcdef12", subdomain: "shop", owner: "0x3333333333333333333333333333333333333333" },
    ] as never).execute();
    const p = processor();
    await p.onOperations([envOp("abcdef12-0000-a", state("0x1111111111111111111111111111111111111111", "A2"))]);
    await p.onOperations([envOp("abcdef12-0000-b", state("0x3333333333333333333333333333333333333333", "B2"))]);
    const rows = await db.selectFrom("environments").select(["id", "name"]).orderBy("id").execute();
    expect(rows).toStrictEqual([
      { id: "abcdef12-0000-a", name: "A2" },
      { id: "abcdef12-0000-b", name: "B2" },
    ]);
  });
});

describe("processor: a drive DELETE_NODE never destroys tenant configuration", () => {
  const deleteNode = (id: string, error?: string) =>
    ({
      operation: { index: 0, action: { type: "DELETE_NODE", input: { id }, context: {} }, ...(error ? { error } : {}) },
      context: { documentType: "powerhouse/document-drive", documentId: "someone-elses-drive" },
    }) as never;

  beforeEach(() => {
    purgeTenant.mockClear();
    removedFromGit.mockClear();
  });

  const victim = () =>
    db.insertInto("environments").values({ id: "victim", tenantId: "t-victim", owner: "0x4444444444444444444444444444444444444444", subdomain: "shop" } as never).execute();
  const ids = () => db.selectFrom("environments").select("id").execute();
  /** The reactor's own record of its documents, as in its database. */
  const inReactor = async (documentId: string, isDeleted: boolean) => {
    await sql`create schema if not exists reactor`.execute(db);
    await sql`create table if not exists reactor."DocumentSnapshot" ("documentId" text, "isDeleted" boolean)`.execute(db);
    await sql`insert into reactor."DocumentSnapshot" values (${documentId}, ${isDeleted})`.execute(db);
  };

  it("of a live environment changes nothing: any drive's writer can name any document", async () => {
    await victim();
    await inReactor("victim", false);
    await processor().onOperations([deleteNode("victim")]);
    expect(await ids()).toStrictEqual([{ id: "victim" }]);
    expect(removedFromGit).not.toHaveBeenCalled();
    expect(purgeTenant).not.toHaveBeenCalled();
  });

  it("removes the environment once its document is deleted, its variables stay for the proven deletion", async () => {
    await victim();
    await inReactor("victim", true);
    await processor().onOperations([deleteNode("victim")]);
    expect(await ids()).toStrictEqual([]);
    expect(removedFromGit).toHaveBeenCalledWith(getTenantId("shop", "victim"));
    expect(purgeTenant).not.toHaveBeenCalled();
  });

  it("changes nothing when the reactor can't tell", async () => {
    await victim();
    await processor().onOperations([deleteNode("victim")]);
    expect(await ids()).toStrictEqual([{ id: "victim" }]);
    expect(removedFromGit).not.toHaveBeenCalled();
  });

  it("a failed DELETE_NODE (operation error) changes nothing", async () => {
    await db.insertInto("environments").values({ id: "victim", tenantId: "t-victim", owner: "0x4444444444444444444444444444444444444444" } as never).execute();
    await processor().onOperations([deleteNode("victim", "node not found")]);
    expect(await db.selectFrom("environments").select("id").execute()).toStrictEqual([{ id: "victim" }]);
    expect(purgeTenant).not.toHaveBeenCalled();
  });
});
