import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { Kysely } from "kysely";
import { PGliteDialect } from "kysely-pglite-dialect";
import { ensureAttachmentSigningSecret, getTenantId, syncEnvironment } from "./gitops.js";
import { up } from "./migrations.js";
import type { DB } from "./schema.js";
import type { VetraCloudEnvironmentState } from "../../document-models/vetra-cloud-environment/index.js";
import { ATTACHMENT_SIGNING_KEY } from "../../subgraphs/vetra-apps/settings/names.js";
import { up as upSecrets } from "../../subgraphs/vetra-cloud-secrets/db/migrations.js";
import type { SecretsDB } from "../../subgraphs/vetra-cloud-secrets/db/schema.js";
import type { OpenBaoTransitClient } from "../../subgraphs/vetra-cloud-secrets/openbao-transit.js";
import {
  createSecretsService,
  type SecretsService,
} from "../../subgraphs/vetra-cloud-secrets/services/secrets-service.js";

// A platform Switchboard refuses every download Connect starts without
// PH_ATTACHMENT_URL_SIGNING_SECRET (503). Vetra makes one per environment, at
// a sync that restarts its Switchboard anyway.

type Service = VetraCloudEnvironmentState["services"][number];
const service = (type: Service["type"], over: Partial<Service> = {}): Service => ({
  type,
  prefix: type.toLowerCase().replace("_", "-"),
  enabled: true,
  url: null,
  status: "ACTIVE",
  version: "v6.3.21",
  config: null,
  selectedRessource: null,
  ...over,
});

function state(over: Partial<VetraCloudEnvironmentState> = {}): VetraCloudEnvironmentState {
  return {
    owner: null,
    ownerOrgId: null,
    orgOperators: [],
    label: "shop",
    genericSubdomain: "calm-wolf",
    genericBaseDomain: "vetra.io",
    customDomain: { enabled: false, domain: null, dnsRecords: [] },
    defaultPackageRegistry: "https://registry.vetra.io",
    services: [service("SWITCHBOARD"), service("CONNECT")],
    fusion: null,
    packages: [],
    status: "CHANGES_APPROVED",
    apexService: null,
    autoUpdateChannel: null,
    runtimeConfig: null,
    studioInstanceId: null,
    backupSchedule: null,
    managedBy: null,
    app: null,
    ...over,
  };
}

const DOC = "abcdef12-0000-0000-0000-000000000000";
const TENANT = getTenantId("calm-wolf", DOC);
const VALUES = `tenants/${TENANT}/powerhouse-values.yaml`;
const NEXT = [service("SWITCHBOARD", { version: "v6.3.22" }), service("CONNECT")];

const git = (args: string[], cwd: string) =>
  execFileSync("git", args, { cwd, encoding: "utf-8" }).trim();

function setupRemote(root: string): string {
  const bare = join(root, "remote.git");
  mkdirSync(bare, { recursive: true });
  git(["init", "--bare", "--initial-branch=main", "."], bare);
  const seed = join(root, "seed");
  mkdirSync(seed, { recursive: true });
  git(["init", "--initial-branch=main", "."], seed);
  git(["config", "user.name", "seed"], seed);
  git(["config", "user.email", "seed@test"], seed);
  writeFileSync(join(seed, "README.md"), "seed\n", "utf-8");
  git(["add", "."], seed);
  git(["commit", "-m", "seed"], seed);
  git(["push", bare, "main"], seed);
  return bare;
}

