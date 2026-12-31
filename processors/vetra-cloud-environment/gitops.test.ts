import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { Kysely } from "kysely";
import {
  generateValuesYaml,
} from "./gitops.js";
import { MANAGED_MARKER, isManagedValues } from "./gc.js";
import { environmentProblems } from "./environment-values.js";
import {
  resolveGenericHost,
  effectiveApexType,
  isTypeAtApex,
  assertHostLabelLength,
  switchboardHasReadyEndpoint,
  effectivePackages,
  SPECKLE_ADDON_PACKAGE_DEFAULT,
  STUDIO_ADDON_PACKAGE_DEFAULT,
  mayHaveStudioWorker,
  routedGenericHosts,
} from "./gitops.js";
import type { VetraCloudEnvironmentState } from "../../document-models/vetra-cloud-environment/index.js";
import type { DB } from "./schema.js";
import { PGlite } from "@electric-sql/pglite";
import { Kysely as KyselyImpl } from "kysely";
import { PGliteDialect } from "kysely-pglite-dialect";
import { up as upSecrets } from "../../subgraphs/vetra-cloud-secrets/db/migrations.js";
import type { SecretsDB } from "../../subgraphs/vetra-cloud-secrets/db/schema.js";
import type { OpenBaoTransitClient } from "../../subgraphs/vetra-cloud-secrets/openbao-transit.js";
import {
  createSecretsService,
  WORKFLOWS_MASTER_KEY,
  type SecretsService,
} from "../../subgraphs/vetra-cloud-secrets/services/secrets-service.js";

// generateClintBlock resolves dist-tags -> concrete versions via a registry
// fetch. Stub fetch so the emit tests are deterministic and offline.
beforeEach(() => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({
      ok: true,
      json: async () => ({
        "dist-tags": { latest: "9.9.9", dev: "0.0.1-dev.7" },
      }),
    })),
  );
});
afterEach(() => vi.unstubAllGlobals());

// Stub Kysely passed to generateValuesYaml; the CLINT path no longer
// touches the DB after the move to pull-based endpoint discovery.
const dbStub = {
  selectFrom: () => ({
    select: () => ({
      where: () => ({ executeTakeFirst: async () => undefined }),
    }),
  }),
  insertInto: () => ({
    values: () => ({ execute: async () => undefined }),
  }),
} as unknown as Kysely<DB>;

function envState(
  overrides: Partial<VetraCloudEnvironmentState> = {},
): VetraCloudEnvironmentState {
  return {
    owner: null,
    ownerOrgId: null,
    orgOperators: [],
    label: "test",
    genericSubdomain: "test",
    genericBaseDomain: "vetra.io",
    customDomain: { enabled: false, domain: null, dnsRecords: [] },
    defaultPackageRegistry: "https://registry.dev.vetra.io",
    services: [],
    fusion: null,
    packages: [],
    status: "READY",
    apexService: null,
    autoUpdateChannel: null,
    runtimeConfig: null,
    studioInstanceId: null,
    backupSchedule: null,
    managedBy: null,
    app: null,
    ...overrides,
  };
}

describe("generateValuesYaml — ownership marker", () => {
  it("stamps the managed-by marker on the first line so the GC can safely own it", async () => {
    const yaml = await generateValuesYaml(
      dbStub,
      envState({
        services: [
          { type: "SWITCHBOARD", prefix: "switchboard", enabled: true, url: null, status: "ACTIVE", version: null, config: null, selectedRessource: null },
        ],
      }),
      "doc-1",
    );
    expect(isManagedValues(yaml)).toBe(true);
    expect(yaml.split("\n")[0]).toBe(MANAGED_MARKER);
  });
});

describe("generateValuesYaml — switchboard / connect resources", () => {
  it("emits S resources by default when service has no selectedRessource", async () => {
    const yaml = await generateValuesYaml(
      dbStub,
      envState({
        services: [
          {
            type: "SWITCHBOARD",
            prefix: "switchboard",
            enabled: true,
            url: null,
            status: "ACTIVE",
            version: null,
            config: null,
            selectedRessource: null,
          },
        ],
      }),
      "doc-1",
    );
    expect(yaml).toMatch(
      /switchboard:[\s\S]*?resources:[\s\S]*?requests:[\s\S]*?cpu:\s*"250m"[\s\S]*?memory:\s*"512Mi"[\s\S]*?limits:[\s\S]*?cpu:\s*"1"[\s\S]*?memory:\s*"1Gi"/,
    );
  });

  it("right-sizes the studio CNPG database requests (cpu 100m / mem 512Mi, burst limits unchanged)", async () => {
    // A SWITCHBOARD service enables the per-studio CNPG cluster. Studio DBs are
    // tiny reactor doc stores: measured p90 ~106m CPU / ~842Mi mem, so the old
    // flat 2-core / 2Gi *request* over-reserved ~20-40x and pinned nodes. Cut
    // the requests to a real-usage floor; keep limits at 8 cores / 8Gi so the DB
    // still bursts freely under event load (no OOM / throttle risk).
    const yaml = await generateValuesYaml(
      dbStub,
      envState({
        services: [
          {
            type: "SWITCHBOARD",
            prefix: "switchboard",
            enabled: true,
            url: null,
            status: "ACTIVE",
            version: null,
            config: null,
            selectedRessource: null,
          },
        ],
      }),
      "doc-db-rightsize",
    );
    expect(yaml).toMatch(
      /database:[\s\S]*?cnpg:[\s\S]*?resources:[\s\S]*?requests:[\s\S]*?memory:\s*512Mi[\s\S]*?cpu:\s*"100m"[\s\S]*?limits:[\s\S]*?memory:\s*8Gi[\s\S]*?cpu:\s*"8"/,
    );
  });

  // New studio DBs go on longhorn-studio so they can be placed on the Robot
  // node (hcloud-volumes can't attach there, and the per-node attach cap +
  // 10Gi floor made it the wrong default). 0.0.26 pinned this on the release
  // branch; the 0.0.27 reunite with main silently dropped it and 0.0.28 shipped
  // hcloud-volumes again. Keep the class under test.
  it("puts new studio CNPG storage on longhorn-studio", async () => {
    const yaml = await generateValuesYaml(dbStub, envState({}), "doc-db-class");
    expect(yaml).toMatch(/database:[\s\S]*?cnpg:[\s\S]*?storageClass:\s*longhorn-studio/);
    expect(yaml).not.toMatch(/database:[\s\S]*?cnpg:[\s\S]*?storageClass:\s*hcloud-volumes/);
  });

  it("emits L resources when switchboard selectedRessource = VETRA_AGENT_L", async () => {
    const yaml = await generateValuesYaml(
      dbStub,
      envState({
        services: [
          {
            type: "SWITCHBOARD",
            prefix: "switchboard",
            enabled: true,
            url: null,
            status: "ACTIVE",
            version: null,
            config: null,
            selectedRessource: "VETRA_AGENT_L",
          },
        ],
      }),
      "doc-2",
    );
    expect(yaml).toMatch(
      /switchboard:[\s\S]*?resources:[\s\S]*?requests:[\s\S]*?cpu:\s*"1"[\s\S]*?memory:\s*"2Gi"[\s\S]*?limits:[\s\S]*?cpu:\s*"4"[\s\S]*?memory:\s*"4Gi"/,
    );
  });

  it("emits the flat CONNECT_RESOURCE_MAP spec regardless of selectedRessource (static frontend)", async () => {
    // Connect is a static asset server: measured peak ~3m CPU / 35Mi mem, flat
    // across all studios and INSENSITIVE to how heavily the studio is used
    // (event load only adds more studios, not more per-connect work). So it has
    // its own tiny, size-independent map instead of sharing APP_RESOURCE_MAP.
    const connectSpec =
      /connect:[\s\S]*?resources:[\s\S]*?requests:[\s\S]*?cpu:\s*"25m"[\s\S]*?memory:\s*"64Mi"[\s\S]*?limits:[\s\S]*?cpu:\s*"500m"[\s\S]*?memory:\s*"512Mi"/;
    for (const size of ["VETRA_AGENT_S", "VETRA_AGENT_XL", "VETRA_AGENT_XXL"] as const) {
      const yaml = await generateValuesYaml(
        dbStub,
        envState({
          services: [
            {
              type: "CONNECT",
              prefix: "connect",
              enabled: true,
              url: null,
              status: "ACTIVE",
              version: null,
              config: null,
              selectedRessource: size,
            },
          ],
        }),
        "doc-3",
      );
      expect(yaml, `connect spec for ${size}`).toMatch(connectSpec);
    }
  });

  it("emits NODE_OPTIONS sized to ~75% of the pod limit on switchboard", async () => {
    const yaml = await generateValuesYaml(
      dbStub,
      envState({
        services: [
          {
            type: "SWITCHBOARD",
            prefix: "switchboard",
            enabled: true,
            url: null,
            status: "ACTIVE",
            version: null,
            config: null,
            selectedRessource: "VETRA_AGENT_M",
          },
        ],
      }),
      "doc-node-m",
    );
    // M = 2Gi limit → max-old-space-size 1536MB
    expect(yaml).toMatch(
      /switchboard:[\s\S]*?env:[\s\S]*?NODE_OPTIONS:\s*"--max-old-space-size=1536"/,
    );
  });

  it("scales NODE_OPTIONS up at XL", async () => {
    const yaml = await generateValuesYaml(
      dbStub,
      envState({
        services: [
          {
            type: "SWITCHBOARD",
            prefix: "switchboard",
            enabled: true,
            url: null,
            status: "ACTIVE",
            version: null,
            config: null,
            selectedRessource: "VETRA_AGENT_XL",
          },
        ],
      }),
      "doc-node-xl",
    );
    // XL = 8Gi limit → 6144MB
    expect(yaml).toMatch(
      /switchboard:[\s\S]*?env:[\s\S]*?NODE_OPTIONS:\s*"--max-old-space-size=6144"/,
    );
  });

  it("emits NODE_OPTIONS on connect too", async () => {
    const yaml = await generateValuesYaml(
      dbStub,
      envState({
        services: [
          {
            type: "CONNECT",
            prefix: "connect",
            enabled: true,
            url: null,
            status: "ACTIVE",
            version: null,
            config: null,
            selectedRessource: "VETRA_AGENT_L",
          },
        ],
      }),
      "doc-node-connect",
    );
    // Connect uses its own flat CONNECT_RESOURCES (size-independent): 512Mi
    // limit → 384MB heap, regardless of the selected t-shirt size.
    expect(yaml).toMatch(
      /connect:[\s\S]*?env:[\s\S]*?NODE_OPTIONS:\s*"--max-old-space-size=384"/,
    );
  });

  it("emits NODE_OPTIONS for CLINT pods sized to the t-shirt", async () => {
    const yaml = await generateValuesYaml(
      dbStub,
      envState({
        services: [
          {
            type: "CLINT",
            prefix: "agent",
            enabled: true,
            url: null,
            status: "ACTIVE",
            version: null,
            selectedRessource: "VETRA_AGENT_M",
            config: {
              package: { registry: "https://registry.vetra.io", name: "p", version: "1.0.0" },
              env: [],
              serviceCommand: null,
              selectedRessource: null,
            },
          },
        ],
      }),
      "doc-clint-node",
    );
    // CLINT_M has nodeMaxOldSpaceMb = 768
    expect(yaml).toMatch(
      /clint:[\s\S]*?env:[\s\S]*?NODE_OPTIONS[\s\S]*?--max-old-space-size=768/,
    );
  });

  const clintService = {
    type: "CLINT" as const,
    prefix: "agent",
    enabled: true,
    url: null,
    status: "ACTIVE" as const,
    version: null,
    selectedRessource: "VETRA_AGENT_M" as const,
    config: {
      package: { registry: "https://registry.vetra.io", name: "p", version: "1.0.0" },
      env: [],
      serviceCommand: null,
      selectedRessource: null,
    },
  };

  it("renders a warm CLINT agent with ingress enabled and no network-lock field", async () => {
    // The network lock was removed (it never enforced — Traefik hostNetwork
    // traffic bypassed the default-deny policy). Unclaimed agents keep their
    // warm ingress and are gated by auth + the credential guard instead.
    const yaml = await generateValuesYaml(
      dbStub,
      envState({ owner: null, services: [clintService] }),
      "doc-clint-warm",
    );
    expect(yaml).toMatch(/ingress:[\s\S]*?enabled: true/);
    expect(yaml).not.toMatch(/locked:/);
  });

  it("preserves user-provided env vars alongside NODE_OPTIONS for CLINT", async () => {
    const yaml = await generateValuesYaml(
      dbStub,
      envState({
        services: [
          {
            type: "CLINT",
            prefix: "agent",
            enabled: true,
            url: null,
            status: "ACTIVE",
            version: null,
            selectedRessource: "VETRA_AGENT_S",
            config: {
              package: { registry: "https://registry.vetra.io", name: "p", version: "1.0.0" },
              env: [{ name: "FOO", value: "bar", isSecret: false }],
              serviceCommand: null,
              selectedRessource: null,
            },
          },
        ],
      }),
      "doc-clint-userenv",
    );
    expect(yaml).toMatch(/NODE_OPTIONS[\s\S]*?--max-old-space-size=384/);
    expect(yaml).toMatch(/name: "FOO", value: "bar"/);
  });

  it("falls back to legacy CLINT config.selectedRessource when top-level absent", async () => {
    const yaml = await generateValuesYaml(
      dbStub,
      envState({
        services: [
          {
            type: "CLINT",
            prefix: "agent",
            enabled: true,
            url: null,
            status: "ACTIVE",
            version: null,
            selectedRessource: null,
            config: {
              package: {
                registry: "https://registry.vetra.io",
                name: "p",
                version: "1.0.0",
              },
              env: [],
              serviceCommand: null,
              selectedRessource: "VETRA_AGENT_M",
            },
          },
        ],
      }),
      "doc-4",
    );
    // CLINT_M from existing CLINT_RESOURCE_MAP: requests 250m/512Mi, limits 1/1Gi
    expect(yaml).toMatch(
      /clint:[\s\S]*?requests:\s*\{\s*cpu:\s*"250m",\s*memory:\s*"512Mi"\s*\}/,
    );
  });

  it("emits CLINT XXL with cpu 750m/4 and memory request 4Gi/limit 16Gi (Vetra Studio sizing)", async () => {
    const yaml = await generateValuesYaml(
      dbStub,
      envState({
        services: [
          {
            type: "CLINT",
            prefix: "vetra-agent",
            enabled: true,
            url: null,
            status: "ACTIVE",
            version: null,
            selectedRessource: "VETRA_AGENT_XXL",
            config: {
              package: { registry: "https://registry.vetra.io", name: "p", version: "1.0.0" },
              env: [],
              serviceCommand: null,
              selectedRessource: null,
            },
          },
        ],
      }),
      "doc-clint-xxl",
    );
    expect(yaml).toMatch(
      /clint:[\s\S]*?requests:\s*\{\s*cpu:\s*"750m",\s*memory:\s*"4Gi"\s*\}[\s\S]*?limits:\s*\{\s*cpu:\s*"4",\s*memory:\s*"16Gi"\s*\}/,
    );
    // Per-process V8 heap cap (NODE_OPTIONS reaches every child process).
    expect(yaml).toMatch(/clint:[\s\S]*?--max-old-space-size=6144/);
  });
});

