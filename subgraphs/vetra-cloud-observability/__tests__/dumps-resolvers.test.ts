import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { Kysely } from "kysely";
import { PGliteDialect } from "kysely-pglite-dialect";
import { up } from "../db/migrations.js";
import type { ObservabilityDB } from "../db/schema.js";
import { DumpsRepo } from "../dumps/repo.js";
import { RestoresRepo } from "../dumps/restore-repo.js";
import {
  createDumpResolvers,
  type DumpResolverDeps,
} from "../dumps/resolvers.js";

const TENANT = "tenant-1";

let db: Kysely<ObservabilityDB>;
let repo: DumpsRepo;
let restores: RestoresRepo;
let createJob: Mock<DumpResolverDeps["createJob"]>;
let deleteJob: Mock<DumpResolverDeps["deleteJob"]>;
let presign: Mock<DumpResolverDeps["presign"]>;
let deleteObject: Mock<DumpResolverDeps["deleteObject"]>;
let deps: DumpResolverDeps;

function envDbStub(envOwner: string | null, status = "READY") {
  return {
    selectFrom: () => ({
      select: () => ({
        where() {
          return this;
        },
        executeTakeFirst: async () =>
          envOwner === null
            ? undefined
            : { id: "doc-1", tenantId: TENANT, owner: envOwner, status },
      }),
    }),
  };
}

beforeEach(async () => {
  const pglite = new PGlite();
  db = new Kysely<ObservabilityDB>({ dialect: new PGliteDialect(pglite) });
  await up(db);
  repo = new DumpsRepo(db);
  restores = new RestoresRepo(db);

  createJob = vi.fn(async () => "pgdump-abc");
  deleteJob = vi.fn(async () => undefined);
  presign = vi.fn(async () => "https://signed.example/dump");
  deleteObject = vi.fn(async () => undefined);

  deps = {
    repo,
    restores,
    envDb: envDbStub("0xAbC") as never,
    createJob,
    deleteJob,
    presign,
    deleteObject,
    image: "img:1",
    bucket: "powerhouse-env-dumps",
    s3Endpoint: "https://s3",
    s3AccessKey: "TESTACCESS",
    s3SecretKey: "TESTSECRET",
  };
});
afterEach(async () => db.destroy());

describe("requestEnvironmentDump", () => {
  it("keeps only the newest 5 manual dumps", async () => {
    const resolvers = createDumpResolvers(deps);
    const ids: string[] = [];
    for (let i = 0; i < 6; i++) {
      const d = await resolvers.Mutation.requestEnvironmentDump(
        null,
        { tenantId: TENANT },
        { user: { address: "0xabc" } },
      );
      ids.push(d.id);
      await repo.markReady(d.id, `${TENANT}/${d.id}.dump`, 1, new Date());
      await new Promise((r) => setTimeout(r, 2));
    }
    const left = (await repo.listBySource(TENANT, "MANUAL")).map((r) => r.id);
    expect(left).toHaveLength(5);
    expect(left).not.toContain(ids[0]);
    expect(deleteObject).toHaveBeenCalledWith(`${TENANT}/${ids[0]}.dump`);
  });

  it("creates a PENDING dump as the owner", async () => {
    const resolvers = createDumpResolvers(deps);
    const dump = await resolvers.Mutation.requestEnvironmentDump(
      null,
      { tenantId: TENANT },
      { user: { address: "0xabc" } },
    );
    expect(dump.status).toBe("PENDING");
    expect(dump.source).toBe("MANUAL");
    expect(createJob).toHaveBeenCalledTimes(1);
    expect(createJob.mock.calls[0][0]).toBe(TENANT);
  });

  it("rejects non-owner", async () => {
    const resolvers = createDumpResolvers(deps);
    await expect(
      resolvers.Mutation.requestEnvironmentDump(
        null,
        { tenantId: TENANT },
        { user: { address: "0xdef" } },
      ),
    ).rejects.toThrow("FORBIDDEN");
    expect(createJob).not.toHaveBeenCalled();
  });

  it("rejects unauthenticated", async () => {
    const resolvers = createDumpResolvers(deps);
    await expect(
      resolvers.Mutation.requestEnvironmentDump(
        null,
        { tenantId: TENANT },
        {},
      ),
    ).rejects.toThrow("UNAUTHENTICATED");
  });

  it("rejects when env doesn't exist", async () => {
    deps = { ...deps, envDb: envDbStub(null) as never };
    const resolvers = createDumpResolvers(deps);
    await expect(
      resolvers.Mutation.requestEnvironmentDump(
        null,
        { tenantId: TENANT },
        { user: { address: "0xabc" } },
      ),
    ).rejects.toThrow("ENV_NOT_FOUND");
  });

  it("marks the row FAILED and rethrows when Job creation fails", async () => {
    createJob.mockRejectedValueOnce(new Error("k8s exploded"));
    const resolvers = createDumpResolvers(deps);
    await expect(
      resolvers.Mutation.requestEnvironmentDump(
        null,
        { tenantId: TENANT },
        { user: { address: "0xabc" } },
      ),
    ).rejects.toThrow("k8s exploded");
    const list = await repo.listByTenant(TENANT);
    expect(list[0].status).toBe("FAILED");
    expect(list[0].errorMessage).toContain("k8s exploded");
  });
});

