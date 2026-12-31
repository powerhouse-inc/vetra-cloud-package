import { environmentProblems } from "./environment-values.js";
import { execFile, execFileSync } from "node:child_process";
import { writeFileSync, mkdirSync, rmSync, existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { promisify } from "node:util";
import { childLogger } from "document-model";
import type { Kysely } from "kysely";
import type {
  VetraCloudEnvironmentService,
  VetraCloudEnvironmentState,
  VetraCloudRessourceSize,
} from "../../document-models/vetra-cloud-environment/index.js";
import { backupFolder } from "./backup-folders.js";
import { livekitPort } from "./livekit-ports.js";
import type { DB } from "./schema.js";
import { MANAGED_MARKER, computeOrphanTenantDirs, isManagedValues } from "./gc.js";
import { isStudioAgentPackage } from "../../shared/studio-package.js";
import { isApexCapable } from "../../shared/apex.js";
import {
  lookupWarm,
  lookupHeld,
  type AppImageProjectResolver,
  type HoldLookup,
  type WarmPoolLookup,
} from "./app-image-project.js";
import {
  WORKFLOWS_MASTER_KEY,
  type SecretsService,
} from "../../subgraphs/vetra-cloud-secrets/services/secrets-service.js";
import { ATTACHMENT_SIGNING_KEY } from "../../subgraphs/vetra-apps/settings/names.js";

const execFileAsync = promisify(execFile);

const logger = childLogger(["gitops"]);

// ---------------------------------------------------------------------------
// Mutex — serializes syncs within a single process to avoid redundant clones
// ---------------------------------------------------------------------------

class GitMutex {
  private queue: (() => void)[] = [];
  private locked = false;

  async acquire(): Promise<void> {
    if (!this.locked) {
      this.locked = true;
      return;
    }
    return new Promise<void>((resolve) => {
      this.queue.push(resolve);
    });
  }

  release(): void {
    const next = this.queue.shift();
    if (next) {
      next();
    } else {
      this.locked = false;
    }
  }
}

const gitMutex = new GitMutex();
const MAX_PUSH_RETRIES = 3;

const GIT_AUTHOR_NAME = process.env.GITOPS_AUTHOR_NAME ?? "vetra-cloud-processor";
const GIT_AUTHOR_EMAIL = process.env.GITOPS_AUTHOR_EMAIL ?? "noreply@vetra.io";

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

interface GitOpsConfig {
  /** URL of the remote gitops repo (used for ephemeral clones). */
  repoUrl: string;
  remote: string;
  branch: string;
}

function getConfig(): GitOpsConfig {
  const repoUrl = getRepoUrl();
  return {
    repoUrl,
    remote: process.env.GITOPS_REMOTE ?? "origin",
    branch: process.env.GITOPS_BRANCH ?? "main",
  };
}

/**
 * Resolve the remote repo URL.
 *
 * Supports two env-var modes:
 *  1. GITOPS_REPO_URL  — explicit URL (preferred in production)
 *  2. GITOPS_REPO_PATH — local checkout; we read the remote URL from it
 *     (backwards-compatible with existing .env files)
 *
 * When GITOPS_GITHUB_PAT is set, injects the token into https:// URLs so
 * ephemeral clones can authenticate.
 */
function getRepoUrl(): string {
  let url = process.env.GITOPS_REPO_URL;

  if (!url) {
    const repoPath = process.env.GITOPS_REPO_PATH;
    if (!repoPath) {
      throw new Error(
        "Either GITOPS_REPO_URL or GITOPS_REPO_PATH environment variable is required",
      );
    }
    const remote = process.env.GITOPS_REMOTE ?? "origin";
    url = execFileSync("git", ["-C", repoPath, "remote", "get-url", remote], {
      encoding: "utf-8",
      timeout: 10_000,
    }).trim();
  }

  // Inject PAT for https URLs
  const pat = process.env.GITOPS_GITHUB_PAT;
  if (pat && url.startsWith("https://")) {
    const parsed = new URL(url);
    parsed.username = pat;
    parsed.password = "x-oauth-basic";
    url = parsed.toString();
  }

  return url;
}

/**
 * Redact credentials from a URL for safe logging.
 */
function redactUrl(url: string): string {
  try {
    const parsed = new URL(url);
    if (parsed.username || parsed.password) {
      parsed.username = "***";
      parsed.password = "***";
      return parsed.toString();
    }
    return url;
  } catch {
    return url;
  }
}

// ---------------------------------------------------------------------------
// Git helpers
// ---------------------------------------------------------------------------

async function git(args: string[], cwd: string): Promise<string> {
  // Redact repo URLs from logged args to avoid leaking credentials
  const safeArgs = args.map((arg) =>
    arg.startsWith("https://") ? redactUrl(arg) : arg,
  );
  logger.info(`Running: git ${safeArgs.join(" ")}`);

  const { stdout } = await execFileAsync("git", args, {
    cwd,
    encoding: "utf-8",
    timeout: 60_000,
  });
  return stdout.trim();
}

// ---------------------------------------------------------------------------
// Tenant ID & subdomain
// ---------------------------------------------------------------------------

export function toKebabCase(name: string): string {
  return name
    .replace(/([a-z])([A-Z])/g, "$1-$2")
    .replace(/[\s_]+/g, "-")
    .toLowerCase();
}

/**
 * Build a unique infrastructure tenant ID.
 *
 * Format: `<subdomain>-<shortDocId>`
 *
 * The subdomain alone can collide (250k namespace), so we append the first 8
 * hex chars of the documentId to guarantee uniqueness.
 */
export function getTenantId(
  subdomain: string,
  documentId: string,
): string {
  // DNS-1123 safe: the id is a namespace / ArgoCD Application name. Newer
  // document ids are mixed-case and may contain "_" (e.g. "dIxU_XWyp…"), which
  // made the ApplicationSet reject the app so the env never deployed.
  const shortId = documentId.replace(/[^a-zA-Z0-9]/g, "").slice(0, 8).toLowerCase();
  return `${subdomain}-${shortId}`;
}

// ---------------------------------------------------------------------------
// YAML escaping
// ---------------------------------------------------------------------------

/**
 * Escape a string for safe interpolation into a YAML value.
 * Wraps in double quotes and escapes inner backslashes, double quotes,
 * and newlines.
 */
function yamlQuote(value: string): string {
  const escaped = value
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\n/g, "\\n");
  return `"${escaped}"`;
}

// ---------------------------------------------------------------------------
// Cert issuer
// ---------------------------------------------------------------------------

/**
 * cert-manager ClusterIssuer for per-env ingress certs. Defaults to
 * `letsencrypt-prod`; set `TENANT_CLUSTER_ISSUER=zerossl-prod` (on the
 * switchboard) to move per-env issuance onto ZeroSSL's independent budget so
 * warm-pool churn no longer exhausts the LE 50-certs/week cap on `vetra.io`.
 * Read lazily so env changes apply without a process restart (and tests can set it).
 */
function tenantClusterIssuer(): string {
  return process.env.TENANT_CLUSTER_ISSUER ?? "letsencrypt-prod";
}

const PROD_PACKAGE_REGISTRY = "https://registry.vetra.io";
const DEV_PACKAGE_REGISTRY = "https://registry.dev.vetra.io";

/**
 * The platform package registry: registry.vetra.io, unless the switchboard
 * overrides it with DEFAULT_PACKAGE_REGISTRY. Read lazily, like
 * tenantClusterIssuer.
 */
function platformPackageRegistry(): string {
  return process.env.DEFAULT_PACKAGE_REGISTRY || PROD_PACKAGE_REGISTRY;
}

function isDevRegistry(url: string): boolean {
  return url.trim().replace(/\/+$/, "") === DEV_PACKAGE_REGISTRY;
}

/**
 * Registry a tenant installs packages from, given what its document stored
 * (`url`, the env's defaultPackageRegistry or a package's own registry).
 *
 * Every environment uses the platform registry. Unset, or the dev registry
 * older documents stored (vetra.io once stamped it on new envs, and the plan
 * templates left it unset over a dev fallback), both resolve to it, so prod
 * packages load everywhere. PR previews are the one exception: their CI builds
 * publish to the dev registry, so they install from it. A custom third-party
 * registry is kept as is.
 */
export function resolvePackageRegistry(
  state: VetraCloudEnvironmentState,
  url: string | null | undefined,
): string {
  if (isPreviewEnv(state)) return url || DEV_PACKAGE_REGISTRY;
  if (!url || isDevRegistry(url)) return platformPackageRegistry();
  return url;
}

/**
 * Whether the tenant reactor keys processor cursors by array position.
 *
 * Position keying is the reactor's own default, and it makes cursor identity
 * depend on the order of the processor list. Adding or removing a package
 * reorders that list, so unrelated processors lose their place and replay
 * their drive from ordinal 0 — a cost that has nothing to do with the package
 * that changed. Stable keys derive from each processor's record id, namespace
 * or class name instead, so the list can change without disturbing cursors.
 *
 * We emit "false" (stable keys) for every tenant. tenants/pfnuer-{dev,prod}
 * already set this by hand; this makes it the platform default.
 *
 * Switching an environment over orphans its old position-keyed cursors, so it
 * replays once on the first render that carries this. The rollout is naturally
 * staged: a tenant only re-renders when it next reaches CHANGES_APPROVED.
 * Set TENANT_LEGACY_PROCESSOR_IDS=true on the switchboard to revert the fleet
 * without a release. Read lazily, like platformPackageRegistry.
 */
function tenantLegacyProcessorIds(): string {
  return process.env.TENANT_LEGACY_PROCESSOR_IDS === "true" ? "true" : "false";
}

// ---------------------------------------------------------------------------
// Custom-domain ingress fragment
// ---------------------------------------------------------------------------

function generateCustomDomainIngress(
  service: string,
  customDomain: string,
): string {
  const host = `${service}.${customDomain}`;
  const secretSuffix = customDomain.replace(/\./g, "-");
  return `
  additionalIngresses:
    - enabled: true
      className: traefik
      host: ${yamlQuote(host)}
      tls:
        enabled: true
        secretName: ${service}-custom-${secretSuffix}-tls
      annotations:
        cert-manager.io/cluster-issuer: ${tenantClusterIssuer()}`;
}

/**
 * Narrow `state.apexService` to the service types the processor actually
 * renders apex routing for. Returns null when no apex is requested or when
 * the pinned type is one we don't route (FUSION apex is handled in generateFusionBlock).
 */
function readApexService(
  state: VetraCloudEnvironmentState,
): "CONNECT" | "SWITCHBOARD" | "FUSION" | null {
  const v = state.apexService;
  if (v === "CONNECT" || v === "SWITCHBOARD" || v === "FUSION") return v;
  return null;
}

/**
 * Per-service TLS secret name. When a service is routed at the apex of a
 * custom domain, the cert covers that host; otherwise it covers the
 * generic `<service>.<subdomain>.vetra.io` host.
 */
function tlsSecretName(
  service: "switchboard" | "connect",
  subdomain: string,
  apexDomain: string | null,
): string {
  if (apexDomain) {
    return `${service}-${apexDomain.replace(/\./g, "-")}-tls`;
  }
  return `${service}-${subdomain}-vetra-io-tls`;
}

// ---------------------------------------------------------------------------
// Flattened single-label hosts (covered by the *.vetra.io wildcard cert)
// ---------------------------------------------------------------------------

/**
 * A service's generic `.vetra.io` ingress host, as a SINGLE DNS label so it is
 * covered by the cluster `*.vetra.io` wildcard cert (served via Traefik's
 * TLSStore/default — see infrastructure/wildcard-tls):
 *   apex  -> `<subdomain>.<baseDomain>`              (e.g. tall-duck-ab12.vetra.io)
 *   other -> `<subdomain>-<prefix>.<baseDomain>`     (e.g. tall-duck-ab12-connect.vetra.io)
 */
export function resolveGenericHost(
  subdomain: string,
  prefix: string,
  isApex: boolean,
  baseDomain: string,
): string {
  return isApex
    ? `${subdomain}.${baseDomain}`
    : `${subdomain}-${prefix}.${baseDomain}`;
}

/**
 * The service TYPE served at the env apex (`<subdomain>.vetra.io`). Explicit
 * `apexService` wins; otherwise a lone enabled *routable* service auto-claims the
 * apex (so a single-CLINT Studio gets the bare subdomain). Null when ambiguous
 * (multiple enabled services, none pinned) or when nothing routable is enabled.
 */