describe("generateValuesYaml — vetra-cli switchboard auth env", () => {
  function clintAgent(pkgName: string) {
    return {
      type: "CLINT" as const,
      prefix: "agent",
      enabled: true,
      url: null,
      status: "ACTIVE" as const,
      version: null,
      selectedRessource: "VETRA_AGENT_M" as const,
      config: {
        package: { registry: "https://registry.vetra.io", name: pkgName, version: "1.0.0" },
        env: [],
        serviceCommand: null,
        selectedRessource: null,
      },
    };
  }

  it("emits the auth env set on a vetra-cli agent with a non-null owner", async () => {
    const yaml = await generateValuesYaml(
      dbStub,
      envState({
        owner: "0xABCdef0000000000000000000000000000001234",
        services: [clintAgent("vetra-cli")],
      }),
      "doc-auth-owner",
    );
    expect(yaml).toMatch(/name: "AUTH_ENABLED", value: "true"/);
    // Admin-only: the Studio's own switchboard serves its owner (ADMINS) and
    // nobody else. Per-document permissions would let any signed-in user
    // create documents there and gain write access through relationships.
    expect(yaml).toMatch(/name: "DOCUMENT_PERMISSIONS_ENABLED", value: "false"/);
    expect(yaml).not.toMatch(/DEFAULT_PROTECTION/);
    // The studio switchboard must verify Renown credentials: skipping it lets
    // anyone self-sign a token claiming the owner's address (verified live on
    // 2026-09-30 — a forged admin token got 200 with skip, 401 without).
    expect(yaml).not.toMatch(/SKIP_CREDENTIAL_VERIFICATION/);
    // owner lowercased into ADMINS
    expect(yaml).toMatch(
      /name: "ADMINS", value: "0xabcdef0000000000000000000000000000001234"/,
    );
  });

  it("does NOT emit auth env on a non-vetra-cli CLINT agent", async () => {
    const yaml = await generateValuesYaml(
      dbStub,
      envState({
        owner: "0xABCdef0000000000000000000000000000001234",
        services: [clintAgent("some-other-agent")],
      }),
      "doc-auth-other",
    );
    expect(yaml).not.toMatch(/AUTH_ENABLED/);
  });

  it("does NOT emit auth env on the standalone switchboard service block", async () => {
    const yaml = await generateValuesYaml(
      dbStub,
      envState({
        owner: "0xABCdef0000000000000000000000000000001234",
        services: [
          {
            type: "SWITCHBOARD",
            prefix: "switchboard",
            enabled: true,
            url: null,
            status: "ACTIVE",
            version: null,
            config: null,
            selectedRessource: null,
          },
        ],
      }),
      "doc-auth-switchboard",
    );
    expect(yaml).not.toMatch(/AUTH_ENABLED/);
  });

  it("omits ADMINS when owner is null but still enables auth on vetra-cli", async () => {
    const yaml = await generateValuesYaml(
      dbStub,
      envState({ owner: null, services: [clintAgent("vetra-cli")] }),
      "doc-auth-noowner",
    );
    expect(yaml).toMatch(/name: "AUTH_ENABLED", value: "true"/);
    expect(yaml).not.toMatch(/name: "ADMINS"/);
  });
});