describe("environmentDumps query", () => {
  it("returns dumps with presigned URL when READY and not expired", async () => {
    const d = await repo.create({
      documentId: "doc-1",
      tenantId: TENANT,
      requestedBy: "0xabc",
      now: new Date(),
    });
    await repo.markReady(d.id, `${TENANT}/${d.id}.dump`, 12345, new Date());

    const resolvers = createDumpResolvers(deps);
    const list = await resolvers.Query.environmentDumps(
      null,
      { tenantId: TENANT },
      { user: { address: "0xabc" } },
    );
    expect(list).toHaveLength(1);
    expect(list[0].status).toBe("READY");
    expect(list[0].downloadUrl).toBe("https://signed.example/dump");
    expect(list[0].sizeBytes).toBe(12345);
    expect(presign).toHaveBeenCalledWith(`${TENANT}/${d.id}.dump`);
  });

  it("omits the URL for expired READY dumps", async () => {
    const past = new Date("2026-01-01T00:00:00Z");
    const d = await repo.create({
      documentId: "doc-1",
      tenantId: TENANT,
      requestedBy: "0xabc",
      now: past,
    });
    await repo.markReady(d.id, `${TENANT}/${d.id}.dump`, 12345, past);

    const resolvers = createDumpResolvers(deps);
    const list = await resolvers.Query.environmentDumps(
      null,
      { tenantId: TENANT },
      { user: { address: "0xabc" } },
    );
    expect(list[0].downloadUrl).toBeNull();
    expect(presign).not.toHaveBeenCalled();
  });

  it("omits the URL for non-READY dumps", async () => {
    await repo.create({
      documentId: "doc-1",
      tenantId: TENANT,
      requestedBy: "0xabc",
      now: new Date(),
    });
    const resolvers = createDumpResolvers(deps);
    const list = await resolvers.Query.environmentDumps(
      null,
      { tenantId: TENANT },
      { user: { address: "0xabc" } },
    );
    expect(list[0].status).toBe("PENDING");
    expect(list[0].downloadUrl).toBeNull();
  });

  it("rejects non-owner", async () => {
    const resolvers = createDumpResolvers(deps);
    await expect(
      resolvers.Query.environmentDumps(
        null,
        { tenantId: TENANT },
        { user: { address: "0xdef" } },
      ),
    ).rejects.toThrow("FORBIDDEN");
  });
});

