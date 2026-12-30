import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { MemoryKeyStorage, RenownCryptoBuilder } from "@renown/sdk/node";
import { createHash } from "node:crypto";
import { Kysely } from "kysely";
import { PGliteDialect } from "kysely-pglite-dialect";
import {
  APPROVALS_TABLE,
  createDeployGate,
  type DeployGateDeps,
  deployGateMode,
  deployLicenceMode,
  setUpDeployGate,
  type SignedOperation,
} from "./deploy-gate.js";
import { up } from "./migrations.js";
import { STUDIO_APP_ID } from "../../subgraphs/vetra-licensing/studio-app.js";
import { VetraCloudEnvironmentProcessor } from "./processor.js";

const synced = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("./gitops.js", async (original) => ({
  ...(await original<typeof import("./gitops.js")>()),
  syncEnvironment: synced,
}));

const NOW = Date.parse("2026-12-23T10:00:00.000Z");
const HOLDER = `0x${"a".repeat(40)}`;
const STRANGER = `0x${"b".repeat(40)}`;
const ADMIN = `0x${"c".repeat(40)}`;
const LAPSED = `0x${"d".repeat(40)}`;
const CUSTOMER = `0x${"e".repeat(40)}`;

let db: Kysely<any>;
let licensingDb: Kysely<any>;
let appsDb: Kysely<any>;
let deps: DeployGateDeps;
const fresh = () => new Kysely<any>({ dialect: new PGliteDialect(new PGlite()) });

beforeEach(async () => {
  synced.mockClear();
  [db, licensingDb, appsDb] = [fresh(), fresh(), fresh()];
  await up(db);
  const table = (on: Kysely<any>, name: string, ...columns: string[]) =>
    columns
      .reduce((t, c) => t.addColumn(c, "text"), on.schema.createTable(name))
      .execute();
  await table(licensingDb, "app_license_grants", "license_id", "app_id", "user_address");
  await table(licensingDb, "license_lifecycle", "license_id", "status", "end_at");
  await table(licensingDb, "license_environments", "environment_id", "app_id");
  await table(licensingDb, "app_warm_pool", "environment_id", "app_id");
  await table(appsDb, "apps", "id", "owner_address", "production_environment_id");
  await table(appsDb, "app_previews", "environment_id", "app_id");
  await licensingDb
    .insertInto("app_license_grants")
    // As a wallet writes it, with capitals.
    .values([
      { license_id: "l", app_id: STUDIO_APP_ID, user_address: `0x${"A".repeat(40)}` },
      { license_id: "old", app_id: STUDIO_APP_ID, user_address: LAPSED },
      { license_id: "other", app_id: "some-app", user_address: CUSTOMER },
    ])
    .execute();
  await licensingDb
    .insertInto("license_lifecycle")
    .values([
      { license_id: "l", status: "ACTIVE", end_at: "2027-01-01T00:00:00.000Z" },
      // Over, but not yet recorded as such.
      { license_id: "old", status: "ACTIVE", end_at: "2026-12-01T00:00:00.000Z" },
      { license_id: "other", status: "ACTIVE", end_at: null },
    ])
    .execute();
  await setUpDeployGate(db, licensingDb, [ADMIN], NOW);
  deps = { db, licensingDb, appsDb, delegated: async () => true, admins: () => [ADMIN], now: () => NOW, licence: "enforce" };
});
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all([db, licensingDb, appsDb].map((d) => d.destroy()));
});

/** An approval signed as vetra.io signs it (format v2). */
async function signed(documentId: string, address: string, at = NOW): Promise<SignedOperation> {
  const crypto = await new RenownCryptoBuilder().withKeyPairStorage(new MemoryKeyStorage()).build();
  const user = { address, networkId: "eip155", chainId: 1 };
  const action = { id: "op", type: "APPROVE_CHANGES", scope: "global", input: {}, timestampUtcMs: new Date(at).toISOString() };
  const preimage = JSON.stringify([
    "v2", documentId, "main", action.scope, action.type, action.id, action.timestampUtcMs, action.input,
    user.address, user.networkId, user.chainId, crypto.did,
  ]);
  const tuple = [(at / 1000).toFixed(0), crypto.did, `v2:${createHash("sha256").update(preimage).digest("base64url")}`, "prev"];
  const text = tuple.join("");
  const bytes = await crypto.sign(new TextEncoder().encode(`\u0019Signed Operation:\n${text.length}${text}`));
  const signature = [...tuple, `0x${Buffer.from(bytes).toString("hex")}`];
  return { action: { ...action, context: { signer: { app: { key: crypto.did }, user, signatures: [signature] } } } };
}