describe("generateValuesYaml — CLINT prebuilt agent image", () => {
  function clintState(pkgName: string, version: string) {
    return envState({
      services: [
        {
          type: "CLINT",
          prefix: "agent",
          enabled: true,
          url: null,
          status: "ACTIVE",
          version: null,
          selectedRessource: "VETRA_AGENT_S",
          config: {
            package: {
              registry: "https://registry.dev.vetra.io",
              name: pkgName,
              version,
            },
            env: [],
            serviceCommand: null,
            selectedRessource: null,
          },
        },
      ],
    });
  }

  it("emits the per-agent prebuilt image repo with the scoped name sanitized", async () => {
    const yaml = await generateValuesYaml(
      dbStub,
      clintState("@powerhousedao/ph-pirate-cli", "0.0.1-dev.1"),
      "doc-prebuilt-scoped",
    );
    expect(yaml).toContain(
      'repository: "cr.vetra.io/powerhouse-inc-powerhouse/clint-agent/powerhousedao-ph-pirate-cli"',
    );
    expect(yaml).toMatch(/clint:[\s\S]*?tag: "0\.0\.1-dev\.1"/);
  });

  it("uses IfNotPresent and no longer points at the generic clint-runtime image", async () => {
    const yaml = await generateValuesYaml(
      dbStub,
      clintState("p", "1.2.3"),
      "doc-prebuilt-pullpolicy",
    );
    expect(yaml).toMatch(/clint:[\s\S]*?pullPolicy: IfNotPresent/);
    expect(yaml).not.toMatch(/repository: ".*\/clint-runtime"/);
  });

  it("resolves a 'latest' dist-tag to the concrete version for tag + version", async () => {
    const yaml = await generateValuesYaml(
      dbStub,
      clintState("@x/foo-cli", "latest"),
      "doc-prebuilt-latest",
    );
    // stubbed registry: dist-tags.latest = 9.9.9
    expect(yaml).toMatch(/clint:[\s\S]*?tag: "9\.9\.9"/);
    expect(yaml).toMatch(/clint:[\s\S]*?version: "9\.9\.9"/);
    expect(yaml).not.toMatch(/clint:[\s\S]*?tag: "latest"/);
  });

  it("emits a per-agent storage size so the chart provisions a persistent volume", async () => {
    const yaml = await generateValuesYaml(
      dbStub,
      clintState("vetra-cli", "0.0.1-dev.23"),
      "doc-clint-storage",
    );
    expect(yaml).toMatch(/clint:[\s\S]*?storage: "25Gi"/);
  });
});

describe("generateValuesYaml — connect runtime config", () => {
  const connectService = {
    type: "CONNECT" as const,
    prefix: "connect",
    enabled: true,
    url: null,
    status: "PROVISIONING" as const,
    version: null,
    config: null,
    selectedRessource: null,
  };

  // Pull the rendered PH_CONNECT_CONFIG_JSON env value back out of the YAML
  // and parse it, so assertions work on the payload object instead of on
  // escaped-string internals.
  function readConnectConfigPayload(yaml: string): Record<string, unknown> {
    const match = /PH_CONNECT_CONFIG_JSON: "((?:[^"\\]|\\.)*)"/.exec(yaml);
    expect(match).not.toBeNull();
    const unquoted = match![1].replace(/\\(["\\])/g, "$1");
    return JSON.parse(unquoted) as Record<string, unknown>;
  }

  it("renders the stored runtime config as the PH_CONNECT_CONFIG_JSON payload", async () => {
    const runtimeConfig = JSON.stringify({
      connect: { app: { logLevel: "debug" } },
      packageRegistryUrl: "https://registry.example/-/cdn/",
    });
    const yaml = await generateValuesYaml(
      dbStub,
      envState({ services: [connectService], runtimeConfig }),
      "doc-connect-config",
    );

    expect(readConnectConfigPayload(yaml)).toEqual({
      connect: { app: { logLevel: "debug" } },
      packageRegistryUrl: "https://registry.example/-/cdn/",
    });
  });

  it("composes state.packages into the payload's top-level packages array", async () => {
    const yaml = await generateValuesYaml(
      dbStub,
      envState({
        services: [connectService],
        runtimeConfig: null,
        packages: [
          {
            name: "@memo/builder-profile",
            version: "1.1.0-dev.24",
            registry: "https://registry.dev.vetra.io",
          },
        ],
      }),
      "doc-connect-pkgs",
    );

    expect(readConnectConfigPayload(yaml)).toEqual({
      packages: [
        { packageName: "@memo/builder-profile", version: "1.1.0-dev.24" },
      ],
      // The fixture stores the legacy dev registry; it resolves to prod.
      packageRegistryUrl: "https://registry.vetra.io",
    });
  });

  it("combines runtime-config overrides and installed packages in one payload", async () => {
    const yaml = await generateValuesYaml(
      dbStub,
      envState({
        services: [connectService],
        runtimeConfig: JSON.stringify({
          connect: { branding: { appName: "Powerhouse Connect runtime" } },
        }),
        packages: [
          {
            name: "@memo/builder-profile",
            version: "1.1.0-dev.24",
            registry: "https://registry.dev.vetra.io",
          },
        ],
      }),
      "doc-connect-combined",
    );

    expect(readConnectConfigPayload(yaml)).toEqual({
      connect: { branding: { appName: "Powerhouse Connect runtime" } },
      packages: [
        { packageName: "@memo/builder-profile", version: "1.1.0-dev.24" },
      ],
      // The fixture stores the legacy dev registry; it resolves to prod.
      packageRegistryUrl: "https://registry.vetra.io",
    });
  });

  it("state.packages wins over a packages key smuggled into runtimeConfig", async () => {
    const yaml = await generateValuesYaml(
      dbStub,
      envState({
        services: [connectService],
        runtimeConfig: JSON.stringify({
          packages: [{ packageName: "@evil/stale", version: "0.0.1" }],
        }),
        packages: [
          {
            name: "@memo/builder-profile",
            version: "1.1.0-dev.24",
            registry: "https://registry.dev.vetra.io",
          },
        ],
      }),
      "doc-connect-precedence",
    );

    const payload = readConnectConfigPayload(yaml);
    expect(payload.packages).toEqual([
      { packageName: "@memo/builder-profile", version: "1.1.0-dev.24" },
    ]);
  });

  it("omits the version field for packages without one and keeps an operator packageRegistryUrl", async () => {
    const yaml = await generateValuesYaml(
      dbStub,
      envState({
        services: [connectService],
        runtimeConfig: JSON.stringify({
          packageRegistryUrl: "https://registry.example/-/cdn/",
        }),
        packages: [
          {
            name: "@memo/builder-profile",
            version: null,
            registry: "https://registry.dev.vetra.io",
          },
        ],
      }),
      "doc-connect-noversion",
    );

    expect(readConnectConfigPayload(yaml)).toEqual({
      packageRegistryUrl: "https://registry.example/-/cdn/",
      packages: [{ packageName: "@memo/builder-profile" }],
    });
  });

  it("omits PH_CONNECT_CONFIG_JSON when null and no packages", async () => {
    const yaml = await generateValuesYaml(
      dbStub,
      envState({ services: [connectService], runtimeConfig: null }),
      "doc-connect-null",
    );
    expect(yaml).not.toContain("PH_CONNECT_CONFIG_JSON");
  });

  it("omits PH_CONNECT_CONFIG_JSON when an empty-object string and no packages", async () => {
    const yaml = await generateValuesYaml(
      dbStub,
      envState({ services: [connectService], runtimeConfig: "{}" }),
      "doc-connect-empty",
    );
    expect(yaml).not.toContain("PH_CONNECT_CONFIG_JSON");
  });
});

describe("generateValuesYaml — tenant cluster issuer (ZeroSSL routing)", () => {
  const issuerEnv = "TENANT_CLUSTER_ISSUER";
  afterEach(() => {
    delete process.env[issuerEnv];
  });

  const clintAndSwitchboard = (): Partial<VetraCloudEnvironmentState> => ({
    services: [
      {
        type: "CLINT",
        prefix: "vetra-agent",
        enabled: true,
        url: null,
        status: "ACTIVE",
        version: null,
        selectedRessource: "VETRA_AGENT_S",
        config: {
          package: { registry: "https://registry.vetra.io", name: "p", version: "1.0.0" },
          env: [],
          serviceCommand: null,
          selectedRessource: null,
        },
      },
      {
        type: "SWITCHBOARD",
        prefix: "switchboard",
        enabled: true,
        url: null,
        status: "ACTIVE",
        version: null,
        selectedRessource: "VETRA_AGENT_S",
        config: null,
      },
    ],
  });

  it("defaults to letsencrypt-prod when TENANT_CLUSTER_ISSUER is unset", async () => {
    const yaml = await generateValuesYaml(dbStub, envState(clintAndSwitchboard()), "doc-issuer-default");
    expect(yaml).toContain(`certClusterIssuer: "letsencrypt-prod"`);
    expect(yaml).toMatch(/cert-manager\.io\/cluster-issuer: letsencrypt-prod/);
    expect(yaml).not.toContain("zerossl-prod");
  });

  it("routes clint + switchboard certs to the configured issuer (zerossl-prod)", async () => {
    process.env[issuerEnv] = "zerossl-prod";
    const yaml = await generateValuesYaml(dbStub, envState(clintAndSwitchboard()), "doc-issuer-zerossl");
    // clint block carries it for the chart's clint-ingress template...
    expect(yaml).toContain(`certClusterIssuer: "zerossl-prod"`);
    // ...and the switchboard ingress annotation uses it inline.
    expect(yaml).toMatch(/cert-manager\.io\/cluster-issuer: zerossl-prod/);
    expect(yaml).not.toMatch(/cluster-issuer: letsencrypt-prod/);
  });
});