describe("cancelEnvironmentDump", () => {
  async function seed(jobName: string | null = "pgdump-x") {
    const d = await repo.create({
      documentId: "doc-1",
      tenantId: TENANT,
      requestedBy: "0xabc",
      now: new Date(),
    });
    if (jobName) await repo.setJobName(d.id, jobName);
    return d;
  }

  it("deletes the Job and marks the row FAILED", async () => {
    const d = await seed("pgdump-x");
    const resolvers = createDumpResolvers(deps);

    const result = await resolvers.Mutation.cancelEnvironmentDump(
      null,
      { dumpId: d.id },
      { user: { address: "0xabc" } },
    );

    expect(deleteJob).toHaveBeenCalledWith(TENANT, "pgdump-x");
    expect(result.status).toBe("FAILED");
    expect(result.errorMessage).toBe("Cancelled by user");
  });

  it("skips Job deletion when jobName is null (race window)", async () => {
    const d = await seed(null);
    const resolvers = createDumpResolvers(deps);

    const result = await resolvers.Mutation.cancelEnvironmentDump(
      null,
      { dumpId: d.id },
      { user: { address: "0xabc" } },
    );

    expect(deleteJob).not.toHaveBeenCalled();
    expect(result.status).toBe("FAILED");
  });

  it("returns terminal rows unchanged (no-op for READY/FAILED)", async () => {
    const d = await seed("pgdump-x");
    await repo.markReady(d.id, `${TENANT}/${d.id}.dump`, 100, new Date());
    const resolvers = createDumpResolvers(deps);

    const result = await resolvers.Mutation.cancelEnvironmentDump(
      null,
      { dumpId: d.id },
      { user: { address: "0xabc" } },
    );

    expect(deleteJob).not.toHaveBeenCalled();
    expect(result.status).toBe("READY");
  });

  it("rejects non-owner", async () => {
    const d = await seed();
    const resolvers = createDumpResolvers(deps);
    await expect(
      resolvers.Mutation.cancelEnvironmentDump(
        null,
        { dumpId: d.id },
        { user: { address: "0xdef" } },
      ),
    ).rejects.toThrow("FORBIDDEN");
    expect(deleteJob).not.toHaveBeenCalled();
  });

  it("throws DUMP_NOT_FOUND for unknown id", async () => {
    const resolvers = createDumpResolvers(deps);
    await expect(
      resolvers.Mutation.cancelEnvironmentDump(
        null,
        { dumpId: "nope" },
        { user: { address: "0xabc" } },
      ),
    ).rejects.toThrow("DUMP_NOT_FOUND");
  });
});