describe("a reason to deploy", () => {
  const after = async (operation: SignedOperation, id = "env") => {
    const gate = createDeployGate(deps);
    await gate.observe(id, operation);
    return gate.reason(id);
  };

  it("is the signature of somebody with a licence, or of an admin", async () => {
    expect(await after(await signed("env", HOLDER))).toBe(`signed by ${HOLDER}`);
    expect(await after(await signed("env2", ADMIN), "env2")).toContain(ADMIN);
  });

  it("isn't a lapsed Studio licence, nor one for somebody's App", async () => {
    for (const address of [LAPSED, CUSTOMER]) {
      expect(await after(await signed("env", address))).toBeNull();
    }
  });

  it("is still a lapsed Studio licence while the stricter rule only reports", async () => {
    deps.licence = "report";
    for (const address of [LAPSED]) {
      expect(await after(await signed(address, address), address)).toBe(`signed by ${address}`);
    }
    expect(await after(await signed("env", STRANGER))).toBeNull();
  });

  it("doesn't take back an approval when the licence ends", async () => {
    const gate = createDeployGate(deps);
    await gate.observe("env", await signed("env", HOLDER));
    await licensingDb.updateTable("license_lifecycle").set({ status: "EXPIRED" }).execute();
    expect(await gate.reason("env")).toBe(`signed by ${HOLDER}`);
  });

  it("stays, also when a later operation is the server's own", async () => {
    await after(await signed("env", HOLDER));
    expect(await after({ action: { type: "APPROVE_CHANGES" } })).toBe(`signed by ${HOLDER}`);
  });

  it("isn't a stranger's signature, an unsigned operation, or a claimed address", async () => {
    expect(await after(await signed("env", STRANGER))).toBeNull();
    expect(await after({ action: { type: "APPROVE_CHANGES" } })).toBeNull();
    const claimed = await signed("env", STRANGER);
    claimed.action!.context!.signer!.user!.address = HOLDER;
    expect(await after(claimed)).toBeNull();
  });

  it("isn't a signature for another environment, another command, or of long ago", async () => {
    expect(await after(await signed("other", HOLDER))).toBeNull();
    const changed = await signed("env", HOLDER);
    changed.action!.input = { more: true };
    expect(await after(changed)).toBeNull();
    expect(await after(await signed("env", HOLDER, NOW - 3_600_000))).toBeNull();
  });

  it("isn't a key the wallet never let sign for it", async () => {
    deps.delegated = async () => false;
    expect(await after(await signed("env", HOLDER))).toBeNull();
  });

  it("is that Vetra's own tables name the environment", async () => {
    const gate = createDeployGate(deps);
    await licensingDb.insertInto("license_environments").values({ environment_id: "l1", app_id: STUDIO_APP_ID }).execute();
    await licensingDb.insertInto("app_warm_pool").values({ environment_id: "w1", app_id: STUDIO_APP_ID }).execute();
    await db.insertInto("environments").values({ id: "p1", poolState: "WARMING" }).execute();
    for (const id of ["l1", "w1", "p1"]) expect(await gate.reason(id)).not.toBeNull();
    expect(await gate.reason("nobody")).toBeNull();
  });

  it("is a licence or a spare of an App only when the App's owner has a Studio licence", async () => {
    await appsDb
      .insertInto("apps")
      .values([
        { id: "good", owner_address: `0x${"A".repeat(40)}` },
        { id: "admins", owner_address: ADMIN },
        { id: "some-app", owner_address: CUSTOMER },
        { id: "lapsed", owner_address: LAPSED },
        { id: "nobodys", owner_address: null },
      ])
      .execute();
    for (const table of ["license_environments", "app_warm_pool"])
      await licensingDb
        .insertInto(table)
        .values(["good", "admins", "some-app", "lapsed", "nobodys", "unknown"].map((app_id) => ({ environment_id: `${table}-${app_id}`, app_id })))
        .execute();
    const gate = createDeployGate(deps);
    for (const table of ["license_environments", "app_warm_pool"]) {
      for (const app of ["good", "admins"]) expect(await gate.reason(`${table}-${app}`), app).toBe(table);
      // "some-app" is owned by somebody who gave themselves its licence.
      for (const app of ["some-app", "lapsed", "nobodys", "unknown"]) expect(await gate.reason(`${table}-${app}`), app).toBeNull();
    }
  });

  it("isn't a licence for somebody's App, also while the stricter rule only reports", async () => {
    deps.licence = "report";
    await appsDb.insertInto("apps").values({ id: "some-app", owner_address: CUSTOMER, production_environment_id: "e9" }).execute();
    expect(await createDeployGate(deps).reason("e9")).toBeNull();
    expect(await after(await signed("env", CUSTOMER))).toBeNull();
  });

  it("is an App only when its owner has a licence", async () => {
    await appsDb
      .insertInto("apps")
      .values([
        { id: "a", owner_address: HOLDER, production_environment_id: "e1" },
        { id: "b", owner_address: STRANGER, production_environment_id: "e2" },
      ])
      .execute();
    await appsDb.insertInto("app_previews").values({ environment_id: "e3", app_id: "a" }).execute();
    const gate = createDeployGate(deps);
    expect(await gate.reason("e1")).not.toBeNull();
    expect(await gate.reason("e3")).not.toBeNull();
    expect(await gate.reason("e2")).toBeNull();
  });
});