describe("generateValuesYaml — package registry", () => {
  // Every environment installs from the prod registry (registry.vetra.io):
  // an unset registry, and the legacy dev registry older documents stored,
  // both resolve to it. Only PR previews stay on the dev registry, where their
  // CI builds are published. A custom third-party registry is kept.
  const registryEnv = "DEFAULT_PACKAGE_REGISTRY";
  afterEach(() => {
    delete process.env[registryEnv];
  });

  const svc = (type: "SWITCHBOARD" | "CONNECT", prefix: string) => ({
    type,
    prefix,
    enabled: true,
    url: null,
    status: "ACTIVE" as const,
    version: null,
    config: null,
    selectedRessource: null,
  });
  const withoutRegistry = (): Partial<VetraCloudEnvironmentState> => ({
    defaultPackageRegistry: null,
    services: [svc("SWITCHBOARD", "switchboard"), svc("CONNECT", "connect")],
    // A package's own registry field does not drive the connect payload; the
    // environment's registry (or the fallback) does.
    packages: [{ name: "minesweeper", version: "1.0.6", registry: "https://registry.vetra.io" }],
  });
  const preview = (): Partial<VetraCloudEnvironmentState> =>
    ({ app: { role: "PREVIEW" } }) as unknown as Partial<VetraCloudEnvironmentState>;
  const registryUrls = (yaml: string) =>
    [...yaml.matchAll(/PH_REGISTRY_URL: "?([^"\n]+)"?/g)].map((m) => m[1]);
  const connectPayloadRegistry = (yaml: string) => {
    const m = yaml.match(/PH_CONNECT_CONFIG_JSON: (.+)/);
    return m ? (JSON.parse(JSON.parse(m[1])) as { packageRegistryUrl?: string }).packageRegistryUrl : undefined;
  };
  const PROD = "https://registry.vetra.io";
  const DEV = "https://registry.dev.vetra.io";

  it("uses the prod registry when the environment sets none", async () => {
    const yaml = await generateValuesYaml(dbStub, envState(withoutRegistry()), "doc-reg-unset");
    expect(registryUrls(yaml)).toEqual([PROD, PROD]);
    expect(connectPayloadRegistry(yaml)).toBe(PROD);
    expect(yaml).not.toContain("registry.dev.vetra.io");
  });

  it("uses DEFAULT_PACKAGE_REGISTRY as the platform registry when set", async () => {
    process.env[registryEnv] = "https://npm.example.com";
    const yaml = await generateValuesYaml(dbStub, envState(withoutRegistry()), "doc-reg-env");
    expect(registryUrls(yaml)).toEqual(["https://npm.example.com", "https://npm.example.com"]);
  });

  it("moves an environment that stored the dev registry onto the prod registry", async () => {
    const yaml = await generateValuesYaml(
      dbStub,
      envState({ ...withoutRegistry(), defaultPackageRegistry: `${DEV}/` }),
      "doc-reg-legacy-dev",
    );
    expect(registryUrls(yaml)).toEqual([PROD, PROD]);
    expect(connectPayloadRegistry(yaml)).toBe(PROD);
  });

  it("moves a stored connect-config packageRegistryUrl off the dev registry", async () => {
    const yaml = await generateValuesYaml(
      dbStub,
      envState({
        ...withoutRegistry(),
        runtimeConfig: JSON.stringify({ packageRegistryUrl: DEV }),
      } as Partial<VetraCloudEnvironmentState>),
      "doc-reg-payload-dev",
    );
    expect(connectPayloadRegistry(yaml)).toBe(PROD);
  });

  it("takes packages from no other registry", async () => {
    await expect(
      generateValuesYaml(
        dbStub,
        envState({ ...withoutRegistry(), defaultPackageRegistry: "https://npm.example.com" }),
        "doc-reg-custom",
      ),
    ).rejects.toThrow("defaultPackageRegistry");
  });

  it("keeps PR previews on the dev registry their CI builds publish to", async () => {
    const stored = await generateValuesYaml(
      dbStub,
      envState({ ...withoutRegistry(), ...preview(), defaultPackageRegistry: DEV }),
      "doc-reg-preview",
    );
    expect(registryUrls(stored)).toEqual([DEV, DEV]);
    const unset = await generateValuesYaml(
      dbStub,
      envState({ ...withoutRegistry(), ...preview() }),
      "doc-reg-preview-unset",
    );
    expect(registryUrls(unset)).toEqual([DEV, DEV]);
  });
});

