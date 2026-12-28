import { PGlite } from "@electric-sql/pglite";
import { Kysely } from "kysely";
import { PGliteDialect } from "kysely-pglite-dialect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { up } from "./migrations.js";
import { VetraCloudEnvironmentProcessor } from "./processor.js";
import type { DB } from "./schema.js";

const synced = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("./gitops.js", async (original) => ({
  ...(await original<object>()),
  syncEnvironment: synced,
}));

let db: Kysely<DB>;
beforeEach(async () => {
  synced.mockReset();
  db = new Kysely<DB>({ dialect: new PGliteDialect(new PGlite()) });
  await up(db as Kysely<any>);
});
afterEach(async () => {
  await db.destroy();
});

const state = (subdomain: string, status = "DRAFT", label = "pl") => ({
  owner: "0xstranger",
  label,
  genericSubdomain: subdomain,
  status,
  packages: [],
  services: [],
});
const op = (documentId: string, global: object) =>
  ({
    operation: { index: 0, action: { type: "SET_LABEL", input: {}, context: {} } },
    context: {
      documentType: "powerhouse/vetra-cloud-environment",
      documentId,
      resultingState: JSON.stringify({ global }),
    },
  }) as never;
const processor = (taken: ((tenantId: string) => Promise<boolean>) | null = async () => false) =>
  new VetraCloudEnvironmentProcessor(
    db,
    { execute: vi.fn() } as never,
    { get: vi.fn(async () => ({ state: { global: { status: "CHANGES_PUSHED" } } })) } as never,
    null, null, null, null, null, "enforce", null,
    taken,
  );
const rows = () => db.selectFrom("environments").select(["id", "tenantId", "deployedAt"]).execute();

describe("an environment nobody but its maker believes in", () => {
  it("isn't recorded under an id no document gets", async () => {
    for (const id of ["system!!!!!", "hgkjozte!!!!!b", "api@@@@@@@@"]) {
      await processor().onOperations([op(id, state("kube"))]);
    }
    expect(await rows()).toEqual([]);
  });

  it("isn't recorded under the name of something that runs already", async () => {
    const taken = vi.fn(async (tenantId: string) => tenantId === "kube-system");
    await processor(taken).onOperations([op("system", state("kube"))]);
    expect(taken).toHaveBeenCalledWith("kube-system");
    expect(await rows()).toEqual([]);
  });

  it("isn't recorded either when that can't be told", async () => {
    const p = processor(async () => {
      throw new Error("no answer");
    });
    await p.onOperations([op("abcdef12-0", state("shop"))]);
    expect(await rows()).toEqual([]);
  });
});

describe("a real environment", () => {
  it("is recorded, and goes on being so once it runs under its name", async () => {
    const taken = vi.fn(async () => false);
    const p = processor(taken);
    await p.onOperations([op("abcdef12-0", state("shop"))]);
    taken.mockResolvedValue(true);
    await p.onOperations([op("abcdef12-0", state("shop", "READY", "Shop"))]);
    expect(await rows()).toHaveLength(1);
    expect(taken).toHaveBeenCalledTimes(1);
  });

  it("counts as deployed once Vetra deployed it, whatever its document says", async () => {
    const p = processor();
    await p.onOperations([op("abcdef12-0", state("shop", "READY"))]);
    expect((await rows())[0].deployedAt).toBeNull();
    synced.mockRejectedValueOnce(new Error("git is away"));
    await p.onOperations([op("abcdef12-0", state("shop", "CHANGES_APPROVED"))]);
    expect((await rows())[0].deployedAt).toBeNull();
    await p.onOperations([op("abcdef12-0", state("shop", "CHANGES_APPROVED"))]);
    const first = (await rows())[0].deployedAt;
    expect(first).not.toBeNull();
    await p.onOperations([op("abcdef12-0", state("shop", "CHANGES_APPROVED", "New"))]);
    expect((await rows())[0].deployedAt).toEqual(first);
  });

  it("counts as deployed, too, when it was before this was noted; a draft doesn't", async () => {
    await db.schema.alterTable("environments").dropColumn("deployedAt").execute();
    await db
      .insertInto("environments")
      .values([
        { id: "runs", status: "READY" },
        { id: "sleeps", status: "STOPPED" },
        { id: "forged", status: "DRAFT" },
      ] as never)
      .execute();
    await up(db as Kysely<any>);
    const deployed = (await rows()).filter((r) => r.deployedAt).map((r) => r.id);
    expect(deployed.sort()).toEqual(["runs", "sleeps"]);
    // Only once: a later start says nothing about who came since.
    await db.insertInto("environments").values({ id: "later", status: "READY" } as never).execute();
    await up(db as Kysely<any>);
    expect((await rows()).find((r) => r.id === "later")?.deployedAt).toBeNull();
  });
});