it("takes over what runs already, but not what nobody with a licence owns", async () => {
  await db.schema.dropTable(APPROVALS_TABLE).execute();
  await db
    .insertInto("environments")
    .values([
      { id: "runs", owner: HOLDER, status: "READY" },
      { id: "sleeps", owner: HOLDER, status: "STOPPED" },
      { id: "pool", owner: null, status: "READY", poolState: "AVAILABLE" },
      { id: "draft", owner: HOLDER, status: "DRAFT" },
      { id: "attack", owner: STRANGER, status: "STOPPED" },
    ])
    .execute();
  expect(await setUpDeployGate(db, licensingDb, [ADMIN], NOW)).toBe(3);
  expect(await setUpDeployGate(db, licensingDb, [ADMIN], NOW)).toBe(0);
  const gate = createDeployGate(deps);
  expect(await gate.reason("sleeps")).not.toBeNull();
  expect(await gate.reason("draft")).toBeNull();
  expect(await gate.reason("attack")).toBeNull();
});

describe("the processor", () => {
  const state = (owner: string | null, status = "CHANGES_APPROVED") => ({
    owner, label: "pt", genericSubdomain: "pt", status, packages: [], services: [],
  });
  const op = (documentId: string, global: object, operation: SignedOperation = { action: { type: "APPROVE_CHANGES" } }) =>
    ({
      operation: { index: 0, ...operation },
      context: { documentType: "powerhouse/vetra-cloud-environment", documentId, resultingState: JSON.stringify({ global }) },
    }) as never;
  const make = (current: object, mode: "enforce" | "report" = "enforce") =>
    new VetraCloudEnvironmentProcessor(
      db, { execute: vi.fn() } as never, { get: vi.fn(async () => ({ state: { global: current } })) } as never,
      null, null, null, null, createDeployGate(deps), mode,
    );

  it("doesn't deploy what was done on 2026-12-08, nor under a customer's name", async () => {
    // Unsigned, and with whatever owner the sender put in.
    for (const owner of [STRANGER, HOLDER]) {
      const p = make(state(owner));
      await p.onOperations([op(`env-${owner}`, state(owner))]);
      await p.onDisconnect();
    }
    expect(synced).not.toHaveBeenCalled();
  });

  it("deploys what somebody with a licence approved", async () => {
    await make(state(HOLDER)).onOperations([op("env", state(HOLDER), await signed("env", HOLDER))]);
    expect(synced).toHaveBeenCalledTimes(1);
  });

  it("looks again for a row Vetra writes a little later", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const p = make(state(null));
    await p.onOperations([op("late", state(null))]);
    expect(synced).not.toHaveBeenCalled();
    await licensingDb.insertInto("license_environments").values({ environment_id: "late", app_id: STUDIO_APP_ID }).execute();
    await vi.advanceTimersByTimeAsync(2_000);
    vi.useRealTimers();
    await vi.waitFor(() => expect(synced).toHaveBeenCalledTimes(1));
  });

  it("only tells in report mode, and still puts things to sleep", async () => {
    await make(state(STRANGER), "report").onOperations([op("env", state(STRANGER))]);
    expect(synced).toHaveBeenCalledTimes(1);
    await make(state(STRANGER, "STOPPED")).onOperations([op("env", state(STRANGER, "STOPPED"))]);
    expect(synced).toHaveBeenCalledTimes(2);
  });

  it("stops an environment that is terminated, whoever asked for it", async () => {
    const dying = state(STRANGER, "TERMINATING");
    await make(dying).onOperations([op("env", dying)]);
    expect(synced).toHaveBeenCalledTimes(1);
  });
});

it("is on unless it is told otherwise", () => {
  expect(deployGateMode({})).toBe("enforce");
  expect(deployGateMode({ VETRA_DEPLOY_GATE: "typo" })).toBe("enforce");
  expect(deployGateMode({ VETRA_DEPLOY_GATE: "report" })).toBe("report");
});

it("only reports the stricter licence rule unless told to enforce it", () => {
  expect(deployLicenceMode({})).toBe("report");
  expect(deployLicenceMode({ VETRA_DEPLOY_LICENCE: "enforce" })).toBe("enforce");
});