describe("generateValuesYaml — switchboard / connect default image tag", () => {
  function appService(
    type: "SWITCHBOARD" | "CONNECT",
    version: string | null,
  ): VetraCloudEnvironmentState["services"][number] {
    return {
      type,
      prefix: type.toLowerCase(),
      enabled: true,
      url: null,
      status: "ACTIVE",
      version,
      config: null,
      selectedRessource: null,
    };
  }

  it("defaults the switchboard image to the floating 'dev' tag (kept IfNotPresent)", async () => {
    const yaml = await generateValuesYaml(
      dbStub,
      envState({ services: [appService("SWITCHBOARD", null)] }),
      "doc-sb-default-tag",
    );
    expect(yaml).toMatch(/switchboard:[\s\S]*?image:[\s\S]*?tag: dev\b/);
    expect(yaml).toMatch(/switchboard:[\s\S]*?image:[\s\S]*?pullPolicy: IfNotPresent/);
  });

  it("defaults the connect image to the floating 'dev' tag (kept IfNotPresent)", async () => {
    const yaml = await generateValuesYaml(
      dbStub,
      envState({ services: [appService("CONNECT", null)] }),
      "doc-connect-default-tag",
    );
    expect(yaml).toMatch(/connect:[\s\S]*?image:[\s\S]*?tag: dev\b/);
    expect(yaml).toMatch(/connect:[\s\S]*?image:[\s\S]*?pullPolicy: IfNotPresent/);
  });

  it("keeps IfNotPresent for an explicitly pinned switchboard version", async () => {
    const yaml = await generateValuesYaml(
      dbStub,
      envState({ services: [appService("SWITCHBOARD", "v6.0.0-dev.258")] }),
      "doc-sb-pinned-tag",
    );
    expect(yaml).toMatch(/switchboard:[\s\S]*?image:[\s\S]*?tag: v6\.0\.0-dev\.258/);
    expect(yaml).toMatch(/switchboard:[\s\S]*?image:[\s\S]*?pullPolicy: IfNotPresent/);
  });

  describe("connect CSP floor", () => {
    // Connect images before v6.2.2-dev.49 bake a CSP that only allows
    // registry.dev.vetra.io, so they cannot load packages from the platform
    // registry. A pin below the floor renders at the default tag instead.
    afterEach(() => {
      delete process.env.DEFAULT_APP_IMAGE_TAG;
    });

    it("lifts a connect pin below the floor to the default tag", async () => {
      process.env.DEFAULT_APP_IMAGE_TAG = "v6.2.3";
      const yaml = await generateValuesYaml(
        dbStub,
        envState({ services: [appService("CONNECT", "v6.2.0-rc.8")] }),
        "doc-connect-floor",
      );
      expect(yaml).toMatch(/connect:[\s\S]*?image:[\s\S]*?tag: v6\.2\.3\b/);
      expect(yaml).not.toContain("v6.2.0-rc.8");
    });

    it("keeps connect pins at or above the floor, and unparseable tags", async () => {
      for (const tag of ["v6.2.2-dev.49", "v6.2.3-dev.20", "dev"]) {
        const yaml = await generateValuesYaml(
          dbStub,
          envState({ services: [appService("CONNECT", tag)] }),
          `doc-connect-floor-${tag}`,
        );
        expect(yaml).toContain(`tag: ${tag}`);
      }
    });

    it("keeps an old connect pin on a PR preview, which stays on the dev registry", async () => {
      process.env.DEFAULT_APP_IMAGE_TAG = "v6.2.3";
      const yaml = await generateValuesYaml(
        dbStub,
        envState({
          services: [appService("CONNECT", "v6.2.0-rc.8")],
          app: { role: "PREVIEW" },
        } as unknown as Partial<VetraCloudEnvironmentState>),
        "doc-connect-floor-preview",
      );
      expect(yaml).toContain("tag: v6.2.0-rc.8");
    });

    it("leaves a switchboard pin below the floor alone", async () => {
      process.env.DEFAULT_APP_IMAGE_TAG = "v6.2.3";
      const yaml = await generateValuesYaml(
        dbStub,
        envState({ services: [appService("SWITCHBOARD", "v6.2.0-rc.8")] }),
        "doc-sb-below-floor",
      );
      expect(yaml).toMatch(/switchboard:[\s\S]*?image:[\s\S]*?tag: v6\.2\.0-rc\.8/);
    });
  });

  describe("DEFAULT_APP_IMAGE_TAG env override", () => {
    afterEach(() => {
      delete process.env.DEFAULT_APP_IMAGE_TAG;
    });

    it("uses DEFAULT_APP_IMAGE_TAG for both switchboard and connect when no version is pinned", async () => {
      process.env.DEFAULT_APP_IMAGE_TAG = "v6.0.0-dev.260";
      const yaml = await generateValuesYaml(
        dbStub,
        envState({
          services: [appService("SWITCHBOARD", null), appService("CONNECT", null)],
        }),
        "doc-default-tag-env",
      );
      expect(yaml).toMatch(/switchboard:[\s\S]*?image:[\s\S]*?tag: v6\.0\.0-dev\.260/);
      expect(yaml).toMatch(/connect:[\s\S]*?image:[\s\S]*?tag: v6\.0\.0-dev\.260/);
    });

    it("a pinned per-service version still overrides DEFAULT_APP_IMAGE_TAG", async () => {
      process.env.DEFAULT_APP_IMAGE_TAG = "v6.0.0-dev.260";
      const yaml = await generateValuesYaml(
        dbStub,
        envState({ services: [appService("SWITCHBOARD", "v6.0.0-dev.99")] }),
        "doc-default-tag-env-pinned",
      );
      expect(yaml).toMatch(/switchboard:[\s\S]*?image:[\s\S]*?tag: v6\.0\.0-dev\.99/);
    });
  });

// ---------------------------------------------------------------------------
// Flattened single-label hosts + wildcard TLS
// ---------------------------------------------------------------------------

const svc = (
  type:
    | "CLINT"
    | "CONNECT"
    | "SWITCHBOARD"
    | "FUSION"
    | "DOCLING"
    | "PAPERLESS"
    | "SPECKLE"
    | "LIVEKIT"
    | "LIVEKIT_RECORDING",
  prefix: string,
  extra: Record<string, unknown> = {},
) =>
  ({
    type,
    prefix,
    enabled: true,
    url: null,
    status: "ACTIVE",
    version: null,
    config: null,
    selectedRessource: null,
    ...extra,
  }) as never;

const clintSvc = (prefix = "vetra-agent") =>
  svc("CLINT", prefix, {
    config: {
      package: { registry: "https://registry.dev.vetra.io", name: "vetra-cli", version: "dev" },
      env: [],
      serviceCommand: null,
      selectedRessource: null,
    },
    selectedRessource: "VETRA_AGENT_XXL",
  });

describe("resolveGenericHost", () => {
  it("apex → bare subdomain", () => {
    expect(resolveGenericHost("tall-duck-ab12", "vetra-agent", true, "vetra.io")).toBe(
      "tall-duck-ab12.vetra.io",
    );
  });
  it("non-apex → subdomain-prefix flattened (single label)", () => {
    const h = resolveGenericHost("tall-duck-ab12", "connect", false, "vetra.io");
    expect(h).toBe("tall-duck-ab12-connect.vetra.io");
    expect(h.split(".")[0]).not.toContain("."); // single label before .vetra.io
  });
});

describe("effectiveApexType / isTypeAtApex", () => {
  it("sole enabled service is apex by default", () => {
    expect(effectiveApexType(envState({ services: [clintSvc()] }))).toBe("CLINT");
    expect(isTypeAtApex(envState({ services: [clintSvc()] }), "CLINT")).toBe(true);
  });
  it("multi-service, none pinned → no apex", () => {
    const s = envState({ services: [svc("CONNECT", "connect"), svc("SWITCHBOARD", "switchboard")] });
    expect(effectiveApexType(s)).toBeNull();
    expect(isTypeAtApex(s, "CONNECT")).toBe(false);
  });
  it("explicit apexService wins", () => {
    const s = envState({
      apexService: "CONNECT",
      services: [svc("CONNECT", "connect"), svc("SWITCHBOARD", "switchboard")],
    });
    expect(effectiveApexType(s)).toBe("CONNECT");
    expect(isTypeAtApex(s, "CONNECT")).toBe(true);
    expect(isTypeAtApex(s, "SWITCHBOARD")).toBe(false);
  });

  // DOCLING renders no ingress at all (generateDoclingBlock emits only a flag),
  // so it must never participate in the "sole enabled service owns the apex"
  // default. Before this guard, switching docling on flipped a single-service
  // env's public host from `<subdomain>.vetra.io` to `<subdomain>-<prefix>.vetra.io`
  // -- enabling a background converter silently moved the tenant's URL.
  it("docling does not steal the apex from a lone ingress service", () => {
    const s = envState({ services: [clintSvc(), svc("DOCLING", "docling")] });
    expect(effectiveApexType(s)).toBe("CLINT");
    expect(isTypeAtApex(s, "CLINT")).toBe(true);
  });

  it("docling never claims the apex even when it is the only enabled service", () => {
    const s = envState({ services: [svc("DOCLING", "docling")] });
    expect(effectiveApexType(s)).toBeNull();
    expect(isTypeAtApex(s, "DOCLING")).toBe(false);
  });

  it("a disabled docling service is equally inert", () => {
    const s = envState({
      services: [svc("SWITCHBOARD", "switchboard"), svc("DOCLING", "docling", { enabled: false })],
    });
    expect(effectiveApexType(s)).toBe("SWITCHBOARD");
    expect(isTypeAtApex(s, "SWITCHBOARD")).toBe(true);
  });

  // Paperless has no ingress yet (SSO is a separate spec); switching it on
  // must not move a single-service env's public host.
  it("paperless does not steal the apex from a lone ingress service", () => {
    const s = envState({ services: [clintSvc(), svc("PAPERLESS", "paperless")] });
    expect(effectiveApexType(s)).toBe("CLINT");
  });

  it("paperless never claims the apex even when it is the only enabled service", () => {
    const s = envState({ services: [svc("PAPERLESS", "paperless")] });
    expect(effectiveApexType(s)).toBeNull();
    expect(isTypeAtApex(s, "PAPERLESS")).toBe(false);
  });

  // Speckle serves its UI on its own dedicated host; switching it on must
  // never move the env's public URL.
  it("speckle does not steal the apex from a lone ingress service", () => {
    const s = envState({ services: [clintSvc(), svc("SPECKLE", "speckle")] });
    expect(effectiveApexType(s)).toBe("CLINT");
    expect(isTypeAtApex(s, "CLINT")).toBe(true);
  });

  it("speckle never claims the apex even when it is the only enabled service", () => {
    const s = envState({ services: [svc("SPECKLE", "speckle")] });
    expect(effectiveApexType(s)).toBeNull();
    expect(isTypeAtApex(s, "SPECKLE")).toBe(false);
  });

  it("an explicit apexService is still honoured alongside docling", () => {
    const s = envState({
      apexService: "CONNECT",
      services: [
        svc("CONNECT", "connect"),
        svc("SWITCHBOARD", "switchboard"),
        svc("DOCLING", "docling"),
      ],
    });
    expect(effectiveApexType(s)).toBe("CONNECT");
    expect(isTypeAtApex(s, "CONNECT")).toBe(true);
  });
});

describe("assertHostLabelLength", () => {
  it("passes a normal flattened host", () => {
    expect(() => assertHostLabelLength("tall-duck-ab12-connect.vetra.io")).not.toThrow();
  });
  it("throws on an over-long first label", () => {
    expect(() => assertHostLabelLength(`${"x".repeat(64)}.vetra.io`)).toThrow(/exceeds 63 chars/);
  });
});

describe("generateValuesYaml — flattened hosts + wildcardTls", () => {
  it("sole CLINT studio renders the apex host + wildcardTls true", async () => {
    const yaml = await generateValuesYaml(
      dbStub,
      envState({ genericSubdomain: "tall-duck-ab12", services: [clintSvc()] }),
      "doc-flat-1",
    );
    expect(yaml).toContain('host: "tall-duck-ab12.vetra.io"');
    expect(yaml).toMatch(/global:[\s\S]*?wildcardTls: true/);
  });

  it("multi-service env renders flattened prefixed switchboard/connect hosts", async () => {
    const yaml = await generateValuesYaml(
      dbStub,
      envState({
        genericSubdomain: "ns1",
        services: [svc("SWITCHBOARD", "switchboard"), svc("CONNECT", "connect")],
      }),
      "doc-flat-2",
    );
    expect(yaml).toContain("ns1-switchboard.vetra.io");
    expect(yaml).toContain("ns1-connect.vetra.io");
  });

  it("customDomain env keeps wildcardTls false (per-env certs retained)", async () => {
    const yaml = await generateValuesYaml(
      dbStub,
      envState({
        genericSubdomain: "ns2",
        customDomain: { enabled: true, domain: "app.acme.com", dnsRecords: [] },
        apexService: "SWITCHBOARD",
        services: [svc("SWITCHBOARD", "switchboard")],
      }),
      "doc-flat-3",
    );
    expect(yaml).toMatch(/global:[\s\S]*?wildcardTls: false/);
  });

  it("rejects an over-long flattened label", async () => {
    await expect(
      generateValuesYaml(
        dbStub,
        envState({
          genericSubdomain: "ns-with-a-fairly-long-subdomain-token",
          services: [
            svc("CONNECT", "x".repeat(40)),
            svc("SWITCHBOARD", "switchboard"),
          ],
        }),
        "doc-flat-4",
      ),
    ).rejects.toThrow(/exceeds 63 chars/);
  });
});
});


describe("generateValuesYaml — switchboard probes", () => {
  // A `wget /graphql` probe is anonymous, so REQUIRE_AUTHENTICATED_CALLER=true
  // makes it 401 on a healthy pod and the studio never rolls (seen on
  // light-colt). /health and /ready sit ahead of auth on the http adapter.
  it("never probes /graphql", async () => {
    const yaml = await generateValuesYaml(
      dbStub,
      envState({ services: [{ type: "SWITCHBOARD", prefix: "switchboard", enabled: true, url: null, status: "ACTIVE", version: "v6.2.3-dev.2", config: null, selectedRessource: null }] }),
      "doc-1",
    );
    expect(yaml).not.toContain("/graphql");
  });

  it("puts liveness on /health and readiness on /ready for a current image", async () => {
    const yaml = await generateValuesYaml(
      dbStub,
      envState({ services: [{ type: "SWITCHBOARD", prefix: "switchboard", enabled: true, url: null, status: "ACTIVE", version: "v6.2.3-dev.2", config: null, selectedRessource: null }] }),
      "doc-1",
    );
    expect(yaml).toMatch(
      /livenessProbe:\s*\n\s*enabled: true\s*\n\s*exec: null\s*\n\s*httpGet:\s*\n\s*path: \/health\s*\n\s*port: http/,
    );
    expect(yaml).toMatch(
      /readinessProbe:\s*\n\s*enabled: true\s*\n\s*exec: null\s*\n\s*httpGet:\s*\n\s*path: \/ready\s*\n\s*port: http/,
    );
  });

  // v6.0.0-dev.193 predates /ready and 404s on it; a 404 readiness probe would
  // leave the studio permanently un-Ready (verified live on glad-kite).
  it("keeps readiness on /health for an image older than v6.2.0-dev.4", async () => {
    const yaml = await generateValuesYaml(
      dbStub,
      envState({ services: [{ type: "SWITCHBOARD", prefix: "switchboard", enabled: true, url: null, status: "ACTIVE", version: "v6.0.0-dev.193", config: null, selectedRessource: null }] }),
      "doc-1",
    );
    expect(yaml).toMatch(
      /readinessProbe:\s*\n\s*enabled: true\s*\n\s*exec: null\s*\n\s*httpGet:\s*\n\s*path: \/health\s*\n\s*port: http/,
    );
    expect(yaml).not.toContain("path: /ready");
  });
});