export function effectiveApexType(
  state: VetraCloudEnvironmentState,
): VetraCloudEnvironmentService["type"] | null {
  if (state.apexService) return state.apexService;
  const enabled = (state.services ?? []).filter(
    (s) => s.enabled && isApexCapable(s.type),
  );
  return enabled.length === 1 ? enabled[0].type : null;
}

/**
 * Whether a given service type is served at the apex. The bare apex host can
 * belong to only ONE service, so the type must have exactly one enabled instance
 * (guards multi-agent CLINT envs from colliding on the bare host).
 */
export function isTypeAtApex(
  state: VetraCloudEnvironmentState,
  type: VetraCloudEnvironmentService["type"],
): boolean {
  if (effectiveApexType(state) !== type) return false;
  const sameType = (state.services ?? []).filter(
    (s) => s.enabled && s.type === type,
  );
  return sameType.length === 1;
}

/** Guard: a single DNS label must be ≤63 chars (RFC 1035). */
export function assertHostLabelLength(host: string): void {
  const firstLabel = host.split(".")[0] ?? "";
  if (firstLabel.length > 63) {
    throw new Error(
      `Ingress host label exceeds 63 chars: "${firstLabel}" (${firstLabel.length}). ` +
        `Use a shorter service prefix.`,
    );
  }
}

// ---------------------------------------------------------------------------
// CLINT services — image, resource mapping, announce-token provisioning
// ---------------------------------------------------------------------------

const CLINT_RUNTIME_IMAGE =
  process.env.CLINT_RUNTIME_IMAGE_REPOSITORY ??
  "cr.vetra.io/powerhouse-inc-powerhouse/clint-runtime";

// Prebuilt per-agent images: the in-cluster clint-image-builder bakes each
// published agent into its own image at <base>/clint-agent/<sanitized-pkg>:<version>
// on publish, so pods start with pull + exec (no runtime `pnpm add`). The base
// is the Harbor project that also hosts clint-runtime.
const CLINT_AGENT_IMAGE_BASE =
  process.env.CLINT_AGENT_IMAGE_BASE ??
  CLINT_RUNTIME_IMAGE.replace(/\/[^/]+$/, "");

/** Container repo paths can't hold "@" and a scoped "/" would add an unintended
 *  path segment: strip a leading "@" and replace "/" with "-". Mirrors the
 *  sanitization in clint-image-builder's image-ref.ts. */
