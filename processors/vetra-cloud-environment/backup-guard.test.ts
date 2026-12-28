import { PGlite } from "@electric-sql/pglite";
import { Kysely } from "kysely";
import { PGliteDialect } from "kysely-pglite-dialect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type DatabaseCluster, noBackupOf, STOP_AGAIN_AFTER_MS } from "./backup-guard.js";
import { up } from "./migrations.js";
import { VetraCloudEnvironmentProcessor } from "./processor.js";
import type { DB } from "./schema.js";

const synced = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("./gitops.js", async (original) => ({
  ...(await original<object>()),
  syncEnvironment: synced,
}));

const NOW = Date.parse("2026-12-28T16:00:00Z");
const database = (archiving: string | null, last: string | null, backup = true): DatabaseCluster => ({
  metadata: { name: "shop-pg" },
  spec: backup ? { backup: { barmanObjectStore: {} } } : {},
  status: {
    conditions: archiving ? [{ type: "ContinuousArchiving", status: archiving }] : [],
    ...(last && { lastSuccessfulBackup: last }),
  },
});

describe("why a database must not be removed", () => {
  it("is nothing with a backup of last night and every change since", () => {
    expect(noBackupOf([database("True", "2026-12-28T02:00:23Z")], NOW)).toBeNull();
  });

  it("is that changes aren't saved, or no full backup is there, or an old one", () => {
    expect(noBackupOf([database("False", "2026-12-28T02:00:23Z")], NOW)).toMatch(/changes/);
    expect(noBackupOf([database(null, "2026-12-28T02:00:23Z")], NOW)).toMatch(/changes/);
    expect(noBackupOf([database("True", null)], NOW)).toMatch(/never/);
    expect(noBackupOf([database("True", "2026-11-10T02:00:39Z")], NOW)).toMatch(/2026-11-10/);
  });

  it("is nothing without a database, or for one that is meant to have no backup", () => {
    expect(noBackupOf([], NOW)).toBeNull();
    expect(noBackupOf([database(null, null, false)], NOW)).toBeNull();
  });
});

describe("terminating an environment", () => {
  let db: Kysely<DB>;
  beforeEach(async () => {
    synced.mockClear();
    db = new Kysely<DB>({ dialect: new PGliteDialect(new PGlite()) });
    await up(db as Kysely<any>);
  });
  afterEach(async () => {
    vi.useRealTimers();
    await db.destroy();
  });

  const run = async (missing: (tenantId: string) => Promise<string | null>) => {
    const global = {
      label: "Shop",
      genericSubdomain: "shop",
      status: "TERMINATING",
      packages: [],
      services: [],
    };
    const processor = new VetraCloudEnvironmentProcessor(
      db,
      { execute: vi.fn() } as never,
      { get: vi.fn(async () => ({ state: { global } })) } as never,
      null, null, null, null, null, "enforce",
      missing,
    );
    await processor.onOperations([
      {
        operation: { index: 0, action: { type: "TERMINATE_ENVIRONMENT", input: {}, context: {} } },
        context: {
          documentType: "powerhouse/vetra-cloud-environment",
          documentId: "abcdef12-0000",
          resultingState: JSON.stringify({ global }),
        },
      } as never,
    ]);
    return processor;
  };

  it("goes ahead once its database has a backup", async () => {
    const missing = vi.fn(async () => null);
    await run(missing);
    expect(missing).toHaveBeenCalledWith("shop-abcdef12");
    expect(synced).toHaveBeenCalledTimes(1);
  });

  it("waits while there is none, and looks again", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const missing = vi.fn<() => Promise<string | null>>(async () => "never backed up");
    const processor = await run(missing);
    expect(synced).not.toHaveBeenCalled();
    missing.mockResolvedValue(null);
    await vi.advanceTimersByTimeAsync(STOP_AGAIN_AFTER_MS);
    vi.useRealTimers();
    await vi.waitFor(() => expect(synced).toHaveBeenCalledTimes(1));
    await processor.onDisconnect();
  });

  it("waits, too, when it can't be told", async () => {
    const processor = await run(async () => {
      throw new Error("no answer");
    });
    expect(synced).not.toHaveBeenCalled();
    await processor.onDisconnect();
  });
});