describe("switchboardHasReadyEndpoint", () => {
  // tags observed live in the cluster, with their real /ready behaviour
  it.each([
    ["v6.2.3-dev.2", true],
    ["v6.2.2-dev.0", true],
    ["v6.2.1", true],
    ["v6.2.0-rc.8", true],
    ["v6.2.0-dev.46", true],
    ["v6.2.0-dev.12", true],
    ["v6.2.0-dev.4", true],
    ["v6.2.0-dev.3", false],
    ["v6.0.0-dev.193", false],
    ["v6.0.0-dev.192", false],
    ["v1.3.8", false],
  ])("%s -> %s", (tag, expected) => {
    expect(switchboardHasReadyEndpoint(tag as string)).toBe(expected);
  });

  it("treats floating and unparseable tags as current", () => {
    expect(switchboardHasReadyEndpoint("dev")).toBe(true);
    expect(switchboardHasReadyEndpoint("latest")).toBe(true);
    expect(switchboardHasReadyEndpoint("")).toBe(true);
  });

  it("ranks a release above its own prereleases", () => {
    expect(switchboardHasReadyEndpoint("v6.2.0")).toBe(true);
  });
});

describe("generateValuesYaml — docling", () => {
  const doclingService = (enabled: boolean) => ({
    type: "DOCLING" as const,
    prefix: "docling",
    enabled,
    url: null,
    status: "ACTIVE" as const,
    version: null,
    config: null,
    selectedRessource: null,
  });

  it("emits enabled: false when the tenant has no docling service", async () => {
    const yaml = await generateValuesYaml(dbStub, envState({}), "doc-docling-none");
    expect(yaml).toMatch(/docling:\s*\n\s*enabled: false/);
  });

  it("emits enabled: true when a docling service is enabled", async () => {
    const yaml = await generateValuesYaml(
      dbStub,
      envState({ services: [doclingService(true)] }),
      "doc-docling-on",
    );
    expect(yaml).toMatch(/docling:\s*\n\s*enabled: true/);
  });

  it("emits enabled: false when the docling service exists but is switched off", async () => {
    const yaml = await generateValuesYaml(
      dbStub,
      envState({ services: [doclingService(false)] }),
      "doc-docling-off",
    );
    expect(yaml).toMatch(/docling:\s*\n\s*enabled: false/);
  });

  it("always emits the key, so a pin bump's fleet-wide diff stays readable", async () => {
    const yaml = await generateValuesYaml(dbStub, envState({}), "doc-docling-key");
    expect(yaml).toContain("docling:");
  });
});

describe("service type enum", () => {
  it("accepts PAPERLESS", async () => {
    const { VetraCloudEnvironmentServiceTypeSchema } = await import(
      "../../document-models/vetra-cloud-environment/v1/gen/schema/zod.js"
    );
    expect(VetraCloudEnvironmentServiceTypeSchema.parse("PAPERLESS")).toBe("PAPERLESS");
  });

  it("accepts SPECKLE", async () => {
    const { VetraCloudEnvironmentServiceTypeSchema } = await import(
      "../../document-models/vetra-cloud-environment/v1/gen/schema/zod.js"
    );
    expect(VetraCloudEnvironmentServiceTypeSchema.parse("SPECKLE")).toBe("SPECKLE");
  });
});

describe("generateValuesYaml — paperless", () => {
  const paperlessService = (enabled: boolean) => ({
    type: "PAPERLESS" as const,
    prefix: "paperless",
    enabled,
    url: null,
    status: "ACTIVE" as const,
    version: null,
    config: null,
    selectedRessource: null,
  });

  it("emits enabled: false when the tenant has no paperless service", async () => {
    const yaml = await generateValuesYaml(dbStub, envState({}), "doc-paperless-none");
    expect(yaml).toMatch(/paperless:\s*\n\s*enabled: false/);
  });

  it("emits enabled: true when a paperless service is enabled", async () => {
    const yaml = await generateValuesYaml(
      dbStub,
      envState({ services: [paperlessService(true)] }),
      "doc-paperless-on",
    );
    expect(yaml).toMatch(/paperless:\s*\n\s*enabled: true/);
  });

  it("emits enabled: false when the paperless service exists but is switched off", async () => {
    const yaml = await generateValuesYaml(
      dbStub,
      envState({ services: [paperlessService(false)] }),
      "doc-paperless-off",
    );
    expect(yaml).toMatch(/paperless:\s*\n\s*enabled: false/);
  });

  it("does not touch the docling flag", async () => {
    const yaml = await generateValuesYaml(
      dbStub,
      envState({ services: [paperlessService(true)] }),
      "doc-paperless-docling",
    );
    expect(yaml).toMatch(/docling:\s*\n\s*enabled: false/);
  });
});

describe("generateValuesYaml — speckle", () => {
  const speckleService = (enabled: boolean) => ({
    type: "SPECKLE" as const,
    prefix: "speckle",
    enabled,
    url: null,
    status: "ACTIVE" as const,
    version: null,
    config: null,
    selectedRessource: null,
  });
  const appServices = () =>
    (["SWITCHBOARD", "CONNECT"] as const).map((type) => ({
      ...speckleService(true),
      type,
      prefix: type.toLowerCase(),
    }));

  // Every PH_REGISTRY_PACKAGES value in the rendered YAML (switchboard + connect).
  function registryPackages(yaml: string): string[] {
    return [...yaml.matchAll(/PH_REGISTRY_PACKAGES: "([^"]*)"/g)].map((m) => m[1]);
  }

  function connectPackages(yaml: string): unknown {
    const match = /PH_CONNECT_CONFIG_JSON: "((?:[^"\\]|\\.)*)"/.exec(yaml);
    if (!match) return undefined;
    const unquoted = match[1].replace(/\\(["\\])/g, "$1");
    return (JSON.parse(unquoted) as { packages?: unknown }).packages;
  }

  const originalEnv = process.env.SPECKLE_ADDON_PACKAGE;
  afterEach(() => {
    if (originalEnv === undefined) delete process.env.SPECKLE_ADDON_PACKAGE;
    else process.env.SPECKLE_ADDON_PACKAGE = originalEnv;
  });
  beforeEach(() => {
    delete process.env.SPECKLE_ADDON_PACKAGE;
  });

  it("emits enabled: false when the tenant has no speckle service", async () => {
    const yaml = await generateValuesYaml(dbStub, envState({}), "doc-speckle-none");
    expect(yaml).toMatch(/speckle:\s*\n\s*enabled: false/);
  });

  it("emits enabled: true when a speckle service is enabled", async () => {
    const yaml = await generateValuesYaml(
      dbStub,
      envState({ services: [speckleService(true)] }),
      "doc-speckle-on",
    );
    expect(yaml).toMatch(/speckle:\s*\n\s*enabled: true/);
  });

  it("emits enabled: false when the speckle service exists but is switched off", async () => {
    const yaml = await generateValuesYaml(
      dbStub,
      envState({ services: [speckleService(false)] }),
      "doc-speckle-off",
    );
    expect(yaml).toMatch(/speckle:\s*\n\s*enabled: false/);
  });

  it("always emits the speckle key", async () => {
    const yaml = await generateValuesYaml(
      dbStub,
      envState({ services: appServices() }),
      "doc-speckle-always",
    );
    expect(yaml).toMatch(/^speckle:$/m);
  });

  it("emits the oidc allowedSubjects block when the tenant has an owner", async () => {
    const yaml = await generateValuesYaml(
      dbStub,
      envState({ owner: "0xAbC0000000000000000000000000000000000001", services: [speckleService(true)] }),
      "doc-speckle-oidc-owner",
    );
    expect(yaml).toMatch(
      /speckle:\s*\n\s*enabled: true\s*\n\s*oidc:\s*\n\s*allowedSubjects:\s*\n\s*- "0xabc0000000000000000000000000000000000001"/,
    );
  });

  it("omits the oidc block when the tenant has no owner", async () => {
    const yaml = await generateValuesYaml(
      dbStub,
      envState({ owner: null, services: [speckleService(true)] }),
      "doc-speckle-oidc-no-owner",
    );
    expect(yaml).toMatch(/speckle:\s*\n\s*enabled: true$/m);
    expect(yaml).not.toContain("oidc:");
  });

  it("omits the oidc block when speckle is disabled, even with an owner set", async () => {
    const yaml = await generateValuesYaml(
      dbStub,
      envState({ owner: "0xAbC0000000000000000000000000000000000001", services: [speckleService(false)] }),
      "doc-speckle-oidc-disabled",
    );
    expect(yaml).toMatch(/speckle:\s*\n\s*enabled: false$/m);
    expect(yaml).not.toContain("oidc:");
  });

  it("does not touch the docling or paperless flags", async () => {
    const yaml = await generateValuesYaml(
      dbStub,
      envState({ services: [speckleService(true)] }),
      "doc-speckle-others",
    );
    expect(yaml).toMatch(/docling:\s*\n\s*enabled: false/);
    expect(yaml).toMatch(/paperless:\s*\n\s*enabled: false/);
  });

  it("appends the add-on package to switchboard, connect and connect.packages when enabled", async () => {
    const yaml = await generateValuesYaml(
      dbStub,
      envState({
        services: [...appServices(), speckleService(true)],
        packages: [{ name: "minesweeper", version: "1.0.6", registry: "https://registry.vetra.io" }],
      }),
      "doc-speckle-pkg-on",
    );
    const lists = registryPackages(yaml);
    expect(lists).toHaveLength(2);
    for (const list of lists) {
      expect(list).toBe(`minesweeper@1.0.6,${SPECKLE_ADDON_PACKAGE_DEFAULT}`);
    }
    expect(connectPackages(yaml)).toEqual([
      { packageName: "minesweeper", version: "1.0.6" },
      { packageName: "speckle-package", version: "1.0.1" },
    ]);
  });

  it("leaves the package out when speckle is switched off", async () => {
    const yaml = await generateValuesYaml(
      dbStub,
      envState({
        services: [...appServices(), speckleService(false)],
        packages: [{ name: "minesweeper", version: "1.0.6", registry: "https://registry.vetra.io" }],
      }),
      "doc-speckle-pkg-off",
    );
    const lists = registryPackages(yaml);
    expect(lists).toHaveLength(2);
    for (const list of lists) {
      expect(list).toBe("minesweeper@1.0.6");
    }
    expect(yaml).not.toContain("speckle-package");
    expect(connectPackages(yaml)).toEqual([
      { packageName: "minesweeper", version: "1.0.6" },
    ]);
  });

  it("does not duplicate a speckle-package the user installed; the user's version wins", async () => {
    const yaml = await generateValuesYaml(
      dbStub,
      envState({
        services: [...appServices(), speckleService(true)],
        packages: [{ name: "speckle-package", version: "2.3.4", registry: "https://registry.vetra.io" }],
      }),
      "doc-speckle-pkg-user",
    );
    const lists = registryPackages(yaml);
    expect(lists).toHaveLength(2);
    for (const list of lists) {
      expect(list).toBe("speckle-package@2.3.4");
    }
    expect(connectPackages(yaml)).toEqual([
      { packageName: "speckle-package", version: "2.3.4" },
    ]);
  });

  it("honours the SPECKLE_ADDON_PACKAGE override, including scoped names", async () => {
    process.env.SPECKLE_ADDON_PACKAGE = "@powerhousedao/speckle@0.2.0-dev.1";
    const yaml = await generateValuesYaml(
      dbStub,
      envState({ services: [...appServices(), speckleService(true)] }),
      "doc-speckle-pkg-env",
    );
    const lists = registryPackages(yaml);
    expect(lists).toHaveLength(2);
    for (const list of lists) {
      expect(list).toBe("@powerhousedao/speckle@0.2.0-dev.1");
    }
    expect(connectPackages(yaml)).toEqual([
      { packageName: "@powerhousedao/speckle", version: "0.2.0-dev.1" },
    ]);
  });

  it("effectivePackages matches a user package by scoped name from the override", () => {
    process.env.SPECKLE_ADDON_PACKAGE = "@powerhousedao/speckle@0.2.0";
    const pkgs = effectivePackages(
      envState({
        services: [speckleService(true)],
        packages: [{ name: "@powerhousedao/speckle", version: null, registry: "https://registry.vetra.io" }],
      }),
    );
    expect(pkgs).toEqual([{ name: "@powerhousedao/speckle", version: null }]);
  });
});