describe("restoreEnvironmentDump", () => {
  const owner = { user: { address: "0xabc" } };

  async function readyDump(source: "MANUAL" | "SCHEDULED" = "MANUAL") {
    const d = await repo.create({ documentId: "doc-1", tenantId: TENANT, requestedBy: "0xabc", now: new Date(), source });
    await repo.markReady(d.id, `${TENANT}/${d.id}.dump`, 1, new Date());
    return d;
  }

  it("starts a tracked restore with a PRE_RESTORE safety dump", async () => {
    const target = await readyDump("SCHEDULED");
    const resolvers = createDumpResolvers(deps);
    const restore = await resolvers.Mutation.restoreEnvironmentDump(null, { dumpId: target.id }, owner);
    expect(restore.status).toBe("SAFETY_DUMP");
    expect(restore.dumpId).toBe(target.id);
    const safety = await repo.getById(restore.safetyDumpId);
    expect(safety?.source).toBe("PRE_RESTORE");
    expect(safety?.requestedBy).toBe("0xabc");
    expect(createJob).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["unauthenticated", {}, "UNAUTHENTICATED"],
    ["a non-owner", { user: { address: "0xdef" } }, "FORBIDDEN"],
  ])("rejects %s", async (_l, ctx, code) => {
    const target = await readyDump();
    const resolvers = createDumpResolvers(deps);
    await expect(resolvers.Mutation.restoreEnvironmentDump(null, { dumpId: target.id }, ctx)).rejects.toThrow(code);
    expect(createJob).not.toHaveBeenCalled();
  });

  it("rejects an unknown dump", async () => {
    const resolvers = createDumpResolvers(deps);
    await expect(resolvers.Mutation.restoreEnvironmentDump(null, { dumpId: "nope" }, owner)).rejects.toThrow("DUMP_NOT_FOUND");
  });

  it("rejects a dump that isn't READY", async () => {
    const d = await repo.create({ documentId: "doc-1", tenantId: TENANT, requestedBy: "0xabc", now: new Date() });
    await repo.markFailed(d.id, "x", new Date());
    const resolvers = createDumpResolvers(deps);
    await expect(resolvers.Mutation.restoreEnvironmentDump(null, { dumpId: d.id }, owner)).rejects.toThrow("DUMP_NOT_READY");
  });

  it("rejects an expired dump", async () => {
    const d = await repo.create({ documentId: "doc-1", tenantId: TENANT, requestedBy: "0xabc", now: new Date("2026-01-01T00:00:00Z") });
    await repo.markReady(d.id, `${TENANT}/${d.id}.dump`, 1, new Date("2026-01-01T00:00:00Z"));
    const resolvers = createDumpResolvers(deps);
    await expect(resolvers.Mutation.restoreEnvironmentDump(null, { dumpId: d.id }, owner)).rejects.toThrow("DUMP_EXPIRED");
  });

  it("rejects when the environment isn't running", async () => {
    const target = await readyDump();
    deps = { ...deps, envDb: envDbStub("0xAbC", "STOPPED") as never };
    const resolvers = createDumpResolvers(deps);
    await expect(resolvers.Mutation.restoreEnvironmentDump(null, { dumpId: target.id }, owner)).rejects.toThrow("ENV_NOT_READY");
  });

  it("rejects a second restore while one is active", async () => {
    const target = await readyDump();
    const resolvers = createDumpResolvers(deps);
    const first = await resolvers.Mutation.restoreEnvironmentDump(null, { dumpId: target.id }, owner);
    await repo.markReady(first.safetyDumpId, `${TENANT}/s.dump`, 1, new Date());
    await expect(resolvers.Mutation.restoreEnvironmentDump(null, { dumpId: target.id }, owner)).rejects.toThrow("RESTORE_IN_PROGRESS");
  });

  it("rejects while another dump is in flight, without stopping anything", async () => {
    const target = await readyDump();
    await repo.create({ documentId: "doc-1", tenantId: TENANT, requestedBy: "scheduler", now: new Date(), source: "SCHEDULED" });
    const resolvers = createDumpResolvers(deps);
    await expect(resolvers.Mutation.restoreEnvironmentDump(null, { dumpId: target.id }, owner)).rejects.toThrow("DUMP_IN_PROGRESS");
    expect(await restores.activeForTenant(TENANT)).toBeNull();
  });

  it("blocks manual dumps while a restore is active", async () => {
    const target = await readyDump();
    const resolvers = createDumpResolvers(deps);
    const r = await resolvers.Mutation.restoreEnvironmentDump(null, { dumpId: target.id }, owner);
    await repo.markReady(r.safetyDumpId, `${TENANT}/s.dump`, 1, new Date());
    await expect(resolvers.Mutation.requestEnvironmentDump(null, { tenantId: TENANT }, owner)).rejects.toThrow("RESTORE_IN_PROGRESS");
  });

  it("lists the tenant's restores for the owner only", async () => {
    const target = await readyDump();
    const resolvers = createDumpResolvers(deps);
    await resolvers.Mutation.restoreEnvironmentDump(null, { dumpId: target.id }, owner);
    const list = await resolvers.Query.environmentRestores(null, { tenantId: TENANT }, owner);
    expect(list).toHaveLength(1);
    expect(list[0].status).toBe("SAFETY_DUMP");
    await expect(
      resolvers.Query.environmentRestores(null, { tenantId: TENANT }, { user: { address: "0xdef" } }),
    ).rejects.toThrow("FORBIDDEN");
  });
});