describe("the Switchboard's attachment signing secret", () => {
  let root: string;
  let bare: string;
  let db: Kysely<DB>;
  let secretsDb: Kysely<SecretsDB>;
  let secrets: SecretsService;
  let logged: string[];
  const encrypt = vi.fn();
  const transit = {
    ensureTenantKey: vi.fn(async () => undefined),
    encrypt,
  } as unknown as OpenBaoTransitClient;

  beforeEach(async () => {
    db = new Kysely<DB>({ dialect: new PGliteDialect(new PGlite()) });
    await up(db as Kysely<any>);
    secretsDb = new Kysely<SecretsDB>({ dialect: new PGliteDialect(new PGlite()) });
    await upSecrets(secretsDb as Kysely<any>);
    encrypt.mockReset().mockImplementation(async (_t: string, value: string) => `vault:v1:${value}`);
    secrets = createSecretsService({ db: secretsDb, transit });
    root = mkdtempSync(join(tmpdir(), "gitops-signing-test-"));
    bare = setupRemote(root);
    for (const k of ["GITOPS_REPO_PATH", "GITOPS_REMOTE", "GITOPS_GITHUB_PAT"]) vi.stubEnv(k, undefined);
    vi.stubEnv("GITOPS_REPO_URL", bare);
    vi.stubEnv("GITOPS_BRANCH", "main");
    vi.stubEnv("GITOPS_WORK_DIR", join(root, "work"));
    logged = [];
    for (const m of ["debug", "info", "log", "warn", "error"] as const)
      vi.spyOn(console, m).mockImplementation((...a: unknown[]) => void logged.push(a.map(String).join(" ")));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await db.destroy();
    await secretsDb.destroy();
    rmSync(root, { recursive: true, force: true });
  });

  const stored = async (): Promise<string | null> => {
    const row = await secretsDb
      .selectFrom("tenant_secrets")
      .select("ciphertext")
      .where("tenantId", "=", TENANT)
      .where("key", "=", ATTACHMENT_SIGNING_KEY)
      .executeTakeFirst();
    return row?.ciphertext?.replace("vault:v1:", "") ?? null;
  };
  const sync = (over: Partial<VetraCloudEnvironmentState> = {}, s: SecretsService | null = secrets) =>
    syncEnvironment(db, state(over), DOC, s);
  /** What runs today: deployed before Vetra made this secret. */
  const deployedBefore = (over: Partial<VetraCloudEnvironmentState> = {}) => sync(over, null);
  const values = () => git(["show", `main:${VALUES}`], bare);
  /** Changes what is deployed: an older or a later Vetra rendered it. */
  const rendered = (change: (yaml: string) => string) => {
    const dir = mkdtempSync(join(root, "other-"));
    git(["clone", "--quiet", "--branch", "main", bare, "."], dir);
    const after = change(values());
    expect(after).not.toBe(values());
    writeFileSync(join(dir, VALUES), `${after}\n`, "utf-8");
    git(["-c", "user.name=other", "-c", "user.email=other@test", "commit", "-qam", "other render"], dir);
    git(["push", "--quiet", "origin", "main"], dir);
  };

  it("is made for a new environment, and reaches neither Git nor the log", async () => {
    await sync();
    const value = await stored();
    expect(value).toMatch(/^[0-9a-f]{64}$/);
    expect(git(["log", "-p", "main"], bare)).not.toContain(value);
    expect(logged.join("\n")).not.toContain(value);
  });

  it("differs from environment to environment", async () => {
    await sync();
    const other = "12345678-0000-0000-0000-000000000000";
    await syncEnvironment(db, state({ genericSubdomain: "bold-bear" }), other, secrets);
    const rows = await secretsDb
      .selectFrom("tenant_secrets")
      .select("ciphertext")
      .where("key", "=", ATTACHMENT_SIGNING_KEY)
      .execute();
    expect(new Set(rows.map((r) => r.ciphertext)).size).toBe(2);
  });

  it("stays the same through an update, sleep and waking", async () => {
    await sync();
    const value = await stored();
    await sync({ services: NEXT });
    await sync({ services: NEXT, status: "STOPPED" });
    await sync({ services: NEXT });
    expect(await stored()).toBe(value);
  });

  it("comes to a running environment with the sync that restarts its Switchboard", async () => {
    await deployedBefore();
    await sync({ services: NEXT });
    expect(await stored()).toMatch(/^[0-9a-f]{64}$/);
  });

  it("comes to a sleeping environment when it wakes, not before", async () => {
    await deployedBefore({ status: "STOPPED" });
    await sync({ status: "STOPPED", services: NEXT });
    expect(await stored()).toBeNull();
    await sync({ services: NEXT });
    expect(await stored()).not.toBeNull();
  });

  it.each<[string, Partial<VetraCloudEnvironmentState>]>([
    ["nothing changed", {}],
    ["only Connect changed", { services: [service("SWITCHBOARD"), service("CONNECT", { version: "v6.3.22" })] }],
    ["only the domain changed", { customDomain: { enabled: true, domain: "shop.example", dnsRecords: [] } }],
  ])("doesn't restart a running Switchboard by itself: %s", async (_name, over) => {
    await deployedBefore();
    await sync(over);
    expect(await stored()).toBeNull();
  });

  const CONNECT_NEXT = service("CONNECT", { version: "v6.3.22" });

  it.each<[string, (yaml: string) => string]>([
    ["before an add-on existed", (y) => y.replace(/^livekit:\n(?: .*(?:\n|$))*/m, "")],
    ["with an add-on this code doesn't know", (y) => `${y}\nwhiteboard:\n  enabled: false\n  size: 5Gi`],
    ["with other comments", (y) => y.replace(/^ {2}# \/health and.*$/m, "  # Another explanation.")],
    ["with other scaling, which isn't the pod's", (y) => y.replace("  autoscaling:\n    enabled: false", "  autoscaling:\n    enabled: false\n    maxReplicas: 1")],
  ])("a change of Connect doesn't restart a Switchboard rendered %s", async (_name, change) => {
    await deployedBefore();
    rendered(change);
    await sync({ services: [service("SWITCHBOARD"), CONNECT_NEXT] });
    expect(values()).toContain("tag: v6.3.22");
    expect(await stored()).toBeNull();
  });

  it("another owner of an add-on doesn't restart the Switchboard", async () => {
    const services = [service("SWITCHBOARD"), service("CONNECT"), service("SPECKLE")];
    await deployedBefore({ services, owner: `0x${"a".repeat(40)}` });
    await sync({ services, owner: `0x${"b".repeat(40)}` });
    expect(values()).toContain("b".repeat(40));
    expect(await stored()).toBeNull();
  });

  // The chart gives the Switchboard their address, or their keys.
  it.each<[string, Service["type"][], Service["type"][]]>([
    ["DOCLING", [], ["DOCLING"]],
    ["PAPERLESS", [], ["PAPERLESS"]],
    ["SPECKLE", [], ["SPECKLE"]],
    ["LIVEKIT", [], ["LIVEKIT"]],
    ["LIVEKIT_RECORDING beside LIVEKIT", ["LIVEKIT"], ["LIVEKIT", "LIVEKIT_RECORDING"]],
    ["LIVEKIT off again", ["LIVEKIT"], []],
  ])("comes with an add-on that restarts the Switchboard: %s", async (_name, had, has) => {
    const base = [service("SWITCHBOARD"), service("CONNECT")];
    // Speckle's package is there already: only the add-on itself changes.
    const packages = [{ name: "speckle-package", version: "1.0.1", registry: "https://registry.vetra.io" }];
    await deployedBefore({ packages, services: [...base, ...had.map((t) => service(t))] });
    await sync({ packages, services: [...base, ...has.map((t) => service(t))] });
    expect(await stored()).not.toBeNull();
  });

  it("doesn't come with a recorder that has no voice server: nothing runs", async () => {
    await deployedBefore();
    await sync({ services: [service("SWITCHBOARD"), service("CONNECT"), service("LIVEKIT_RECORDING")] });
    expect(await stored()).toBeNull();
  });

  it("isn't made where no Switchboard of the platform runs", async () => {
    await sync({ services: [service("CONNECT")] });
    expect(await stored()).toBeNull();
  });

  it("keeps a secret set by hand", async () => {
    await secrets.setSecret(TENANT, ATTACHMENT_SIGNING_KEY, "set-by-hand-set-by-hand-set-by-hand");
    await sync();
    expect(await stored()).toBe("set-by-hand-set-by-hand-set-by-hand");
  });

  it("keeps one set by hand as a variable: a secret beside it would win in the pod", async () => {
    await secrets.setEnvVar(TENANT, ATTACHMENT_SIGNING_KEY, "set-by-hand-set-by-hand-set-by-hand");
    await sync();
    expect(await stored()).toBeNull();
  });

  it.each([true, false])("a document can't set it (isSecret: %s)", async (isSecret) => {
    const clint = service("CLINT", {
      prefix: "agent",
      config: {
        package: { registry: "https://registry.vetra.io", name: "some-agent", version: "1.0.0" },
        env: [{ name: ATTACHMENT_SIGNING_KEY, value: "mine", isSecret }],
        serviceCommand: null,
        selectedRessource: null,
      },
    } as Partial<Service>);
    await sync({ services: [service("SWITCHBOARD"), clint] });
    expect(await stored()).toMatch(/^[0-9a-f]{64}$/);
    expect(await secrets.listEnvVars(TENANT)).toEqual([]);
    expect(values()).not.toContain("mine");
  });

  it("deploys although the secret store refuses, and makes the secret at a later restart", async () => {
    await deployedBefore();
    encrypt.mockRejectedValue(new Error("OpenBao is sealed"));
    await sync({ services: NEXT });
    expect(values()).toContain("tag: v6.3.22");
    expect(await stored()).toBeNull();

    encrypt.mockImplementation(async (_t: string, value: string) => `vault:v1:${value}`);
    await sync({ services: [service("SWITCHBOARD", { version: "v6.3.23" }), service("CONNECT")] });
    expect(await stored()).not.toBeNull();
  });

  it("writes nothing when the stored ones can't be read", async () => {
    const ensureSecret = vi.fn();
    const listEnvVars = vi.fn().mockRejectedValue(new Error("connection lost"));
    await ensureAttachmentSigningSecret({ listEnvVars, ensureSecret }, TENANT);
    expect(ensureSecret).not.toHaveBeenCalled();
  });

  it("doesn't wait for a secret store that never answers", async () => {
    const ensureSecret = vi.fn(() => new Promise<boolean>(() => undefined));
    const listEnvVars = vi.fn(async () => []);
    await ensureAttachmentSigningSecret({ listEnvVars, ensureSecret }, TENANT, 20);
    expect(ensureSecret).toHaveBeenCalledOnce();
    expect(logged.join("\n")).toContain("no answer");
  });
});