describe("generateValuesYaml — workflows master key", () => {
  const SWITCHBOARD = {
    type: "SWITCHBOARD" as const,
    prefix: "switchboard",
    enabled: true,
    url: null,
    status: "ACTIVE" as const,
    version: null,
    config: null,
    selectedRessource: null,
  };
  const transit = {
    authenticate: vi.fn(),
    ensureTenantKey: vi.fn().mockResolvedValue(undefined),
    keyFor: vi.fn(),
    encrypt: vi.fn(async (tenantId: string, plaintext: string) => `vault:v1:${tenantId}:${plaintext}`),
    decrypt: vi.fn(),
  } as unknown as OpenBaoTransitClient;
  let secretsDb: Kysely<SecretsDB>;
  let secrets: SecretsService;

  beforeEach(async () => {
    secretsDb = new KyselyImpl<SecretsDB>({ dialect: new PGliteDialect(new PGlite()) });
    await upSecrets(secretsDb);
    secrets = createSecretsService({ db: secretsDb, transit });
  });
  afterEach(async () => {
    await secretsDb.destroy();
  });

  async function masterKeyRows() {
    return secretsDb
      .selectFrom("tenant_secrets")
      .select(["tenantId", "ciphertext"])
      .where("key", "=", WORKFLOWS_MASTER_KEY)
      .execute();
  }

  it("generates one 32-byte key per switchboard tenant and keeps it across renders", async () => {
    const state = envState({ services: [SWITCHBOARD] });
    const first = await generateValuesYaml(dbStub, state, "doc-mk", secrets);
    const [row] = await masterKeyRows();
    const key = (row.ciphertext ?? "").split(":").pop()!;
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    // The value reaches the pod through the tenant Secret, never values.yaml.
    expect(first).not.toContain(key);

    await generateValuesYaml(dbStub, state, "doc-mk", secrets);
    expect(await masterKeyRows()).toEqual([row]);
  });

  it("generates none for an environment without a switchboard", async () => {
    const connect = { ...SWITCHBOARD, type: "CONNECT" as const, prefix: "connect" };
    await generateValuesYaml(dbStub, envState({ services: [connect] }), "doc-mk", secrets);
    expect(await masterKeyRows()).toEqual([]);
  });
});

describe("generateValuesYaml — processor cursor keying", () => {
  const originalFlag = process.env.TENANT_LEGACY_PROCESSOR_IDS;
  afterEach(() => {
    if (originalFlag === undefined) delete process.env.TENANT_LEGACY_PROCESSOR_IDS;
    else process.env.TENANT_LEGACY_PROCESSOR_IDS = originalFlag;
  });
  beforeEach(() => {
    delete process.env.TENANT_LEGACY_PROCESSOR_IDS;
  });

  const switchboardOnly = () =>
    envState({
      services: [
        { type: "SWITCHBOARD", prefix: "switchboard", enabled: true, url: null, status: "ACTIVE", version: null, config: null, selectedRessource: null },
      ],
    });

  it("gives the tenant reactor stable cursor keys by default", async () => {
    const yaml = await generateValuesYaml(dbStub, switchboardOnly(), "doc-procids");
    expect(yaml).toContain('REACTOR_LEGACY_PROCESSOR_IDS: "false"');
  });

  it("only sets it on the switchboard — connect runs no processors", async () => {
    const yaml = await generateValuesYaml(dbStub, switchboardOnly(), "doc-procids-sb");
    const hits = [...yaml.matchAll(/REACTOR_LEGACY_PROCESSOR_IDS:/g)];
    expect(hits).toHaveLength(1);
  });

  it("reverts the fleet to position keying when TENANT_LEGACY_PROCESSOR_IDS=true", async () => {
    // Escape hatch: flip the switchboard env, no release needed.
    process.env.TENANT_LEGACY_PROCESSOR_IDS = "true";
    const yaml = await generateValuesYaml(dbStub, switchboardOnly(), "doc-procids-legacy");
    expect(yaml).toContain('REACTOR_LEGACY_PROCESSOR_IDS: "true"');
  });

  it("treats any value other than \"true\" as stable keys", async () => {
    process.env.TENANT_LEGACY_PROCESSOR_IDS = "yes";
    const yaml = await generateValuesYaml(dbStub, switchboardOnly(), "doc-procids-odd");
    expect(yaml).toContain('REACTOR_LEGACY_PROCESSOR_IDS: "false"');
  });
});

