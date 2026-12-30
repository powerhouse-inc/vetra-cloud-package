import { PGlite } from "@electric-sql/pglite";
import { createPresignedHeader, protocolVersionsFor } from "document-model";
import { Kysely } from "kysely";
import { PGliteDialect } from "kysely-pglite-dialect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { up } from "./migrations.js";
import { getTenantId } from "./gitops.js";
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
  owner: "0x1111111111111111111111111111111111111111",
  label,
  genericSubdomain: subdomain,
  status,
  packages: [],
  services: [],
});
const TYPE = "powerhouse/vetra-cloud-environment";
/** Headers the reactor holds, by document. */
const headers = new Map<string, object>();
/** The id of a new document, whose header says how it came about. */
const newDocument = () => {
  const header = createPresignedHeader(undefined, TYPE, protocolVersionsFor("v2-required"));
  headers.set(header.id, header);
  return header.id;
};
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
    {
      get: vi.fn(async (id: string) => ({
        header: headers.get(id),
        state: { global: { status: "CHANGES_PUSHED" } },
      })),
    } as never,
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

  it("isn't recorded under an id its maker chose", async () => {
    const taken = vi.fn(async () => false);
    // Any of these would run in a namespace of the maker's choice.
    const chosen = ["system", "-------------------------------------system", crypto.randomUUID()];
    for (const id of chosen) {
      headers.set(id, { ...createPresignedHeader(id, TYPE), sig: { publicKey: {}, nonce: "x" } });
      await processor(taken).onOperations([op(id, state("kube"))]);
    }
    // Nor with a header that belongs to another document.
    const real = newDocument();
    const other = `${real.slice(0, 8)}${newDocument().slice(8)}`;
    headers.set(other, { ...headers.get(real), id: other });
    await processor(taken).onOperations([op(other, state("kube"))]);
    expect(await rows()).toEqual([]);
  });

  it("isn't recorded under the name of something that runs already", async () => {
    const taken = vi.fn(async () => true);
    const id = newDocument();
    await processor(taken).onOperations([op(id, state("kube"))]);
    expect(taken).toHaveBeenCalledWith(getTenantId("kube", id));
    expect(await rows()).toEqual([]);
  });

  it("isn't recorded either when that can't be told", async () => {
    const p = processor(async () => {
      throw new Error("no answer");
    });
    await p.onOperations([op(newDocument(), state("shop"))]);
    expect(await rows()).toEqual([]);
  });
});

describe("a real environment", () => {
  it("is recorded, and goes on being so once it runs under its name", async () => {
    const taken = vi.fn(async () => false);
    const p = processor(taken);
    const id = newDocument();
    await p.onOperations([op(id, state("shop"))]);
    taken.mockResolvedValue(true);
    await p.onOperations([op(id, state("shop", "READY", "Shop"))]);
    expect(await rows()).toHaveLength(1);
    expect(taken).toHaveBeenCalledTimes(1);
  });

  it("from before ids were derived stays, also under a new subdomain", async () => {
    const id = crypto.randomUUID();
    await db
      .insertInto("environments")
      .values({ id, tenantId: getTenantId("shop", id), status: "READY", deployedAt: new Date() } as never)
      .execute();
    await processor().onOperations([op(id, state("shop", "READY"))]);
    await processor().onOperations([op(id, state("store", "READY"))]);
    expect((await rows())[0].tenantId).toBe(getTenantId("store", id));
  });

  it("from before ids were derived is read again when the table is built anew", async () => {
    await processor(null).onOperations([op(crypto.randomUUID(), state("shop", "READY"))]);
    expect(await rows()).toHaveLength(1);
  });

  it("counts as deployed once Vetra deployed it, whatever its document says", async () => {
    const p = processor();
    const id = newDocument();
    await p.onOperations([op(id, state("shop", "READY"))]);
    expect((await rows())[0].deployedAt).toBeNull();
    synced.mockRejectedValueOnce(new Error("git is away"));
    await p.onOperations([op(id, state("shop", "CHANGES_APPROVED"))]);
    expect((await rows())[0].deployedAt).toBeNull();
    await p.onOperations([op(id, state("shop", "CHANGES_APPROVED"))]);
    const first = (await rows())[0].deployedAt;
    expect(first).not.toBeNull();
    await p.onOperations([op(id, state("shop", "CHANGES_APPROVED", "New"))]);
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