function sanitizeAgentPackageName(name: string): string {
  return name.replace(/^@/, "").replace(/\//g, "-");
}

function clintAgentImageRepository(pkgName: string): string {
  return `${CLINT_AGENT_IMAGE_BASE}/clint-agent/${sanitizeAgentPackageName(pkgName)}`;
}

/**
 * Resolve a package "version" that may be a dist-tag (latest/dev/staging) or
 * null into a concrete published version. The clint-image-builder only pushes
 * a prebuilt image per CONCRETE version, so the emitted image tag must be the
 * concrete version — otherwise a `latest`-pinned agent would reference a
 * `clint-agent/<pkg>:latest` tag that is never built (ImagePullBackOff).
 * Concrete versions pass through unchanged; falls back to the input (or
 * "latest") if the registry is unreachable.
 */
async function resolveConcreteVersion(
  registry: string,
  pkgName: string,
  version: string | null | undefined,
): Promise<string> {
  const requested = version ?? "latest";
  try {
    const base = registry.replace(/\/$/, "");
    const res = await fetch(`${base}/${pkgName}`);
    if (res.ok) {
      const body = (await res.json()) as {
        "dist-tags"?: Record<string, string>;
      };
      const concrete = (body["dist-tags"] ?? {})[requested];
      if (concrete) return concrete;
    }
  } catch (e) {
    logger.warn(
      `clint version resolution failed for ${pkgName}@${requested}: ${String(e)}`,
    );
  }
  return requested;
}

type ResourceSpec = {
  requests: { cpu: string; memory: string };
  limits: { cpu: string; memory: string };
  /**
   * V8 max old-space size in MB, used to derive `NODE_OPTIONS`. Without this
   * Node caps the heap at ~1.7Gi regardless of the cgroup limit, so a 4Gi pod
   * still OOMs the JS process. Sized to ~75% of the cgroup limit, leaving
   * room for stack, V8 metaspace, code, and native bindings.
   */
  nodeMaxOldSpaceMb: number;
};

/**
 * App-services map (Switchboard/Connect/Fusion). Calibrated so S equals
 * today's powerhouse-chart default — preventing regression on next sync for
 * any environment that hasn't yet picked a size.
 */
export const APP_RESOURCE_MAP: Record<VetraCloudRessourceSize, ResourceSpec> = {
  VETRA_AGENT_S: {
    requests: { cpu: "250m", memory: "512Mi" },
    limits: { cpu: "1", memory: "1Gi" },
    nodeMaxOldSpaceMb: 768,
  },
  VETRA_AGENT_M: {
    requests: { cpu: "500m", memory: "1Gi" },
    limits: { cpu: "2", memory: "2Gi" },
    nodeMaxOldSpaceMb: 1536,
  },
  VETRA_AGENT_L: {
    requests: { cpu: "1", memory: "2Gi" },
    limits: { cpu: "4", memory: "4Gi" },
    nodeMaxOldSpaceMb: 3072,
  },
  VETRA_AGENT_XL: {
    requests: { cpu: "2", memory: "4Gi" },
    limits: { cpu: "6", memory: "8Gi" },
    nodeMaxOldSpaceMb: 6144,
  },
  VETRA_AGENT_XXL: {
    requests: { cpu: "4", memory: "8Gi" },
    limits: { cpu: "8", memory: "16Gi" },
    nodeMaxOldSpaceMb: 12288,
  },
};

/** Persistent volume size for a clint agent's workdir (.ph: reactor store,
 *  agent memory, identity). PGlite + documents are small; 2Gi is ample for a
 *  studio. The chart provisions a per-agent PVC when this is emitted. */
const CLINT_AGENT_STORAGE = "25Gi";

/** CLINT agents — small-footprint runtime. nodeMaxOldSpaceMb is unused for
 *  CLINT (the runtime image isn't necessarily Node) but kept for type
 *  symmetry with APP_RESOURCE_MAP. */
const CLINT_RESOURCE_MAP: Record<VetraCloudRessourceSize, ResourceSpec> = {
  VETRA_AGENT_S: {
    requests: { cpu: "100m", memory: "256Mi" },
    limits: { cpu: "500m", memory: "512Mi" },
    nodeMaxOldSpaceMb: 384,
  },
  VETRA_AGENT_M: {
    requests: { cpu: "250m", memory: "512Mi" },
    limits: { cpu: "1", memory: "1Gi" },
    nodeMaxOldSpaceMb: 768,
  },
  VETRA_AGENT_L: {
    requests: { cpu: "500m", memory: "1Gi" },
    limits: { cpu: "2", memory: "2Gi" },
    nodeMaxOldSpaceMb: 1536,
  },
  VETRA_AGENT_XL: {
    requests: { cpu: "1", memory: "2Gi" },
    limits: { cpu: "4", memory: "4Gi" },
    nodeMaxOldSpaceMb: 3072,
  },
  VETRA_AGENT_XXL: {
    // Right-sized 2026-07-13 from measured 72h peaks incl. a full workshop/demo
    // event (193 agents): mem avg ~0.7Gi, p95 peak ~3.9Gi, absolute max 4.96Gi,
    // 0 agents >6Gi, 0 OOMKills. The old request==limit==8Gi (Guaranteed QoS)
    // reserved ~8x the average and pinned nodes. Split them: request 8Gi->3Gi
    // (covers avg + p95 with headroom; lets the scheduler pack ~2-3x more
    // studios/node) and limit 8Gi->6Gi (~20% over the observed max, so bursts
    // still work and no realistic OOM). CPU unchanged. Node heap 6144->4608
    // (~75% of the 6Gi cap).
    // 2026-10-17: full-suite builds (agent + `ph vetra --watch` + tsc/test
    // workers, each a Node process) OOMKilled a studio at 6Gi. Limit -> 16Gi
    // for those bursts; request 3Gi -> 4Gi. The heap cap is PER PROCESS
    // (NODE_OPTIONS reaches every child), so it stays well under the pod cap
    // at 6144MB: no single process can take the whole 16Gi.
    requests: { cpu: "750m", memory: "4Gi" },
    limits: { cpu: "4", memory: "16Gi" },
    nodeMaxOldSpaceMb: 6144,
  },
};

/**
 * Connect is a static asset server (serves the built SPA). Measured 7-day peak
 * across the fleet: ~3m CPU / 35Mi memory, FLAT across all studios and
 * insensitive to studio activity — event load (e.g. DWeb Camp, ~651 studios)
 * only adds more connect pods, never more per-pod work. So connect gets its own
 * tiny, size-independent map instead of sharing the heavy APP_RESOURCE_MAP
 * (which reserved up to 4 cores / 8Gi for a workload that never exceeds 35Mi).
 * Requests are ~2x the observed max memory and generous on CPU; limits keep a
 * large burst ceiling (Node GC / page-load spikes) so nothing ever throttles.
 * Size selection is intentionally ignored for connect — every tier is identical.
 */
const CONNECT_RESOURCES: ResourceSpec = {
  requests: { cpu: "25m", memory: "64Mi" },
  limits: { cpu: "500m", memory: "512Mi" },
  nodeMaxOldSpaceMb: 384,
};

/** The size a service runs at when none was selected. */
export const DEFAULT_RESOURCE_SIZE: VetraCloudRessourceSize = "VETRA_AGENT_S";

/**
 * Resolve the effective t-shirt size for a service. Reads the top-level
 * `selectedRessource` first, falls back to the legacy CLINT
 * `config.selectedRessource` (one-release transition), then to S.
 */
function readServiceSize(
  svc: VetraCloudEnvironmentService | undefined,
): VetraCloudRessourceSize {
  if (!svc) return DEFAULT_RESOURCE_SIZE;
  return (
    svc.selectedRessource ??
    svc.config?.selectedRessource ??
    DEFAULT_RESOURCE_SIZE
  );
}

/** PR preview envs (state.app.role === PREVIEW) run the slim profile. */
export function isPreviewEnv(state: VetraCloudEnvironmentState): boolean {
  return state.app?.role === "PREVIEW";
}

/** App-service size: previews always run the smallest size. */
function effectiveAppSize(
  state: VetraCloudEnvironmentState,
  svc: VetraCloudEnvironmentService | undefined,
): VetraCloudRessourceSize {
  return isPreviewEnv(state) ? "VETRA_AGENT_S" : readServiceSize(svc);
}

/**
 * Heuristic for classifying legacy env entries (those without an
 * explicit isSecret flag — pre-isSecret schema or pre-UI-update data).
 * Matches names commonly used for sensitive values; conservative on
 * purpose, only the well-known suffixes. Anything not matching is
 * treated as a plain env var. Explicit isSecret on the entry always
 * wins over this heuristic.
 */
const LEGACY_SECRET_NAME_PATTERN = /(_API_KEY|_SECRET|_PASSWORD|_TOKEN|_PRIVATE_KEY)$/;

export function classifyEnv(e: { name: string; value?: string | null; isSecret?: boolean | null }): "secret" | "plain" {
  if (e.isSecret === true) return "secret";
  if (e.isSecret === false) return "plain";
  // No explicit flag: fall back to name pattern. Used for legacy data
  // produced before the isSecret schema field shipped.
  return LEGACY_SECRET_NAME_PATTERN.test(e.name) ? "secret" : "plain";
}

/**
 * The tenant env vars and secrets the document itself declares, as the
 * gitops render routes them through the secrets service: every env entry of
 * every enabled CLINT service that has a package (generateClintBlock), a
 * secret only when it has a value. Used to rebuild a tenant's configuration
 * from its document (warm-pool claim) without anything written outside it.
 */
export function tenantConfigEntries(
  state: Pick<VetraCloudEnvironmentState, "services">,
): Array<{ key: string; value: string; secret: boolean }> {
  const out: Array<{ key: string; value: string; secret: boolean }> = [];
  for (const svc of state.services ?? []) {
    if (svc.type !== "CLINT" || !svc.enabled || !svc.config?.package) continue;
    for (const e of svc.config.env ?? []) {
      const secret = classifyEnv(e) === "secret";
      const value = e.value ?? "";
      if (secret && value === "") continue;
      out.push({ key: e.name, value, secret });
    }
  }
  return out;
}

// Switchboard auth env for a vetra-cli agent's embedded switchboard: auth on,
// document permissions off, i.e. the switchboard's ADMIN_ONLY policy — only
// the env owner (ADMINS) may read or write the Studio's documents. Per-document
// permissions would let any signed-in Renown user create documents there and
// inherit write access through relationships (Task 5.SIG review, C1).
// owner null → auth on, no ADMINS yet (next deploy adds it once claimed).
// No SKIP_CREDENTIAL_VERIFICATION: the embedded switchboard verifies bearer
// tokens against Renown (www.renown.id, the same instance studio logins use).
// Skipping it let anyone self-sign a token claiming the owner's address on the
// public studio URL — confirmed 2026-09-30 (forged admin token: 200 with skip,
// 401 without).
function switchboardAuthEnv(
  owner: string | null | undefined,
): { name: string; value: string }[] {
  const entries = [
    { name: "AUTH_ENABLED", value: "true" },
    { name: "DOCUMENT_PERMISSIONS_ENABLED", value: "false" },
  ];
  if (owner) entries.push({ name: "ADMINS", value: owner.toLowerCase() });
  return entries;
}

async function generateClintBlock(
  state: VetraCloudEnvironmentState,
  documentId: string,
  subdomain: string,
  baseDomain: string,
  tenantId: string,
  secretsService: SecretsService | null,
  /** Vetra makes this environment's attachment signing secret (the platform Switchboard's). */
  signsAttachments: boolean,
): Promise<string> {
  const clintServices = (state.services ?? []).filter(
    (s) => s.type === "CLINT" && s.enabled,
  );
  if (clintServices.length === 0) {
    return `clint:\n  enabled: false\n  agents: []`;
  }

  const lines: string[] = [
    `clint:`,
    `  enabled: true`,
    // Per-env cert issuer for the clint agent ingress (chart reads
    // .Values.clint.certClusterIssuer). Defaults to letsencrypt-prod; set to
    // zerossl-prod via TENANT_CLUSTER_ISSUER to use ZeroSSL's budget.
    `  certClusterIssuer: ${yamlQuote(tenantClusterIssuer())}`,
    `  agents:`,
  ];
  for (const svc of clintServices) {
    const cfg = svc.config;
    const pkg = cfg?.package;
    if (!pkg) {
      logger.warn(
        `CLINT service "${svc.prefix}" has no config.package — skipping in YAML emit`,
      );
      continue;
    }
    const size = readServiceSize(svc);
    const resources = CLINT_RESOURCE_MAP[size];
    const command = cfg?.serviceCommand ?? pkg.name;
    const envVars = cfg?.env ?? [];

    const registry = resolvePackageRegistry(
      state,
      pkg.registry || state.defaultPackageRegistry,
    );
    // Resolve dist-tags (latest/dev) to a concrete version so the image tag
    // matches a prebuilt clint-agent tag.
    const agentVersion = await resolveConcreteVersion(
      registry,
      pkg.name,
      pkg.version,
    );
    lines.push(`    - name: ${yamlQuote(svc.prefix)}`);
    lines.push(`      image:`);
    // Prebuilt per-agent image (built on publish by clint-image-builder),
    // tagged with the concrete package version — the package is baked in, so
    // the pod does pull + exec, no runtime install.
    lines.push(`        repository: ${yamlQuote(clintAgentImageRepository(pkg.name))}`);
    lines.push(`        tag: ${yamlQuote(agentVersion)}`);
    // Per-version tags are immutable, so IfNotPresent lets the kubelet reuse
    // cached layers. If the image isn't pushed yet the pod waits in
    // ImagePullBackOff until the builder finishes — intended "wait" behavior.
    lines.push(`        pullPolicy: IfNotPresent`);
    lines.push(`      package: ${yamlQuote(pkg.name)}`);
    lines.push(`      version: ${yamlQuote(agentVersion)}`);
    lines.push(`      registry: ${yamlQuote(registry)}`);
    lines.push(`      command: ${yamlQuote(command)}`);
    // Persistent volume for the agent workdir (.ph: reactor store, agent
    // memory, identity keys). The chart renders a per-agent PVC + workdir mount
    // when `storage` is set, so documents/projects survive every pod restart.
    lines.push(`      storage: ${yamlQuote(CLINT_AGENT_STORAGE)}`);
    lines.push(`      resources:`);
    lines.push(
      `        requests: { cpu: ${yamlQuote(resources.requests.cpu)}, memory: ${yamlQuote(resources.requests.memory)} }`,
    );
    lines.push(
      `        limits: { cpu: ${yamlQuote(resources.limits.cpu)}, memory: ${yamlQuote(resources.limits.memory)} }`,
    );
    // Always emit NODE_OPTIONS so V8's heap cap matches the cgroup limit.
    // The clint-runtime image is Node-based and runs `pnpm install` at boot;
    // without this, V8 caps the heap at its default (~75% of detected memory)
    // which on small sizes is well under what large agent installs need.
    lines.push(`      env:`);
    lines.push(
      `        - { name: "NODE_OPTIONS", value: "--max-old-space-size=${resources.nodeMaxOldSpaceMb}" }`,
    );
    // The vetra-cli agent embeds its own switchboard (reactor-api), which reads
    // these from process.env at boot. Emit auth env ONLY for this agent so its
    // drive is locked to the env owner; other agents and the standalone
    // switchboard are untouched. Inline (not via cfg.env) so they stay in the
    // deterministic YAML and never route through the secrets controller.
    if (isStudioAgentPackage(pkg.name)) {
      for (const e of switchboardAuthEnv(state.owner)) {
        lines.push(
          `        - { name: ${yamlQuote(e.name)}, value: ${yamlQuote(e.value)} }`,
        );
      }
    }
    // Route each declared env entry. Anything classified as a secret goes
    // through the encrypted tenant_secrets table (via the secrets service);
    // it is OMITTED from this inline block — the chart's `envFrom: secretRef:
    // <tenant>-secrets` picks it up after the secrets-controller materializes
    // the Secret. Plain env vars are written to tenant_env_vars (which becomes
    // the <tenant>-env ConfigMap) when the service is available; otherwise
    // they're emitted inline (legacy fallback for environments where
    // OPENBAO_ADDR isn't configured).
    //
    // Secret VALUES never re-enter inline values.yaml even if the document
    // state still carries one (legacy data with isSecret heuristic-matched
    // names). This is the load-bearing line for "secrets must not leak to
    // git": classifyEnv() + the conditional below.
    for (const e of envVars) {
      // Not the document's to set. Where Vetra's isn't made yet, an agent added
      // now runs without one until the Switchboard changes next: an agent
      // needn't restart the Switchboard, but the secret would.
      if (signsAttachments && e.name === ATTACHMENT_SIGNING_KEY) {
        logger.warn(`${e.name} is set by Vetra Cloud; the document's own value for tenant ${tenantId} isn't used`);
        continue;
      }
      const kind = classifyEnv(e);
      const value = e.value ?? "";
      if (kind === "secret") {
        if (secretsService && value !== "") {
          try {
            await secretsService.setSecret(tenantId, e.name, value);
          } catch (err) {
            logger.warn(
              `Failed to upsert secret ${e.name} for tenant ${tenantId}: ${String(err)} — skipping inline emit to avoid plaintext leak`,
            );
          }
        } else if (!secretsService) {
          logger.warn(
            `[secrets] No SecretsService available — secret entry ${e.name} for tenant ${tenantId} cannot be routed; SKIPPING (will not be available to the agent until OPENBAO_ADDR is configured)`,
          );
        }
        // Either way: do NOT emit inline. Defense in depth against the
        // plaintext leak the user explicitly flagged.
        continue;
      }
      // Plain env var. Prefer the secrets-controller path (tenant_env_vars)
      // when available so the values.yaml stays lean; otherwise emit inline.
      if (secretsService) {
        try {
          await secretsService.setEnvVar(tenantId, e.name, value);
          continue;
        } catch (err) {
          logger.warn(
            `Failed to upsert env var ${e.name} for tenant ${tenantId}: ${String(err)} — falling back to inline emit`,
          );
        }
      }
      lines.push(
        `        - { name: ${yamlQuote(e.name)}, value: ${yamlQuote(value)} }`,
      );
    }
    // Public HTTPS ingress — required so the observability subgraph's pull
    // worker can reach the agent's `/_proxy/routes` endpoint. cert-manager
    // provisions TLS via the Let's Encrypt cluster issuer.
    lines.push(`      ingress:`);
    lines.push(`        enabled: true`);
    // Flattened single-label host so it's covered by the *.vetra.io wildcard
    // cert. A sole CLINT studio claims the apex (<subdomain>.vetra.io).
    const clintHost = resolveGenericHost(
      subdomain,
      svc.prefix,
      isTypeAtApex(state, "CLINT"),
      baseDomain,
    );
    assertHostLabelLength(clintHost);
    lines.push(`        host: ${yamlQuote(clintHost)}`);
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Values YAML generation
// ---------------------------------------------------------------------------

// Default switchboard/connect image tag for new environments when a service
// pins no explicit version. Sourced from the DEFAULT_APP_IMAGE_TAG env (set on
// the management switchboard that runs this processor) so a nightly job can bump
// it to the latest concrete `vX.Y.Z-dev.N` without republishing the package —
// a changing concrete tag forces a re-pull even on long-lived nodes (kubelet
// image GC here is disk-pressure-only and never fires). Falls back to the
// floating `dev` tag when unset. Read per-call so it tracks the live env.
/**
 * docling: the tenant's own document-conversion service, rendered by
 * powerhouse-chart's `docling.*` component.
 *
 * Unlike CLINT this is a plain on/off service — no package, no prefix, no
 * ingress — so the block only ever carries the flag. The chart owns the image,
 * the model-cache volume, the resource sizing and the CONVERT_SERVICE_URL it
 * injects into the switchboard, which keeps all of that in one place rather
 * than duplicated per tenant here.
 *
 * Emitted unconditionally (true or false) so the key always exists: a tenant
 * that turns docling off gets `enabled: false` rather than a vanished block,
 * which keeps the fleet-wide diff of any future pin bump readable.
 */
function generateDoclingBlock(state: VetraCloudEnvironmentState): string {
  const enabled = (state.services ?? []).some(
    (s) => s.type === "DOCLING" && s.enabled,
  );
  return `docling:\n  enabled: ${enabled}`;
}

/**
 * Values block for the tenant's Paperless-ngx document archive (vetra.io
 * add-on "Document Archive"). Like docling it carries only the flag: the chart
 * owns image, volumes, generated secrets and the PAPERLESS_* env it injects
 * into switchboard. Emitted unconditionally so the key always exists.
 */
function generatePaperlessBlock(state: VetraCloudEnvironmentState): string {
  const enabled = (state.services ?? []).some(
    (s) => s.type === "PAPERLESS" && s.enabled,
  );
  return `paperless:\n  enabled: ${enabled}`;
}

/**
 * Values block for the tenant's Speckle 3D-model server (vetra.io add-on
 * "3D Models"). Carries only the flag: the chart owns images, datastores,
 * generated secrets, the dedicated host and the SPECKLE_* env it injects into
 * switchboard. Emitted unconditionally so the key always exists.
 *
 * When enabled and the environment has a claimed owner, also emits
 * `oidc.allowedSubjects: [<owner lowercased>]` so the chart can register (and
 * gate) Speckle's "Sign in with Renown" OIDC client for that address. No
 * owner yet (unclaimed env) → no oidc block, and the chart's Speckle server
 * falls back to local email/password auth until one is set.
 */
function generateSpeckleBlock(state: VetraCloudEnvironmentState): string {
  const enabled = isSpeckleEnabled(state);
  let block = `speckle:\n  enabled: ${enabled}`;
  if (enabled && state.owner) {
    block += `\n  oidc:\n    allowedSubjects:\n      - "${state.owner.toLowerCase()}"`;
  }
  return block;
}

function isSpeckleEnabled(state: VetraCloudEnvironmentState): boolean {
  return (state.services ?? []).some((s) => s.type === "SPECKLE" && s.enabled);
}

/**
 * Values block for the tenant's LiveKit voice server (vetra.io add-on
 * "LiveKit") and its recorder ("LiveKit Recording"). Carries only the flags and
 * the UDP port: the chart owns the image, the generated key, the two dedicated
 * hosts and the LIVEKIT_* env it injects into switchboard.
 * It installs no package: Power Chat, which uses it, is the user's to add.
 * Emitted unconditionally so the key always exists.
 */
async function generateLivekitBlock(
  db: Kysely<DB>,
  state: VetraCloudEnvironmentState,
  tenantId: string,
): Promise<string> {
  const on = (type: "LIVEKIT" | "LIVEKIT_RECORDING") =>
    (state.services ?? []).some((s) => s.type === type && s.enabled);
  const port = on("LIVEKIT") ? await livekitPort(db, tenantId) : null;
  // The chart renders the recorder only next to a voice server.
  return (
    `livekit:\n  enabled: ${on("LIVEKIT")}\n  recording:\n    enabled: ${on("LIVEKIT_RECORDING")}` +
    (port === null ? "" : `\n  udp:\n    port: ${port}`)
  );
}

/**
 * The Powerhouse package that brings the Speckle document model and editor
 * into switchboard and Connect. Auto-installed while the SPECKLE add-on is on;
 * override per processor with the SPECKLE_ADDON_PACKAGE env (`name@version`,
 * or a bare name for latest).
 */
export const SPECKLE_ADDON_PACKAGE_DEFAULT = "speckle-package@1.0.1";

function speckleAddonPackageSpec(): string {
  const fromEnv =
    typeof process !== "undefined" ? process.env.SPECKLE_ADDON_PACKAGE : undefined;
  return fromEnv || SPECKLE_ADDON_PACKAGE_DEFAULT;
}

/**
 * Split `name@version` at the last "@" that is not the leading scope marker,
 * so `@scope/pkg@1.2.3` → { name: "@scope/pkg", version: "1.2.3" } and a bare
 * name has no version.
 */
function parsePackageSpec(spec: string): { name: string; version: string | null } {
  const at = spec.lastIndexOf("@");
  if (at <= 0) return { name: spec, version: null };
  return { name: spec.slice(0, at), version: spec.slice(at + 1) || null };
}

/**
 * The package list every consumer renders from — switchboard's and Connect's
 * PH_REGISTRY_PACKAGES and Connect's runtime `packages` array — so they can
 * never diverge. It is `state.packages` plus any add-on-derived packages
 * (currently Speckle's), which are computed, never stored: switching the
 * add-on off drops them again. A package the user added under the same name
 * wins over the add-on default.
 */
export function effectivePackages(
  state: VetraCloudEnvironmentState,
): { name: string; version: string | null }[] {
  const packages = (state.packages ?? []).map((p) => ({
    name: p.name,
    version: p.version ?? null,
  }));
  if (isSpeckleEnabled(state)) {
    const speckle = parsePackageSpec(speckleAddonPackageSpec());
    if (!packages.some((p) => p.name === speckle.name)) packages.push(speckle);
  }
  return packages;
}

function defaultAppImageTag(): string {
  return process.env.DEFAULT_APP_IMAGE_TAG ?? "dev";
}

// Probes must stay OFF /graphql: with REQUIRE_AUTHENTICATED_CALLER=true the
// require-auth middleware 401s anonymous callers before any subgraph, so a
// `wget /graphql` probe fails on a perfectly healthy pod and the studio never
// rolls. reactor-api registers /health and /ready directly on the http adapter
// ahead of auth, so both answer regardless of the flag.
//
// /ready (reactor-api b8966f5a2) first shipped in v6.2.0-dev.4. Studios pinned
// to anything older 404 on it, and a 404 readiness probe leaves them
// permanently un-Ready — so those keep readiness on /health until upgraded.
const READY_ENDPOINT_MIN_VERSION = "6.2.0-dev.4";

type ParsedVersion = { core: [number, number, number]; pre: (string | number)[] };

function parseImageVersion(tag: string): ParsedVersion | null {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(tag.trim());
  if (!m) return null;
  const pre = m[4]
    ? m[4].split(".").map((p) => (/^\d+$/.test(p) ? Number(p) : p))
    : [];
  return { core: [Number(m[1]), Number(m[2]), Number(m[3])], pre };
}

/** Semver precedence, including prerelease rules (semver spec §11). */
function compareVersions(a: ParsedVersion, b: ParsedVersion): number {
  for (let i = 0; i < 3; i++) {
    if (a.core[i] !== b.core[i]) return a.core[i] < b.core[i] ? -1 : 1;
  }
  // A version with no prerelease outranks one that has it.
  if (a.pre.length === 0 && b.pre.length === 0) return 0;
  if (a.pre.length === 0) return 1;
  if (b.pre.length === 0) return -1;
  const shared = Math.min(a.pre.length, b.pre.length);
  for (let i = 0; i < shared; i++) {
    const x = a.pre[i];
    const y = b.pre[i];
    const xNum = typeof x === "number";
    const yNum = typeof y === "number";
    if (xNum && yNum) {
      if (x !== y) return x < y ? -1 : 1;
    } else if (xNum) {
      return -1; // numeric identifiers rank below alphanumeric ones
    } else if (yNum) {
      return 1;
    } else if (x !== y) {
      return x < y ? -1 : 1;
    }
  }
  // Every shared identifier is equal: the shorter prerelease ranks lower.
  if (a.pre.length === b.pre.length) return 0;
  return a.pre.length < b.pre.length ? -1 : 1;
}

/**
 * First Connect build whose entrypoint re-syncs the CSP `script-src` registry
 * origin to the effective registry at boot. Earlier builds bake
 * registry.dev.vetra.io into index.html, so they cannot load packages from the
 * platform registry (v6.2.2-dev.44 has no sync, v6.2.2-dev.49 does).
 */
const CONNECT_CSP_SYNC_MIN_VERSION = "v6.2.2-dev.49";

/**
 * Connect image tag to render. A pin below CONNECT_CSP_SYNC_MIN_VERSION renders
 * at the default tag instead, since that image would block every package from
 * the platform registry. PR previews keep their pin: they stay on the dev
 * registry, which those builds allow. Floating or unparseable tags are kept.
 */
export function connectImageTag(state: VetraCloudEnvironmentState): string {
  const pinned = (state.services ?? []).find((s) => s.type === "CONNECT")?.version;
  if (!pinned) return defaultAppImageTag();
  if (isPreviewEnv(state)) return pinned;
  const parsed = parseImageVersion(pinned);
  if (
    parsed &&
    compareVersions(parsed, parseImageVersion(CONNECT_CSP_SYNC_MIN_VERSION)!) < 0
  ) {
    return defaultAppImageTag();
  }
  return pinned;
}

/**
 * Whether a switchboard image tag serves /ready. Floating tags (`dev`,
 * `latest`) and anything unparseable are treated as current.
 */
export function switchboardHasReadyEndpoint(tag: string): boolean {
  const parsed = parseImageVersion(tag);
  if (!parsed) return true;
  return compareVersions(parsed, parseImageVersion(READY_ENDPOINT_MIN_VERSION)!) >= 0;
}

/**
 * FUSION service → the chart's generic `app:` component. The image is built by
 * the app repo with `__NEXT_PUBLIC_<NAME>__` placeholders; its entrypoint
 * (powerhouse-k8s-hosting docs/fusion) swaps them for the env vars rendered
 * here, so one image serves any environment. Plain service env is rendered
 * inline (overriding platform defaults); secret entries live only in the
 * tenant secrets store and reach the pod one key at a time (app.secretEnv).
 * Not renderable (disabled, no image, no version) → `app.enabled: false`.
 */
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Vite's extra allowed host (one), read by its dev and preview servers. */
const VITE_ALLOWED_HOST = "__VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS";

function hostOf(url: string | undefined): string | null {
  try {
    return url ? new URL(url).hostname : null;
  } catch {
    return null;
  }
}

/** Port a host image's Connect serves on (powerhouse.config.json studio.port). */
const HOST_DEFAULT_PORT = 6540;

/**
 * A FUSION image that is a whole Powerhouse host (`ph run <host> serve`: its
 * own switchboard plus a Connect that proxies it on one origin), not a
 * front-end. Declared by the owner's `PH_HOST` env entry, which the image's
 * entrypoint reads to pick the host. It gets the tenant database, a data
 * volume, `PUBLIC_URL` and the Connect port instead of the NEXT_PUBLIC_* set.
 */
export function isFusionHost(state: VetraCloudEnvironmentState): boolean {
  const service = (state.services ?? []).find(
    (s) => s.type === "FUSION" && s.enabled,
  );
  if (!service) return false;
  return (state.fusion?.env ?? []).some(
    (e) => e.name === "PH_HOST" && !e.isSecret && Boolean(e.value?.trim()),
  );
}

/** The state fields an env's generated `.vetra.io` hosts depend on. */
export type GenericHostState = Pick<
  VetraCloudEnvironmentState,
  | "genericSubdomain"
  | "genericBaseDomain"
  | "apexService"
  | "services"
  | "customDomain"
  | "fusion"
>;

/**
 * Every generated (`<subdomain>[-<prefix>].<baseDomain>`) ingress host
 * generateValuesYaml renders for this state, and only those: Switchboard and
 * Connect (left out when a FUSION host replaces them), the FUSION app (with an
 * image and version), and each CLINT agent with a package. A service pinned to
 * the apex of an enabled custom domain has no generated host. Not mirrored:
 * the FUSION image allowlist (process env + async App/licence resolver).
 * The dedicated hosts of Speckle and LiveKit belong to the chart and are not included.
 */
export function routedGenericHosts(hostState: GenericHostState): string[] {
  const state = hostState as VetraCloudEnvironmentState;
  const subdomain = state.genericSubdomain;
  if (!subdomain) return [];
  const base = state.genericBaseDomain ?? "vetra.io";
  const services = state.services ?? [];
  const customDomain = state.customDomain?.enabled
    ? (state.customDomain.domain ?? null)
    : null;
  const apexService = readApexService(state);
  const onCustomApex = (type: "SWITCHBOARD" | "CONNECT" | "FUSION") =>
    !!customDomain && apexService === type;
  const hosts: string[] = [];

  if (!isFusionHost(state)) {
    for (const [type, fallback] of [
      ["SWITCHBOARD", "switchboard"],
      ["CONNECT", "connect"],
    ] as const) {
      if (!services.some((s) => s.type === type && s.enabled)) continue;
      if (onCustomApex(type)) continue;
      const service = services.find((s) => s.type === type);
      hosts.push(
        resolveGenericHost(
          subdomain,
          service?.prefix ?? fallback,
          isTypeAtApex(state, type),
          base,
        ),
      );
    }
  }

  const fusion = services.find((s) => s.type === "FUSION" && s.enabled);
  if (fusion && state.fusion?.image && fusion.version && !onCustomApex("FUSION")) {
    hosts.push(
      resolveGenericHost(
        subdomain,
        fusion.prefix || "fusion",
        isTypeAtApex(state, "FUSION"),
        base,
      ),
    );
  }

  for (const svc of services) {
    if (svc.type !== "CLINT" || !svc.enabled || !svc.config?.package) continue;
    hosts.push(
      resolveGenericHost(subdomain, svc.prefix, isTypeAtApex(state, "CLINT"), base),
    );
  }
  return hosts;
}

/** `PH_HOST_PORT` from the owner's env, else the Connect default. */
function hostPort(state: VetraCloudEnvironmentState): number {
  const raw = (state.fusion?.env ?? []).find(
    (e) => e.name === "PH_HOST_PORT" && !e.isSecret,
  )?.value;
  const port = Number(raw);
  return Number.isInteger(port) && port > 0 && port < 65536
    ? port
    : HOST_DEFAULT_PORT;
}

const NEXT_STATIC_CACHE = `  # Chunks keep their names but change content when NEXT_PUBLIC_* change
  # (placeholder swap at start) — override Next's 1-year immutable caching.
  staticCacheMaxAge: 3600`;

/**
 * The tenant database and a kept data volume (PH_USER_DATA_DIR: the server's
 * identity key pair, attachments). Previews keep none: a kept PVC would
 * outlive the preview's cascade delete, as for the switchboard.
 */
function hostBlock(preview: boolean): string {
  return `  database:
    enabled: true
  persistence:
    enabled: ${!preview}
    storageClass: longhorn
    size: 10Gi
    mountPath: /data`;
}

/** The plain FUSION env entry Vetra Apps lists file mounts in: JSON [{key, mountPath}]. */
export const VETRA_FILES_ENV = "VETRA_FILES";
const FILE_KEY = /^FILE_[0-9A-F]{16}$/;
const FILE_FORBIDDEN_ROOTS = ["/data", "/app", "/proc", "/sys", "/etc", "/var", "/dev", "/run", "/tmp", "/usr", "/bin", "/lib", "/root", "/home", "/opt"];

/** Whether the chart renders `app.secretFiles` (powerhouse-chart E1 deployed). */
const secretFilesSupported = () =>
  ["on", "true", "1", "yes"].includes((process.env.FUSION_SECRET_FILES ?? "").trim().toLowerCase());

function mountPathOk(p: unknown): p is string {
  if (typeof p !== "string" || p.length > 512 || p === "/" || !p.startsWith("/")) return false;
  if (!/^[A-Za-z0-9._/-]+$/.test(p) || p.endsWith("/")) return false;
  if (p.split("/").slice(1).some((seg) => seg === "" || seg === "." || seg === "..")) return false;
  return !FILE_FORBIDDEN_ROOTS.some((r) => p === r || p.startsWith(`${r}/`));
}

/** VETRA_FILES → mounts; a malformed list or entry is logged and dropped (never rendered half-checked). */
export function parseSecretFiles(
  raw: string,
  tenantId: string,
): Array<{ key: string; mountPath: string }> {
  let list: unknown;
  try {
    list = JSON.parse(raw);
  } catch {
    logger.warn(`tenant ${tenantId}: ${VETRA_FILES_ENV} is not JSON; no files mounted`);
    return [];
  }
  if (!Array.isArray(list)) {
    logger.warn(`tenant ${tenantId}: ${VETRA_FILES_ENV} is not a list; no files mounted`);
    return [];
  }
  const out: Array<{ key: string; mountPath: string }> = [];
  const seen = new Set<string>();
  for (const e of list as Array<{ key?: unknown; mountPath?: unknown }>) {
    const key = e?.key;
    const mountPath = e?.mountPath;
    if (typeof key !== "string" || !FILE_KEY.test(key) || !mountPathOk(mountPath) || seen.has(mountPath)) {
      logger.warn(`tenant ${tenantId}: a ${VETRA_FILES_ENV} entry is malformed; it is not mounted`);
      continue;
    }
    seen.add(mountPath);
    out.push({ key, mountPath });
  }
  return out;
}

export function generateFusionBlock(
  state: VetraCloudEnvironmentState,
  opts: {
    tenantId: string;
    subdomain: string;
    baseDomain: string;
    customDomain: string | null;
    apexService: VetraCloudEnvironmentService["type"] | null;
    switchboardHost: string | null;
    connectHost: string | null;
    /** Harbor project of the env's App, confirmed by vetra-apps (never the doc's own claim). */
    appImageProject?: string | null;
    /** A warm (unclaimed) environment: the chart renders its ingress closed (`ingress.closed: true`) until claimed. */
    warm?: boolean;
    /**
     * A held environment: no pod (`replicaCount: 0`) and no ingress, while
     * `enabled` stays true so the chart keeps the tenant database (Cluster,
     * Pooler, ScheduledBackup need app.enabled + app.database.enabled) and
     * the /data PVC (needs app.enabled).
     */
    held?: boolean;
  },
): string {
  const service = (state.services ?? []).find(
    (s) => s.type === "FUSION" && s.enabled,
  );
  const image = state.fusion?.image ?? null;
  const tag = service?.version ?? null;
  if (!service || !image || !tag) {
    return `app:\n  enabled: false`;
  }
  // Pulls use the namespace's broad Harbor credentials, so only Harbor
  // projects the platform assigned to Fusion apps may be referenced.
  const allowedProjects = (process.env.FUSION_IMAGE_PROJECTS ?? "")
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);
  const project = image.split("/")[1] ?? "";
  // An App-linked env may also pull from its own App's Harbor project, as
  // resolved from the vetra-apps tables by the caller (state.app.imageProject
  // is NOT trusted: an unsigned SET_APP_LINK could forge it).
  const appProject = opts.appImageProject ?? null;
  // A held app runs no pod and so pulls no image: it skips the check, so an
  // allowlist or vetra-apps hiccup can never render it disabled (which drops
  // the CNPG cluster, and CNPG deletes the database with it). The check
  // applies again on the render that releases the hold.
  if (
    !opts.held &&
    !allowedProjects.includes(project) &&
    project !== appProject
  ) {
    logger.warn(
      `FUSION image ${image} for tenant ${opts.tenantId}: Harbor project '${project}' is not in FUSION_IMAGE_PROJECTS — not rendering`,
    );
    return `app:\n  enabled: false`;
  }
  const apexDomain =
    opts.customDomain && opts.apexService === "FUSION" ? opts.customDomain : null;
  const host =
    apexDomain ??
    resolveGenericHost(
      opts.subdomain,
      service.prefix || "fusion",
      isTypeAtApex(state, "FUSION"),
      opts.baseDomain,
    );
  if (!apexDomain) assertHostLabelLength(host);
  const tlsSecret = apexDomain
    ? `fusion-${apexDomain.replace(/\./g, "-")}-tls`
    : `fusion-${opts.subdomain}-tls`;

  const hostMode = isFusionHost(state);
  const port = hostMode ? hostPort(state) : 3000;
  // A host runs its migrations before Connect answers: its probes allow minutes.
  const resources = APP_RESOURCE_MAP[effectiveAppSize(state, service)];
  const env = new Map<string, string>();
  if (hostMode) {
    // The host builds absolute links (OAuth callbacks) from PUBLIC_URL, and
    // runs both servers in one process: the heap follows the size.
    env.set("NODE_ENV", "production");
    env.set("PUBLIC_URL", `https://${host}`);
    env.set("NODE_OPTIONS", `--max-old-space-size=${resources.nodeMaxOldSpaceMb}`);
  } else {
    env.set("PORT", "3000");
    env.set("HOSTNAME", "0.0.0.0");
    env.set("NODE_ENV", "production");
    if (opts.switchboardHost)
      env.set("NEXT_PUBLIC_SWITCHBOARD_URL", `https://${opts.switchboardHost}/graphql`);
    if (opts.connectHost)
      env.set("NEXT_PUBLIC_CONNECT_URL", `https://${opts.connectHost}`);
    env.set("NEXT_PUBLIC_RENOWN_URL", "https://www.renown.id");
    env.set("NEXT_PUBLIC_BASE_URL", `https://${host}`);
  }
  const secretNames: string[] = [];
  let fileList: string | null = null;
  for (const e of state.fusion?.env ?? []) {
    if (!ENV_NAME.test(e.name)) continue; // names become YAML keys
    // The list of files to mount (Vetra Apps): never an env var.
    if (e.name === VETRA_FILES_ENV && classifyEnv(e) !== "secret") {
      fileList = e.value ?? null;
      continue;
    }
    if (classifyEnv(e) === "secret") {
      secretNames.push(e.name); // never inline — referenced by key below
      continue;
    }
    env.set(e.name, e.value ?? "");
  }
  // A host's Connect is served by Vite's preview server, which refuses a Host
  // header it does not know: allow the public one (PUBLIC_URL, as finally set).
  if (hostMode && !env.has(VITE_ALLOWED_HOST)) {
    const publicHost = hostOf(env.get("PUBLIC_URL"));
    if (publicHost) env.set(VITE_ALLOWED_HOST, publicHost);
  }

  // Only an explicitly marked warm row is closed (holder_address IS NULL and
  // warm = true via the pool lookup). Never on empty ADMINS: a Team instance
  // legitimately renders with ADMINS "" and its members reach it via this ingress.
  const closed = !opts.held && opts.warm === true;

  const envLines = [...env.entries()]
    .map(([k, v]) => `    ${yamlQuote(k)}: ${yamlQuote(v)}`)
    .join("\n");
  // Only the declared secrets, by key — the tenant Secret also holds other
  // services' secrets (e.g. CLINT API keys) that a front-end must not see.
  const secretEnvBlock =
    secretNames.length > 0
      ? `  secretEnv:\n${secretNames
          .map(
            (n) =>
              `    - name: ${yamlQuote(n)}\n      secretName: ${opts.tenantId}-secrets\n      key: ${yamlQuote(n)}`,
          )
          .join("\n")}`
      : `  secretEnv: []`;
  // File mounts from the tenant secret (powerhouse-chart secretFiles, E1).
  // Rendered only once the chart supports them (FUSION_SECRET_FILES=on), and
  // only when the env lists files: everything else renders as before.
  const mounts = fileList === null ? [] : parseSecretFiles(fileList, opts.tenantId);
  const secretFilesBlock =
    mounts.length > 0 && secretFilesSupported()
      ? `\n  secretFiles:\n${mounts
          .map(
            (f) =>
              `    - name: ${yamlQuote(f.key)}\n      secretName: ${opts.tenantId}-secrets\n      key: ${yamlQuote(f.key)}\n      mountPath: ${yamlQuote(f.mountPath)}`,
          )
          .join("\n")}`
      : "";
  if (mounts.length > 0 && !secretFilesSupported())
    logger.warn(
      `tenant ${opts.tenantId}: ${mounts.length} file mount(s) not rendered: the chart's secretFiles is not enabled (FUSION_SECRET_FILES)`,
    );
  return `app:
  enabled: true
  name: fusion
  replicaCount: ${opts.held ? 0 : 1}
  image:
    repository: ${yamlQuote(image)}
    tag: ${yamlQuote(tag)}
    pullPolicy: IfNotPresent
  service:
    type: ClusterIP
    port: 80
    targetPort: ${port}
  ingress:
    enabled: ${!opts.held}
    className: traefik${closed ? "\n    closed: true" : ""}
    host: ${yamlQuote(host)}
    additionalHosts: []
    tls:
      enabled: true
      secretName: ${tlsSecret}
    annotations:
      cert-manager.io/cluster-issuer: ${tenantClusterIssuer()}
  env:
${envLines}
  envConfigMap: {}
  envSecret: {}
${secretEnvBlock}${secretFilesBlock}
  podLabels:
    powerhouse.io/service: fusion
${hostMode ? hostBlock(isPreviewEnv(state)) : NEXT_STATIC_CACHE}
  resources:
    requests:
      cpu: ${yamlQuote(resources.requests.cpu)}
      memory: ${yamlQuote(resources.requests.memory)}
    limits:
      cpu: ${yamlQuote(resources.limits.cpu)}
      memory: ${yamlQuote(resources.limits.memory)}
  livenessProbe:
    enabled: true
    httpGet:
      path: /
      port: ${port}
    initialDelaySeconds: ${hostMode ? 60 : 30}
    periodSeconds: 15
    timeoutSeconds: 5
    failureThreshold: ${hostMode ? 20 : 6}
  readinessProbe:
    enabled: true
    httpGet:
      path: /
      port: ${port}
    initialDelaySeconds: 10
    periodSeconds: 5
    timeoutSeconds: 5
  securityContext:
    runAsNonRoot: true
    runAsUser: 1000
    fsGroup: 1000
  autoscaling:
    enabled: false`;
}

const STANDARD_DB_RESOURCES = `      requests:
        memory: 512Mi
        cpu: "100m"
      limits:
        memory: 8Gi
        cpu: "8"`;
const PREVIEW_DB_RESOURCES = `      requests:
        memory: 256Mi
        cpu: "50m"
      limits:
        memory: 512Mi`;

/**
 * Rendered with global.disabled=true: workload, ingress and database go.
 * STOPPED is the housekeeping sleep, which can be woken.
 */
const DISABLED_STATUSES = new Set<string>(["TERMINATING", "DESTROYED", "ARCHIVED", "STOPPED"]);

function needsDatabase(state: VetraCloudEnvironmentState): boolean {
  return (
    isFusionHost(state) || state.services.some((s) => s.type === "SWITCHBOARD" && s.enabled)
  );
}

export async function generateValuesYaml(
  db: Kysely<DB>,
  state: VetraCloudEnvironmentState,
  documentId: string,
  secretsService: SecretsService | null = null,
  resolveAppImageProject: AppImageProjectResolver | null = null,
  isWarm: WarmPoolLookup | null = null,
  isHeld: HoldLookup | null = null,
  /** Where the database is backed up (backup-folders.ts); null: the usual folder. */
  backupFolderName: string | null = null,
): Promise<string> {
  // Asked again here: whatever renders an environment comes through this.
  const problems = environmentProblems(state);
  if (problems.length > 0) {
    throw new Error(`${documentId} has values it can't have: ${problems.slice(0, 10).join(", ")}`);
  }
  const subdomain = state.genericSubdomain!;
  const tenantId = getTenantId(subdomain, documentId);
  const name = toKebabCase(state.label ?? "unnamed");
  // A FUSION host image is the env's switchboard and Connect, on the tenant
  // database: the platform ones would migrate the same database beside it.
  const fusionHost = isFusionHost(state);
  const switchboardEnabled =
    !fusionHost &&
    state.services.some((s) => s.type === "SWITCHBOARD" && s.enabled);
  const connectEnabled =
    !fusionHost &&
    state.services.some((s) => s.type === "CONNECT" && s.enabled);
  const clintEnabled = state.services.some(
    (s) => s.type === "CLINT" && s.enabled,
  );
  // Created once so the key exists before switchboard stores a workflow
  // secret; the chart's envFrom secretRef delivers it.
  if (switchboardEnabled && secretsService) {
    try {
      await secretsService.ensureSecret(tenantId, WORKFLOWS_MASTER_KEY, () =>
        randomBytes(32).toString("hex"),
      );
    } catch (err) {
      logger.warn(
        `Failed to ensure ${WORKFLOWS_MASTER_KEY} for tenant ${tenantId}: ${String(err)}`,
      );
    }
  }
  // Activate the tenantSecretsController flag whenever switchboard or
  // clint are enabled. Switchboard hosts the GraphQL writes (and needs
  // the per-tenant Vault encrypt policy + KubernetesAuthEngineRole the
  // chart creates under this flag); clint agents consume the
  // <tenant>-env / <tenant>-secrets via envFrom (rendered
  // unconditionally with `optional: true`, but the flag also drives
  // the Reloader-friendly flow). Connect-only envs without either get
  // skipped — no reconcile target to wire up.
  const fusionHasSecrets =
    state.services.some((s) => s.type === "FUSION" && s.enabled) &&
    (state.fusion?.env ?? []).some((e) => classifyEnv(e) === "secret");
  const tenantSecretsControllerEnabled =
    switchboardEnabled || clintEnabled || fusionHasSecrets;
  const switchboardService = state.services.find(
    (s) => s.type === "SWITCHBOARD",
  );
  const connectService = state.services.find(
    (s) => s.type === "CONNECT",
  );
  const switchboardTag = switchboardService?.version ?? defaultAppImageTag();
  // /health is safe on every image; /ready only from v6.2.0-dev.4 (see above).
  const switchboardReadinessPath = switchboardHasReadyEndpoint(switchboardTag)
    ? "/ready"
    : "/health";
  const connectTag = connectImageTag(state);
  const switchboardResources =
    APP_RESOURCE_MAP[effectiveAppSize(state, switchboardService)];
  // Connect uses its own flat spec, not APP_RESOURCE_MAP — see CONNECT_RESOURCES.
  const connectResources = CONNECT_RESOURCES;
  const disabled = DISABLED_STATUSES.has(state.status);
  // Postgres is only needed when Switchboard is enabled — Connect-only envs
  // (e.g. admin-style apex deployments) can skip the ~60-90s CNPG bootstrap
  // and the associated 50Gi Hetzner volume. Toggling Switchboard on later
  // flips this back to true and CNPG comes up then.
  const databaseEnabled = needsDatabase(state);
  // PR previews: small throwaway DB (empty data, no backups), see isPreviewEnv.
  const preview = isPreviewEnv(state);
  // Previews need no durable attachments: the chart's attachments PVC is
  // Prune=false + resource-policy keep (right for tenants), so on a preview it
  // would outlive the cascade delete. emptyDir also skips the PVC template.
  const switchboardPersistenceBlock = preview
    ? `\n  persistence:\n    kind: emptyDir`
    : "";

  const packages = effectivePackages(state);
  const phPackages = packages
    .map((p) => `${p.name}@${p.version ?? "latest"}`)
    .join(",");

  const customDomain = state.customDomain?.enabled ? state.customDomain.domain ?? null : null;
  const apexService = readApexService(state);
  // When a service claims the apex, its primary ingress uses the custom
  // domain directly (no prefix) and the additionalIngresses block is
  // skipped for that service — the apex is the only custom host.
  const switchboardApexDomain =
    customDomain && apexService === "SWITCHBOARD" && switchboardEnabled
      ? customDomain
      : null;
  const connectApexDomain =
    customDomain && apexService === "CONNECT" && connectEnabled
      ? customDomain
      : null;
  // One warm-pool lookup per render, shared with the image resolver.
  const warm = isWarm ? await lookupWarm(isWarm, documentId) : undefined;
  // A switch-over dry-run clone, or a new instance not yet verified (marked by
  // the lookup): no public ingress.
  const unclaimedPlan = warm?.rehearsal === true || warm?.unverified === true;
  const switchboardCustomIngress =
    !unclaimedPlan && customDomain && switchboardEnabled && !switchboardApexDomain
      ? generateCustomDomainIngress("switchboard", customDomain)
      : "";
  const connectCustomIngress =
    !unclaimedPlan && customDomain && connectEnabled && !connectApexDomain
      ? generateCustomDomainIngress("connect", customDomain)
      : "";
  // Generic (non-customDomain-apex) services get an explicit flattened host so
  // they're covered by the *.vetra.io wildcard cert. The chart's
  // powerhouse.serviceHost helper prefers an explicit ingress.host, so emitting
  // it here overrides the legacy `<svc>.<subdomain>.vetra.io` default.
  const switchboardGenericHost = resolveGenericHost(
    subdomain,
    switchboardService?.prefix ?? "switchboard",
    isTypeAtApex(state, "SWITCHBOARD"),
    state.genericBaseDomain ?? "vetra.io",
  );
  const connectGenericHost = resolveGenericHost(
    subdomain,
    connectService?.prefix ?? "connect",
    isTypeAtApex(state, "CONNECT"),
    state.genericBaseDomain ?? "vetra.io",
  );
  if (switchboardEnabled && !switchboardApexDomain)
    assertHostLabelLength(switchboardGenericHost);
  if (connectEnabled && !connectApexDomain)
    assertHostLabelLength(connectGenericHost);
  const switchboardHostLine = switchboardApexDomain
    ? `\n    host: ${yamlQuote(switchboardApexDomain)}`
    : `\n    host: ${yamlQuote(switchboardGenericHost)}`;
  const connectHostLine = connectApexDomain
    ? `\n    host: ${yamlQuote(connectApexDomain)}`
    : `\n    host: ${yamlQuote(connectGenericHost)}`;
  const switchboardTlsSecret = tlsSecretName(
    "switchboard",
    subdomain,
    switchboardApexDomain,
  );
  const connectTlsSecret = tlsSecretName(
    "connect",
    subdomain,
    connectApexDomain,
  );

  // A held environment keeps every data-bearing object (CNPG Cluster, its
  // PVC, Pooler, ScheduledBackup, the /data and attachments PVCs) and runs no
  // app pod and no ingress. Unlike STOPPED (global.disabled), which removes
  // the Cluster and with it the database.
  const held = isHeld ? await lookupHeld(isHeld, documentId) : false;
  const fusionBlock = generateFusionBlock(state, {
    tenantId,
    subdomain,
    baseDomain: state.genericBaseDomain ?? "vetra.io",
    customDomain,
    apexService,
    switchboardHost: switchboardEnabled
      ? (switchboardApexDomain ?? switchboardGenericHost)
      : null,
    connectHost: connectEnabled ? (connectApexDomain ?? connectGenericHost) : null,
    // Asked for every env: an App-linked one may run its App's project, and so
    // may one Vetra provisioned for a licence (no App link; the resolver reads
    // license_environments).
    appImageProject: resolveAppImageProject
      ? await (warm === undefined
          ? resolveAppImageProject(state, documentId)
          : resolveAppImageProject(state, documentId, warm))
      : null,
    warm: warm != null,
    held,
  });

  const tenantName = yamlQuote(state.label ?? name);
  const dbName = tenantId.replace(/-/g, "_");

  // CLINT services: emit the dedicated `clint:` block. Frank's chart
  // consumes it to render the agent Deployments/Services/Ingresses.
  // Endpoint discovery is now pull-based (see clint-pull-worker); the
  // chart no longer receives announce env vars.
  const doclingBlock = generateDoclingBlock(state);
  const paperlessBlock = generatePaperlessBlock(state);
  const speckleBlock = generateSpeckleBlock(state);
  const livekitBlock = await generateLivekitBlock(db, state, tenantId);
  const clintBlock = await generateClintBlock(
    state,
    documentId,
    subdomain,
    state.genericBaseDomain ?? "vetra.io",
    tenantId,
    secretsService,
    switchboardEnabled,
  );

  // Connect runtime config + installed packages — composed into the single
  // PH_CONNECT_CONFIG_JSON env var; the connect entrypoint deep-merges it
  // (operator-wins) into /dist/powerhouse.config.json.
  //
  // - `state.runtimeConfig` (JSON string — String scalar so it composes in
  //   the federated supergraph) carries the operator-edited connect.* block
  //   and optional packageRegistryUrl.
  // - `state.packages` (the first-class ADD_PACKAGE list) is the source of
  //   truth for the top-level `packages` array — the SPA loads these from
  //   the registry at boot. It wins over any `packages` key a stored
  //   runtimeConfig might carry. When packages are emitted and the operator
  //   didn't set a packageRegistryUrl, the env's default registry is
  //   included so the SPA fetches them from the right place.
  //
  // Legacy PH_REGISTRY_PACKAGES / PH_REGISTRY_URL stay emitted alongside:
  // Switchboard still consumes them, as do Connect images < 6.1.0-dev.16.
  // Connect images 6.1.0-dev.16 .. 6.2.0-dev.9 read neither channel for
  // packages (their set-if-absent entrypoint keeps the baked `packages: []`);
  // the array lands on images >= 6.2.0-dev.10 (operator-wins entrypoint).
  //
  // Nothing to emit (no overrides, no packages) or corrupt stored JSON →
  // omit (fall back to bundled defaults).
  const runtimeConfig = state.runtimeConfig;
  let connectConfigPayload: Record<string, unknown> = {};
  if (typeof runtimeConfig === "string" && runtimeConfig.trim() !== "") {
    try {
      const parsed: unknown = JSON.parse(runtimeConfig);
      if (
        parsed != null &&
        typeof parsed === "object" &&
        !Array.isArray(parsed)
      ) {
        connectConfigPayload = { ...(parsed as Record<string, unknown>) };
      }
    } catch {
      // Corrupt stored JSON — skip the overrides rather than emit invalid config.
    }
  }
  delete connectConfigPayload.packages; // effectivePackages(state) is the source of truth
  const connectPackages = packages.map((p) => ({
    packageName: p.name,
    ...(p.version ? { version: p.version } : {}),
  }));
  if (connectPackages.length > 0) {
    connectConfigPayload.packages = connectPackages;
    connectConfigPayload.packageRegistryUrl = resolvePackageRegistry(
      state,
      typeof connectConfigPayload.packageRegistryUrl === "string"
        ? connectConfigPayload.packageRegistryUrl
        : state.defaultPackageRegistry,
    );
  }
  const connectConfigEnvLine =
    Object.keys(connectConfigPayload).length > 0
      ? `\n    PH_CONNECT_CONFIG_JSON: ${yamlQuote(JSON.stringify(connectConfigPayload))}`
      : "";

  // Optional preamble — only emitted when there's an active service
  // that needs the controller's wiring. Tenants without switchboard
  // and without clint stay quiet (their values.yaml omits the block,
  // chart default keeps the feature off).
  const tenantSecretsControllerBlock = tenantSecretsControllerEnabled
    ? `# Route tenant env vars & secrets through the standalone vetra-secrets-controller
# (Postgres-backed; transit-encrypted secrets; auto rolling restart via Reloader).
tenantSecretsController:
  enabled: true

`
    : "";

  return `${MANAGED_MARKER}
${tenantSecretsControllerBlock}global:
  disabled: ${disabled}
  subdomain: ${yamlQuote(subdomain)}
  wildcardTls: ${!customDomain}
  imagePullSecrets:
    enabled: true
    name: harbor-credentials
    useExisting: true
database:
  cnpg:
    enabled: ${databaseEnabled}
    name: ${tenantId}-pg
    instances: 1
    storageClass: longhorn-studio
    storageSize: ${preview ? "5Gi" : "50Gi"}
    postgresql:
      maxConnections: ${preview ? '"100"' : '"600"'}
      sharedBuffers: ${preview ? "128MB" : "512MB"}
      effectiveCacheSize: 2GB
      workMem: 32MB
    pooler:
      enabled: true
      instances: 1
      poolMode: transaction
      defaultPoolSize: 50
      maxClientConnections: 400
    backup:
      enabled: ${!preview && warm?.rehearsal !== true}
      destinationPath: s3://powerhouse-cnpg-backups/${tenantId}/${
        backupFolderName ? `\n      serverName: ${backupFolderName}` : ""
      }
      endpointURL: https://hel1.your-objectstorage.com
      credentialsSecret: s3-credentials
      retentionPolicy: 180d
      useExistingSecret: true
      scheduledBackup:
        enabled: ${!preview && warm?.rehearsal !== true}
        schedule: 0 2 * * *
        immediate: ${!preview && warm?.rehearsal !== true}
    resources:
      # Studio DBs are tiny reactor doc stores: measured p90 ~106m CPU / ~842Mi
      # mem. The old flat 2-core / 2Gi *request* over-reserved ~20-40x and was
      # the single biggest CPU reservation in the cluster (~60 cores across ~30
      # studio DBs vs ~1.5 cores actually used). Cut requests to a real-usage
      # floor; limits stay 8 cores / 8Gi so the DB still bursts freely under
      # event load — this reclaims the idle scheduling floor only, no OOM or
      # throttle risk. (Right-sized 2026-08-05; trimmed again 2026-08-11 to
      # 512Mi/100m after live steady-state measured median ~161Mi/40m, p90
      # ~178Mi over 34 DBs — 1Gi/250m was still ~5-6x over-reserved.)
${preview ? PREVIEW_DB_RESOURCES : STANDARD_DB_RESOURCES}
    bootstrap:
      database: ${dbName}_db
      owner: ${dbName}_user
switchboard:
  enabled: ${switchboardEnabled}
  gitops:
    enabled: false
  name: switchboard
  replicaCount: ${held ? 0 : 1}${switchboardPersistenceBlock}
  image:
    repository: cr.vetra.io/powerhouse-inc-powerhouse/switchboard
    tag: ${switchboardTag}
    pullPolicy: IfNotPresent
  service:
    type: ClusterIP
    port: 80
    targetPort: 3000
  ingress:
    enabled: ${!held && !unclaimedPlan}
    className: traefik${switchboardHostLine}
    tls:
      enabled: true
      secretName: ${switchboardTlsSecret}
    annotations:
      cert-manager.io/cluster-issuer: ${tenantClusterIssuer()}${held ? "" : switchboardCustomIngress}
  env:
    PORT: "3000"
    NODE_ENV: production
    NODE_OPTIONS: ${yamlQuote(`--max-old-space-size=${switchboardResources.nodeMaxOldSpaceMb}`)}
    PH_REGISTRY_URL: ${yamlQuote(resolvePackageRegistry(state, state.defaultPackageRegistry))}
    PH_REGISTRY_PACKAGES: ${yamlQuote(phPackages)}
    REACTOR_LEGACY_PROCESSOR_IDS: ${yamlQuote(tenantLegacyProcessorIds())}
    OPENBAO_ADDR: https://openbao.vetra.io
  envConfigMap:
    TENANT_ID: ${tenantId}
    TENANT_NAME: ${tenantName}
  envFrom:
    - configMapRef:
        name: ${tenantId}-env
        optional: true
    - secretRef:
        name: ${tenantId}-secrets
        optional: true
  # /health and /ready are registered ahead of auth, so these keep working with
  # REQUIRE_AUTHENTICATED_CALLER=true. "exec: null" clears the chart's default
  # exec probe: Helm merges maps, and a probe with two handler types is rejected.
  livenessProbe:
    enabled: true
    exec: null
    httpGet:
      path: /health
      port: http
    initialDelaySeconds: 120
    periodSeconds: 10
    timeoutSeconds: 5
    failureThreshold: 6
  readinessProbe:
    enabled: true
    exec: null
    httpGet:
      path: ${switchboardReadinessPath}
      port: http
    initialDelaySeconds: 15
    periodSeconds: 5
    timeoutSeconds: 5
    failureThreshold: 12
  securityContext:
    runAsNonRoot: false
    runAsUser: 0
    fsGroup: 0
  resources:
    requests:
      cpu: ${yamlQuote(switchboardResources.requests.cpu)}
      memory: ${yamlQuote(switchboardResources.requests.memory)}
    limits:
      cpu: ${yamlQuote(switchboardResources.limits.cpu)}
      memory: ${yamlQuote(switchboardResources.limits.memory)}
  autoscaling:
    enabled: false
connect:
  enabled: ${connectEnabled && !held}
  name: connect
  replicaCount: 1
  image:
    repository: cr.vetra.io/powerhouse-inc-powerhouse/connect
    tag: ${connectTag}
    pullPolicy: IfNotPresent
  service:
    type: ClusterIP
    port: 80
    targetPort: 3001
  ingress:
    enabled: ${!unclaimedPlan}
    className: traefik${connectHostLine}
    tls:
      enabled: true
      secretName: ${connectTlsSecret}
    annotations:
      cert-manager.io/cluster-issuer: ${tenantClusterIssuer()}${connectCustomIngress}
  env:
    PORT: "3001"
    NODE_ENV: production
    NODE_OPTIONS: ${yamlQuote(`--max-old-space-size=${connectResources.nodeMaxOldSpaceMb}`)}
    PH_REGISTRY_URL: ${yamlQuote(resolvePackageRegistry(state, state.defaultPackageRegistry))}
    PH_REGISTRY_PACKAGES: ${yamlQuote(phPackages)}${connectConfigEnvLine}
  envConfigMap:
    TENANT_ID: ${tenantId}
    TENANT_NAME: ${tenantName}
  envFrom:
    - configMapRef:
        name: ${tenantId}-env
        optional: true
    - secretRef:
        name: ${tenantId}-secrets
        optional: true
  livenessProbe:
    enabled: true
    httpGet:
      path: /health
      port: 3001
    initialDelaySeconds: 120
    periodSeconds: 10
    timeoutSeconds: 5
    failureThreshold: 6
  readinessProbe:
    enabled: true
    httpGet:
      path: /health
      port: 3001
    initialDelaySeconds: 15
    periodSeconds: 5
    timeoutSeconds: 5
    failureThreshold: 12
  securityContext:
    runAsNonRoot: false
    runAsUser: 0
    fsGroup: 0
  resources:
    requests:
      cpu: ${yamlQuote(connectResources.requests.cpu)}
      memory: ${yamlQuote(connectResources.requests.memory)}
    limits:
      cpu: ${yamlQuote(connectResources.limits.cpu)}
      memory: ${yamlQuote(connectResources.limits.memory)}
  autoscaling:
    enabled: false
podDisruptionBudget:
  enabled: true
  minAvailable: 1
serviceMonitor:
  enabled: true
  interval: 30s
  path: /metrics
glitchtip:
  enabled: false
  environment: ${tenantId}
sentry:
  enabled: true
  environment: ${tenantId}
networkPolicy:
  enabled: false
${fusionBlock}
${clintBlock}
${doclingBlock}
${paperlessBlock}
${speckleBlock}
${livekitBlock}
`;
}

// ---------------------------------------------------------------------------
// Attachment signing secret
// ---------------------------------------------------------------------------

/** How long a sync waits for the secret store. */
const SECRET_STORE_WAIT_MS = 10_000;

/**
 * Makes the secret a Switchboard signs attachment downloads with, unless the
 * tenant has one, also one set by hand before the name was reserved: as a
 * secret, or as a variable, which a secret of the same name would beat in the
 * pod. A store that fails or doesn't answer never stops the sync; a later one
 * asks again.
 */
export async function ensureAttachmentSigningSecret(
  secrets: Pick<SecretsService, "listEnvVars" | "ensureSecret">,
  tenantId: string,
  waitMs = SECRET_STORE_WAIT_MS,
): Promise<void> {
  const ensure = async () => {
    const vars = await secrets.listEnvVars(tenantId);
    if (vars.some((v) => v.key === ATTACHMENT_SIGNING_KEY)) return;
    await secrets.ensureSecret(tenantId, ATTACHMENT_SIGNING_KEY, () => randomBytes(32).toString("hex"));
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const tooLong = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer in ${waitMs} ms`)), waitMs);
  });
  try {
    await Promise.race([ensure(), tooLong]);
  } catch (err) {
    logger.warn(`Failed to ensure ${ATTACHMENT_SIGNING_KEY} for tenant ${tenantId}: ${String(err)}`);
  } finally {
    clearTimeout(timer);
  }
}

/** What the chart puts into the Switchboard's pod from its own values: not its hosts or its scaling. */
const SWITCHBOARD_POD_KEYS =
  /^(replicaCount|image|service|env|envConfigMap|envFrom|livenessProbe|readinessProbe|securityContext|resources|persistence):/;

/** Blocks that add to the Switchboard's env while they are on; nothing else in them reaches it. */
const SWITCHBOARD_ENV_BLOCKS = ["tenantSecretsController", "docling", "paperless", "speckle", "livekit"];

/**
 * What of the rendered values reaches the Switchboard's pod. Only what is known
 * to: a block that is off, missing or new here counts as nothing, so an
 * environment rendered by an older version doesn't look changed. When the chart
 * takes more from the values for the Switchboard, it belongs here too.
 */
function switchboardPodValues(yaml: string): string {
  const kept = SWITCHBOARD_ENV_BLOCKS.filter((b) => new RegExp(`^${b}:\\n {2}enabled: true$`, "m").test(yaml));
  if (/^livekit:\n {2}enabled: true\n {2}recording:\n {4}enabled: true$/m.test(yaml)) kept.push("recording");
  let inSwitchboard = false;
  let key = "";
  for (const line of yaml.split("\n")) {
    if (/^\s*(#|$)/.test(line)) continue;
    if (/^\S/.test(line)) [inSwitchboard, key] = [line === "switchboard:", ""];
    else if (/^ {2}[^\s-]/.test(line)) key = line.trim();
    if (inSwitchboard && SWITCHBOARD_POD_KEYS.test(key)) kept.push(line);
  }
  return kept.join("\n");
}

/** Whether the values run a Switchboard at all. */
const runsSwitchboard = (yaml: string) =>
  /^switchboard:\n {2}enabled: true$/m.test(yaml) && !/^global:\n {2}disabled: true$/m.test(yaml);

/**
 * Whether these values run a Switchboard that restarts for them. A new tenant
 * secret restarts it too (Reloader): without this, one would restart for a
 * change of Connect or of a domain, and all of them if every environment were
 * rendered again.
 */
function restartsSwitchboard(before: string | null, after: string): boolean {
  if (!runsSwitchboard(after)) return false;
  if (before === null || !runsSwitchboard(before)) return true;
  return switchboardPodValues(before) !== switchboardPodValues(after);
}

// ---------------------------------------------------------------------------
// Sync — persistent working-clone approach
// ---------------------------------------------------------------------------

/**
 * Sync an environment's values to the gitops repo.
 *
 * Reuses a single persistent working clone, refreshed to a pristine
 * origin/branch (fetch + reset --hard + clean) before each render, then writes
 * the values file, commits, and pushes. Reusing the clone — instead of a fresh
 * clone per sync — is what keeps a claim's gitops re-render off the multi-second
 * critical path.
 *
 * A mutex serializes syncs within the same process so the shared working tree
 * is never touched concurrently. Cross-process / cross-pod push races are
 * handled by pull-rebase-retry.
 */
export async function syncEnvironment(
  db: Kysely<DB>,
  state: VetraCloudEnvironmentState,
  documentId: string,
  secretsService: SecretsService | null = null,
  resolveAppImageProject: AppImageProjectResolver | null = null,
  isWarm: WarmPoolLookup | null = null,
  isHeld: HoldLookup | null = null,
): Promise<void> {
  if (!state.label) {
    logger.warn("Environment has no label, skipping gitops sync");
    return;
  }
  if (!state.genericSubdomain) {
    logger.warn(
      `Environment "${state.label}" has no subdomain, skipping gitops sync`,
    );
    return;
  }

  await gitMutex.acquire();
  try {
    await syncEnvironmentEphemeral(
      db,
      state,
      documentId,
      secretsService,
      resolveAppImageProject,
      isWarm,
      isHeld,
    );
  } finally {
    gitMutex.release();
  }
}

/**
 * Gitops roots. PR preview envs (state.app.role === PREVIEW) live under
 * `previews/` so a dedicated ApplicationSet (preserveResourcesOnDeletion:
 * false) cascade-deletes their resources when the dir goes away; every other
 * env stays under `tenants/` (whose ApplicationSet deliberately preserves
 * resources on deletion).
 */
export const TENANTS_ROOT = "tenants";
export const PREVIEWS_ROOT = "previews";
const GITOPS_ROOTS = [TENANTS_ROOT, PREVIEWS_ROOT] as const;

/** Repo-relative directory of an env's values: `<root>/<tenantId>`. */
export function gitopsTenantDir(
  state: Pick<VetraCloudEnvironmentState, "app"> | { app?: VetraCloudEnvironmentState["app"] },
  tenantId: string,
): string {
  return `${state.app?.role === "PREVIEW" ? PREVIEWS_ROOT : TENANTS_ROOT}/${tenantId}`;
}

/**
 * Remove a tenant's directory from the gitops repo.
 *
 * Called when an environment document is deleted. Removes the tenant
 * directory, commits, and pushes so ArgoCD/Flux tears down the deployment.
 */
export async function deleteEnvironmentFromGitops(
  tenantId: string,
): Promise<void> {
  await gitMutex.acquire();
  try {
    await withWorkingClone(async (cloneDir, config) => {
      // Look in every root: the env's role may have changed, or a legacy
      // preview may still sit under tenants/.
      const dirs = GITOPS_ROOTS.map((root) => `${root}/${tenantId}`).filter((d) =>
        existsSync(join(cloneDir, d)),
      );
      if (dirs.length === 0) {
        logger.info(`Tenant directory for "${tenantId}" does not exist in gitops repo, nothing to remove`);
        return;
      }

      for (const dir of dirs) await git(["rm", "-r", dir], cloneDir);

      const commitMsg = `chore(${tenantId}): remove tenant — environment deleted`;
      logger.info(`Committing: ${commitMsg}`);
      await git(["commit", "-m", commitMsg], cloneDir);

      await pushWithRetry(cloneDir, config);
      logger.info(`Successfully removed tenant "${tenantId}" from gitops repo`);
    });
  } finally {
    gitMutex.release();
  }
}

/** Tenant dirs under `root` in the working clone that THIS processor owns (marker present). */
function listManagedTenantDirs(cloneDir: string, root: string): string[] {
  const tenantsDir = join(cloneDir, root);
  if (!existsSync(tenantsDir)) return [];
  return readdirSync(tenantsDir, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .filter((name) => {
      const vp = join(tenantsDir, name, "powerhouse-values.yaml");
      if (!existsSync(vp)) return false;
      try {
        return isManagedValues(readFileSync(vp, "utf-8"));
      } catch {
        return false;
      }
    });
}

/**
 * Garbage-collect orphaned tenant dirs — managed (marker-stamped) dirs with no
 * backing env doc. This is the self-healing net for the non-atomic delete: a
 * gitops-delete that fails leaves an orphan, and this reclaims it on the next
 * tick. `liveTenantIds` MUST be the COMPLETE set of tenantIds that still have an
 * env doc — a partial/empty set trips the circuit-breaker in
 * {@link computeOrphanTenantDirs} and removes nothing (safe failure mode).
 * Only marker-managed dirs are ever considered, so infra/app tenants
 * (academy, warm-eel, …) can never be touched. Returns the tenantIds removed.
 */
export async function gcOrphanTenantDirs(
  liveTenantIds: Set<string>,
): Promise<string[]> {
  await gitMutex.acquire();
  try {
    let removed: string[] = [];
    await withWorkingClone(async (cloneDir, config) => {
      const toRemove: string[] = [];
      // Same live-set for both roots; the circuit breaker is computed per root
      // so a skewed previews/ (few, short-lived dirs) never blocks tenants/.
      for (const root of GITOPS_ROOTS) {
        const managed = listManagedTenantDirs(cloneDir, root);
        const plan = computeOrphanTenantDirs(managed, liveTenantIds);
        if (plan.skippedForSafety) {
          logger.warn(
            `[gc] circuit-breaker tripped for ${root}/: ${managed.length} managed dirs, ` +
              `${liveTenantIds.size} live env docs — >50% would be removed; skipping`,
          );
          continue;
        }
        for (const tenantId of plan.toRemove) {
          await git(["rm", "-r", `${root}/${tenantId}`], cloneDir);
          toRemove.push(tenantId);
        }
      }
      if (toRemove.length === 0) return;
      await git(
        ["commit", "-m", `chore(gc): remove ${toRemove.length} orphaned tenant dir(s) — no backing env doc`],
        cloneDir,
      );
      await pushWithRetry(cloneDir, config);
      removed = toRemove;
      logger.info(`[gc] removed ${removed.length} orphaned tenant dir(s): ${removed.join(", ")}`);
    });
    return removed;
  } finally {
    gitMutex.release();
  }
}

async function syncEnvironmentEphemeral(
  db: Kysely<DB>,
  state: VetraCloudEnvironmentState,
  documentId: string,
  secretsService: SecretsService | null,
  resolveAppImageProject: AppImageProjectResolver | null,
  isWarm: WarmPoolLookup | null,
  isHeld: HoldLookup | null,
): Promise<void> {
  const subdomain = state.genericSubdomain!;
  const tenantId = getTenantId(subdomain, documentId);

  logger.info(
    `Syncing environment "${tenantId}" (subdomain=${subdomain})`,
  );
  logger.info(
    `Environment state: status=${state.status}, ` +
    `services=[${state.services?.map((s) => `${s.type}:${s.enabled}`).join(", ")}], ` +
    `packages=[${(state.packages?.map((p) => `${p.name}@${p.version}`).join(", ")) ?? ""}], ` +
    `subdomain=${subdomain}, customDomain=${state.customDomain?.domain ?? "unset"}`,
  );

  await withWorkingClone(async (cloneDir, config) => {
    // Create tenant directory (previews/ for PR previews, tenants/ otherwise)
    const relDir = gitopsTenantDir(state, tenantId);
    const tenantDir = join(cloneDir, relDir);
    if (
      state.status === "TERMINATING" &&
      !GITOPS_ROOTS.some((root) => existsSync(join(cloneDir, `${root}/${tenantId}`)))
    ) {
      logger.info(`"${tenantId}" is terminated and not deployed, nothing to stop`);
      return;
    }
    mkdirSync(tenantDir, { recursive: true });

    // Write values file
    const valuesPath = join(tenantDir, "powerhouse-values.yaml");
    const yaml = await generateValuesYaml(
      db,
      state,
      documentId,
      secretsService,
      resolveAppImageProject,
      isWarm,
      isHeld,
      await backupFolder(
        db,
        tenantId,
        needsDatabase(state) && !DISABLED_STATUSES.has(state.status),
      ),
    );
    const before = existsSync(valuesPath) ? readFileSync(valuesPath, "utf-8") : null;
    if (secretsService && restartsSwitchboard(before, yaml)) {
      await ensureAttachmentSigningSecret(secretsService, tenantId);
    }
    writeFileSync(valuesPath, yaml, "utf-8");
    logger.info(`Wrote values file to ${valuesPath}`);

    // Stage
    await git(["add", `${relDir}/powerhouse-values.yaml`], cloneDir);
    // An env must live in exactly one root: drop a copy left in the other one
    // (role change, or a preview written before the previews/ split).
    for (const root of GITOPS_ROOTS) {
      const other = `${root}/${tenantId}`;
      if (other !== relDir && existsSync(join(cloneDir, other))) {
        await git(["rm", "-r", "--quiet", other], cloneDir);
      }
    }

    const hasChanges = await git(["diff", "--cached", "--name-only"], cloneDir);
    if (!hasChanges) {
      logger.info("No changes detected in values file, skipping commit");
      return;
    }

    // Commit. Label the action by the effect on the chart's `global.disabled`
    // flag — envs in terminal-ish statuses render disabled=true, everything
    // else is a live update (initial provision, approval, service toggle,
    // version bump, custom-domain change, etc.).
    logger.info(`Changes detected: ${hasChanges}`);
    const statusLabel = DISABLED_STATUSES.has(state.status) ? "disable" : "update";
    const commitMsg = `chore(${tenantId}): ${statusLabel} tenant — synced from vetra-cloud-environment`;
    logger.info(`Committing: ${commitMsg}`);
    await git(["commit", "-m", commitMsg], cloneDir);

    await pushWithRetry(cloneDir, config);
    logger.info(`Successfully synced and pushed environment "${tenantId}"`);
  });
}

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

/** Resolve the persistent gitops working-clone path (read lazily so tests and
 *  config changes take effect without a process restart). */
function getWorkDir(): string {
  return process.env.GITOPS_WORK_DIR ?? join(tmpdir(), "vetra-gitops-work");
}

/**
 * Ensure a pristine working clone at origin/branch and return its path.
 *
 * First use (or a missing work dir) does a full clone. Every subsequent call
 * refreshes the SAME directory with `fetch` + `reset --hard` + `clean -fd` —
 * far cheaper than re-cloning on every sync, which is what dominated the
 * post-claim latency. The gitMutex serializes callers within the process, so
 * reusing one working tree is safe.
 */
async function ensureWorkingClone(config: GitOpsConfig): Promise<string> {
  const dir = getWorkDir();

  if (existsSync(join(dir, ".git"))) {
    logger.info(`Refreshing persistent gitops clone: ${dir}`);
    await git(["fetch", config.remote, config.branch], dir);
    await git(["reset", "--hard", `${config.remote}/${config.branch}`], dir);
    await git(["clean", "-fd"], dir);
    return dir;
  }

  logger.info(`Creating persistent gitops clone: ${dir}`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  await git(["clone", "--branch", config.branch, config.repoUrl, "."], dir);
  await git(["config", "user.name", GIT_AUTHOR_NAME], dir);
  await git(["config", "user.email", GIT_AUTHOR_EMAIL], dir);
  return dir;
}

export async function withWorkingClone(
  fn: (cloneDir: string, config: GitOpsConfig) => Promise<void>,
): Promise<void> {
  const config = getConfig();
  let cloneDir: string;
  try {
    cloneDir = await ensureWorkingClone(config);
  } catch (error) {
    // A partial/corrupted work dir can wedge fetch/reset. Nuke it and re-clone
    // once from scratch so a bad state self-heals instead of failing forever.
    logger.warn(
      `Working clone refresh failed, recreating from scratch: ${String(error)}`,
    );
    rmSync(getWorkDir(), { recursive: true, force: true });
    cloneDir = await ensureWorkingClone(config);
  }
  await fn(cloneDir, config);
}

async function pushWithRetry(
  cloneDir: string,
  config: GitOpsConfig,
): Promise<void> {
  for (let attempt = 1; attempt <= MAX_PUSH_RETRIES; attempt++) {
    try {
      logger.info(
        `Pushing to ${config.remote}/${config.branch} (attempt ${attempt})...`,
      );
      await git(["push", config.remote, config.branch], cloneDir);
      return;
    } catch (error) {
      if (attempt === MAX_PUSH_RETRIES) {
        throw error;
      }
      logger.warn(
        `Push attempt ${attempt} failed, pulling with rebase and retrying: ${String(error)}`,
      );
      await git(["fetch", config.remote, config.branch], cloneDir);
      try {
        await git(
          ["rebase", `${config.remote}/${config.branch}`],
          cloneDir,
        );
      } catch (rebaseError) {
        logger.warn(`Rebase failed with conflict, aborting: ${String(rebaseError)}`);
        await git(["rebase", "--abort"], cloneDir);
        throw rebaseError;
      }
    }
  }
}