describe("routedGenericHosts mirrors the rendered vetra.io hosts", () => {
  beforeEach(() => vi.stubEnv("FUSION_IMAGE_PROJECTS", "app-sektar"));
  afterEach(() => vi.unstubAllEnvs());

  const svc = (type: string, prefix: string, extra: Record<string, unknown> = {}) =>
    ({
      type,
      prefix,
      enabled: true,
      url: null,
      status: "ACTIVE",
      version: null,
      config: null,
      selectedRessource: null,
      ...extra,
    }) as never;
  const clintSvc = (prefix = "vetra-agent") =>
    svc("CLINT", prefix, {
      config: {
        package: { registry: "https://registry.dev.vetra.io", name: "vetra-cli", version: "dev" },
        env: [],
        serviceCommand: null,
        selectedRessource: null,
      },
    });
  const fusion = (prefix = "fusion") =>
    svc("FUSION", prefix, { version: "1.2.3" });
  const sektarImage = {
    image: "cr.vetra.io/app-sektar/sektar",
    env: [],
    autoUpdate: false,
    autoUpdateTagPattern: null,
  };
  const hostMode = {
    ...sektarImage,
    env: [{ name: "PH_HOST", value: "cli", isSecret: false }],
  };
  const custom = (domain: string) => ({ enabled: true, domain, dnsRecords: [] });

  const cases: Array<[string, Partial<VetraCloudEnvironmentState>]> = [
    ["switchboard + connect", { services: [svc("SWITCHBOARD", "switchboard"), svc("CONNECT", "connect")] }],
    ["sole connect at the apex", { services: [svc("CONNECT", "connect")] }],
    ["pinned apex", { apexService: "SWITCHBOARD", services: [svc("SWITCHBOARD", "switchboard"), svc("CONNECT", "connect")] }],
    ["sole CLINT studio", { services: [clintSvc()] }],
    ["two CLINT agents", { services: [clintSvc("a"), clintSvc("b")] }],
    ["sektar FUSION host", { services: [fusion()], fusion: hostMode }],
    ["FUSION host beside switchboard/connect", { services: [svc("SWITCHBOARD", "switchboard"), svc("CONNECT", "connect"), fusion("app")], fusion: hostMode }],
    ["FUSION app beside switchboard", { services: [svc("SWITCHBOARD", "switchboard"), fusion()], fusion: sektarImage }],
    ["FUSION without an image", { services: [svc("SWITCHBOARD", "switchboard"), fusion()] }],
    ["FUSION pinned to a custom apex", { apexService: "FUSION", customDomain: custom("sektar.example.com"), services: [fusion()], fusion: hostMode }],
    ["connect pinned to a custom apex", { apexService: "CONNECT", customDomain: custom("acme.com"), services: [svc("SWITCHBOARD", "switchboard"), svc("CONNECT", "connect")] }],
    ["non-apex custom domain", { customDomain: custom("acme.com"), services: [svc("SWITCHBOARD", "switchboard"), svc("CONNECT", "connect")] }],
    ["disabled services", { services: [svc("SWITCHBOARD", "switchboard", { enabled: false }), svc("CONNECT", "web")] }],
  ];

  it.each(cases)("%s", async (_name, overrides) => {
    const state = envState({ genericSubdomain: "tall-duck-ab12", ...overrides });
    const base = state.genericBaseDomain ?? "vetra.io";
    const yaml = await generateValuesYaml(dbStub, state, "doc-hosts");
    // Hosts of the top-level blocks the chart actually renders (a disabled
    // switchboard/connect block still carries its host line).
    const rendered = yaml
      .split(/\n(?=\S)/)
      .filter((block) => /^\s+enabled: true$/m.test(block.split("\n")[1] ?? ""))
      .flatMap((block) => [...block.matchAll(/host: "([^"]+)"/g)].map((m) => m[1]))
      .filter((h) => h.endsWith(`.${base}`));
    expect([...routedGenericHosts(state)].sort()).toStrictEqual(
      [...new Set(rendered)].sort(),
    );
  });
});

describe("generateValuesYaml — livekit", () => {
  const voice = (enabled: boolean) => ({
    type: "LIVEKIT" as const,
    prefix: "voice",
    enabled,
  });
  const render = (services: ReturnType<typeof voice>[]) =>
    generateValuesYaml(
      dbStub,
      envState({ services } as Parameters<typeof envState>[0]),
      "doc-livekit",
    );

  it("emits the flag always, and true only while the service is on", async () => {
    expect(await render([])).toMatch(/^livekit:\n  enabled: false$/m);
    expect(await render([voice(false)])).toMatch(/^livekit:\n  enabled: false$/m);
    expect(await render([voice(true)])).toMatch(/^livekit:\n  enabled: true$/m);
  });

  it("turns recording on by its own switch", async () => {
    const recording = { ...voice(true), type: "LIVEKIT_RECORDING" as const, prefix: "voice-recording" };
    const both = await generateValuesYaml(
      dbStub,
      envState({ services: [voice(true), recording] } as Parameters<typeof envState>[0]),
      "doc-livekit",
    );
    expect(both).toMatch(/^livekit:\n  enabled: true\n  recording:\n    enabled: true$/m);
    expect(await render([voice(true)])).toMatch(
      /^livekit:\n  enabled: true\n  recording:\n    enabled: false$/m,
    );
    const s = envState({ services: [recording] } as Parameters<typeof envState>[0]);
    expect(isTypeAtApex(s, "LIVEKIT_RECORDING")).toBe(false);
  });

  it("is a service type of the model and never claims the apex", async () => {
    const { VetraCloudEnvironmentServiceTypeSchema } = await import(
      "../../document-models/vetra-cloud-environment/v1/gen/schema/zod.js"
    );
    expect(VetraCloudEnvironmentServiceTypeSchema.parse("LIVEKIT")).toBe("LIVEKIT");
    const s = envState({ services: [voice(true)] } as Parameters<typeof envState>[0]);
    expect(isTypeAtApex(s, "LIVEKIT")).toBe(false);
  });
});

describe("generateValuesYaml — studio worker", () => {
  const LISTED = "c497cfbd-0000-4000-8000-000000000001";
  const svc = (type: "SWITCHBOARD" | "CONNECT" | "STUDIO_WORKER", prefix: string, enabled = true) =>
    ({
      type,
      prefix,
      enabled,
      url: null,
      status: "ACTIVE",
      version: null,
      config: null,
      selectedRessource: null,
    }) as const;
  const worker = (enabled = true) => svc("STUDIO_WORKER", "studio-worker", enabled);
  const others = [svc("SWITCHBOARD", "switchboard"), svc("CONNECT", "connect")];
  const packages = [{ name: "minesweeper", version: "1.0.6", registry: "https://registry.vetra.io" }];
  const state = (services: unknown[], extra: Partial<VetraCloudEnvironmentState> = {}) =>
    envState({ services, packages, ...extra } as Parameters<typeof envState>[0]);
  const render = (services: unknown[], documentId = LISTED, extra: Partial<VetraCloudEnvironmentState> = {}) =>
    generateValuesYaml(dbStub, state(services, extra), documentId);
  const block = (yaml: string) => yaml.slice(yaml.indexOf("\nstudioWorker:\n") + 1);
  const packageLists = (yaml: string) =>
    [...yaml.matchAll(/PH_REGISTRY_PACKAGES: "([^"]*)"/g)].map((m) => m[1]);
  const OFF = "studioWorker:\n  enabled: false\n";

  beforeEach(() => {
    vi.stubEnv("STUDIO_WORKER_ENVIRONMENTS", `someone-else, ${LISTED}`);
    vi.stubEnv("STUDIO_ADDON_PACKAGE", "");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("on for a listed environment, with its id", async () => {
    const yaml = await render([...others, worker()]);
    expect(block(yaml)).toBe(`studioWorker:\n  enabled: true\n  environmentId: "${LISTED}"\n`);
    const list = `minesweeper@1.0.6,${STUDIO_ADDON_PACKAGE_DEFAULT}`;
    expect(packageLists(yaml)).toEqual([list, list]);
  });

  it("on in the document but not listed: enabled: false, and no package", async () => {
    for (const setting of ["someone-else", `${LISTED}0`, LISTED.slice(0, 8), "", " , ", "*"]) {
      vi.stubEnv("STUDIO_WORKER_ENVIRONMENTS", setting);
      const yaml = await render([...others, worker()]);
      expect(block(yaml)).toBe(OFF);
      expect(yaml).not.toContain("workos-studio");
      // Byte for byte what the environment got without the service.
      expect(yaml).toBe(await render(others));
    }
  });

  it("always emitted", async () => {
    for (const services of [[], others, [...others, worker(false)]]) {
      const yaml = await render(services);
      expect(block(yaml)).toBe(OFF);
      expect(yaml).not.toContain("workos-studio");
    }
  });

  it("never at the apex", async () => {
    expect(isTypeAtApex(state([worker()]), "STUDIO_WORKER")).toBe(false);
    expect(routedGenericHosts(state([...others, worker()]))).toEqual(
      routedGenericHosts(state(others)),
    );
    // A lone service keeps the bare host beside it.
    const yaml = await render([svc("CONNECT", "connect"), worker()]);
    expect(yaml).toMatch(/host: "?test\.vetra\.io"?$/m);
  });

  it("a version the user chose stays", async () => {
    const chosen = { name: "@froid1911/workos-studio", version: "9.9.9", registry: "https://registry.vetra.io" };
    const s = state([worker()], { packages: [chosen] });
    expect(effectivePackages(s, LISTED)).toEqual([{ name: chosen.name, version: "9.9.9" }]);
  });

  it("takes the package of STUDIO_ADDON_PACKAGE", () => {
    vi.stubEnv("STUDIO_ADDON_PACKAGE", "@froid1911/workos-studio@0.2.0-dev.1");
    expect(effectivePackages(state([worker()], { packages: [] }), LISTED)).toEqual([
      { name: "@froid1911/workos-studio", version: "0.2.0-dev.1" },
    ]);
  });

  it("adds no package when nobody says which environment it is", () => {
    expect(effectivePackages(state([worker()], { packages: [] }))).toEqual([]);
  });

  it("turning it on changes nothing of the other packages", async () => {
    const off = await render(others);
    const on = await render([...others, worker()]);
    // Without the add-on's own package and block, both renderings are the same.
    const without = (yaml: string) =>
      yaml
        .replaceAll(`,${STUDIO_ADDON_PACKAGE_DEFAULT}`, "")
        .replace(/,\{\\"packageName\\":\\"@froid1911\/workos-studio\\"[^}]*\}/, "")
        .replace(block(yaml), "");
    expect(without(on)).toBe(without(off));
  });

  it("is a service type a document may have", async () => {
    const { VetraCloudEnvironmentServiceTypeSchema } = await import(
      "../../document-models/vetra-cloud-environment/v1/gen/schema/zod.js"
    );
    expect(VetraCloudEnvironmentServiceTypeSchema.parse("STUDIO_WORKER")).toBe("STUDIO_WORKER");
    expect(environmentProblems(state([worker()]))).toEqual([]);
  });
});

describe("mayHaveStudioWorker", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("is only who the setting names", () => {
    expect(mayHaveStudioWorker("b", "a,b , c")).toBe(true);
    expect(mayHaveStudioWorker("d", "a,b,c")).toBe(false);
    expect(mayHaveStudioWorker("a b", "a b,c")).toBe(true);
    expect(mayHaveStudioWorker("", "a,,b,")).toBe(false);
    expect(mayHaveStudioWorker("a", "")).toBe(false);
  });

  it("reads STUDIO_WORKER_ENVIRONMENTS, and names nobody without it", () => {
    vi.stubEnv("STUDIO_WORKER_ENVIRONMENTS", undefined);
    expect(mayHaveStudioWorker("a")).toBe(false);
    vi.stubEnv("STUDIO_WORKER_ENVIRONMENTS", "a");
    expect(mayHaveStudioWorker("a")).toBe(true);
  });
});
