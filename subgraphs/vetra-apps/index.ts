import { randomUUID } from "node:crypto";
import { BaseSubgraph } from "@powerhousedao/reactor-api";
import type { DocumentNode } from "graphql";
import type { Kysely } from "kysely";
import { generateSubdomain } from "../../shared/subdomain-generator.js";
import { schema } from "./schema.js";
import { createResolvers } from "./resolvers.js";
import { up } from "./db/migrations.js";
import type { VetraAppsDB } from "./db/schema.js";
import { instanceBackupDepsFromEnv } from "./backups/k8s.js";
import { runDailyBackupsOnce } from "./backups/schedule.js";
import {
  backupsConfigOf,
  loadAppsConfig,
  missingConfig,
  plansConfigOf,
  switchoverConfigOf,
} from "./config.js";
import { createSwitchoverBackups } from "./switchover/backups.js";
import { createCountsRunner } from "./switchover/counts-job.js";
import { switchoverPortsOver } from "./switchover/ports.js";
import { advanceSwitchoversOnce } from "./switchover/runner.js";
import {
  createReactorEnvGateway,
  subdomainTakenIn,
  subdomainUsedIn,
  customDomainUsedIn,
  tenantOfIn,
} from "./envs.js";
import { namespaceExists } from "./instances/cluster.js";
import { fetchProbe } from "./instances/probe.js";
import { monitorInstancesOnce } from "./instances/monitor.js";
import { defaultDomainProbe } from "./domains/dns.js";
import { checkDomainsOnce } from "./domains/service.js";
import type { DB as EnvironmentsDB } from "../../processors/vetra-cloud-environment/schema.js";
import { createGithubDeployApi } from "./github.js";
import { createGithubAttestationVerifier } from "./releases/attestation.js";
import { createHarborApi } from "./harbor.js";
import { createRenownApi } from "./renown.js";
import { applyQueuedDeployment, type AppsDeps } from "./service.js";
import { adoptPersonApps, appDocumentRowOwner } from "./org-ownership.js";
import { defaultRenownOrgs } from "../../shared/renown-orgs.js";
import { setPersonAppAdopter } from "../../shared/person-app-adoption.js";
import type { ObservabilityDB } from "../vetra-cloud-observability/db/schema.js";
import { backfillAppDocuments } from "./app-document.js";
import { createReactorAppDocStore } from "./app-doc-store.js";
import {
  createAppDocOwnerResolver,
  createAppDocProtector,
  protectAppDocument,
} from "./app-doc-protection.js";
import { studioPublisherAddress } from "../vetra-licensing/studio-app.js";
import {
  createAppLedger,
  ensureLedgerTables,
  lazyLedger,
  reactorLedgerSource,
} from "../vetra-licensing/licensing-ledger.js";
import type { VetraLicensingDB } from "../vetra-licensing/db/schema.js";
import { releasePolicyOf } from "../vetra-licensing/rollout-db.js";
import {
  DRIFT_INTERVAL_MS,
  reportAppDocumentDrift,
} from "./app-document-drift.js";
import {
  reportDeploymentToGithub,
  reportPreviewRemovedToGithub,
  runDeploymentWatcherOnce,
  runIdentityExpirySweepOnce,
  runPreviewSweepOnce,
  runUnlaunchedStudioAppSweepOnce,
  SWEEP_INTERVAL_MS,
  WATCH_INTERVAL_MS,
} from "./watcher.js";
import { sweepPushRobots } from "./releases/service.js";
import { sweepAuditOnce } from "./audit/service.js";
import {
  reconcileInstancesOnce,
  sweepInstancesOnce,
} from "./instances/reconciler.js";
import { handleGithubWebhook } from "./webhook.js";
import { createCiRoutes, createRenownCiVerifier } from "./ci.js";
import { createStudioCheck } from "../vetra-licensing/studio-holder.js";
import { createGateRoutes } from "./gate/routes.js";
import { appMarksIn, candidatesIn, listDirectory } from "./directory.js";
import { holderInstancesFor } from "./plans/holder-view.js";
import { OpenBaoTransitClient } from "../vetra-cloud-secrets/openbao-transit.js";
import { createSecretsService } from "../vetra-cloud-secrets/services/secrets-service.js";
import type { SecretsDB } from "../vetra-cloud-secrets/db/schema.js";
import {
  createSettingsVault,
  INSTANCE_SETTINGS_TRANSIT_TENANT,
} from "./settings/vault.js";
import type { VetraGithubAuthDB } from "../vetra-github-auth/db/schema.js";
import { environmentConnections } from "../vetra-github-auth/db/installations.js";
import { withoutStacktraces } from "../../shared/graphql-errors.js";
import { createLlmBroker } from "../vetra-llm/broker.js";
import { loadLlmConfig } from "../vetra-llm/config.js";
import { up as ensureLlmTables } from "../vetra-llm/db/migrations.js";
import type { VetraLlmDB } from "../vetra-llm/db/schema.js";
import { createOpenRouterApi } from "../vetra-llm/openrouter.js";
import { createLlmKeyStore } from "../vetra-llm/store.js";
import { createKeyVault } from "../vetra-licensing/key-vault.js";
import { planBudgetOf } from "./instances/vetra-secrets.js";

/**
 * Vetra Apps: Git-connected apps with a production env and one preview env
 * per PR. Apps, previews and deployments are relational rows (namespace
 * "vetra-apps"); environments stay vetra-cloud-environment documents, linked
 * with the system-only SET_APP_LINK. Missing GitHub/Harbor/Renown config never
 * blocks loading: the affected resolvers answer SERVICE_NOT_CONFIGURED.
 */
export class VetraAppsSubgraph extends BaseSubgraph {
  name = "vetra-apps";
  typeDefs: DocumentNode = schema;
  resolvers: Record<string, unknown> = {};
  additionalContextFields = {};

  private timers: ReturnType<typeof setInterval>[] = [];
  private routeHandles: { dispose(): void }[] = [];

  async onSetup() {
    const db = (await this.relationalDb.createNamespace(
      "vetra-apps",
    )) as unknown as Kysely<VetraAppsDB>;
    await up(db as Kysely<any>);

    const cfg = loadAppsConfig(process.env);
    const missing = missingConfig(cfg);
    if (missing.length > 0) {
      console.warn(
        `[vetra-apps] not configured: ${missing.join(", ")} — affected features disabled`,
      );
    }

    // App documents are system-write-only: protect each one the moment it is
    // created. Without document permissions there is nothing to protect with.
    const perm = this.documentPermissionService;
    const appDocProtect = perm
      ? createAppDocProtector(
          perm,
          createAppDocOwnerResolver(
            appDocumentRowOwner(db),
            studioPublisherAddress(),
          ),
          this.reactorClient as never,
          console,
        )
      : undefined;

    // The app-state ledger lives in the "vetra-licensing" namespace
    // (app_licensing_state + app_licensing_intent). Every system write to an
    // app document from here records into it, so artifacts registered by CI
    // read as clean. Its tables are ensured here too because subgraph boot
    // order is not fixed. Initialised on first use and retried after a
    // failure: a ledger unreachable at boot is never disabled for good.
    const appLedger = lazyLedger(async () => {
      try {
        const ledgerDb = (await this.relationalDb.createNamespace(
          "vetra-licensing",
        )) as unknown as Kysely<VetraLicensingDB>;
        await ensureLedgerTables(ledgerDb as Kysely<any>);
        return createAppLedger({
          db: ledgerDb,
          source: reactorLedgerSource(this.reactorClient as never),
          now: () => new Date().toISOString(),
        });
      } catch (err) {
        console.error(
          `[vetra-apps] app-state ledger unavailable (retried on the next write): ${String(err)}`,
        );
        throw err;
      }
    });

    // The release policy lives beside the ledger, in the "vetra-licensing"
    // namespace: a gated App's CI build moves STAGING, not LATEST. Opened on
    // first use and retried after a failure, like the ledger; releasePolicyOf
    // reads AUTO until that subgraph has created its tables.
    let releaseDb: Promise<Kysely<VetraLicensingDB>> | null = null;
    const releasePolicy = (appId: string) => {
      releaseDb ??= this.relationalDb
        .createNamespace("vetra-licensing")
        .then((d) => d as unknown as Kysely<VetraLicensingDB>);
      return releaseDb.then(
        (d) => releasePolicyOf(d, appId),
        (err: unknown) => {
          releaseDb = null;
          throw err;
        },
      );
    };

    // Organisation moves of envs are announced in the observability namespace
    // (its tables are created by that subgraph; until it has booted a move
    // fails and is retried on the next read).
    const orgHandoverDb = (await this.relationalDb.createNamespace(
      "vetra-cloud-observability",
    )) as unknown as Kysely<ObservabilityDB>;

    // A Studio's launch secret and instances' secrets are written through the
    // tenant secrets, publisher secrets are kept encrypted under the
    // app-settings transit key; one OpenBao transit client serves both.
    // Without OpenBao these answer SERVICE_NOT_CONFIGURED.
    const openbaoAddr = process.env.OPENBAO_ADDR;
    const transit = openbaoAddr
      ? new OpenBaoTransitClient({
          addr: openbaoAddr,
          role: process.env.OPENBAO_TRANSIT_ROLE ?? "vetra-secrets",
          keyNamePrefix: process.env.OPENBAO_TRANSIT_KEY_PREFIX,
        })
      : null;
    const tenantSecrets = transit
      ? createSecretsService({
          db: (await this.relationalDb.createNamespace(
            "vetra-cloud-secrets",
          )) as unknown as Kysely<SecretsDB>,
          transit,
        })
      : null;
    const studioSecrets = tenantSecrets;

    // The GitHub connections Studios made the old way (vetra-github-auth's
    // namespace, read only): a Studio's product carries that repository over
    // (adoptStudioRepository). Until that subgraph has booted the read fails
    // and is retried on the next push token request.
    const githubAuthDb = (await this.relationalDb.createNamespace(
      "vetra-github-auth",
    )) as unknown as Kysely<VetraGithubAuthDB>;

    const envReadModel = (await this.relationalDb.createNamespace(
      "vetra-cloud-environments",
    )) as unknown as Kysely<EnvironmentsDB>;
    // Licensing's tables (plans' holders, licensed environments). Its tables
    // may not exist yet at boot (order is not fixed): plan sync logs and skips.
    const licensingDb = (await this.relationalDb.createNamespace(
      "vetra-licensing",
    )) as unknown as Kysely<VetraLicensingDB>;
    // The AI key of plan instances (plan 7 Task 10). Without
    // OPENROUTER_MANAGEMENT_KEY (or OpenBao) plan instances run keyless.
    const llmCfg = loadLlmConfig(process.env);
    const buildLlm = async (): Promise<AppsDeps["llm"]> => {
      const llmDb = (await this.relationalDb.createNamespace(
        "vetra-llm",
      )) as unknown as Kysely<VetraLlmDB>;
      await ensureLlmTables(llmDb as Kysely<any>);
      return createLlmBroker({
        store: createLlmKeyStore(llmDb),
        openrouter: createOpenRouterApi({
          managementKey: llmCfg.managementKey!,
          baseUrl: llmCfg.baseUrl,
        }),
        keyVault: createKeyVault(transit!),
        secrets: tenantSecrets,
        // Instance keys answer to their plan alone, never a Studio licence.
        budgetForDid: async () => ({ allowed: false, budgetUsd: 0 }),
        budgetOverride: async () => null,
        planBudget: planBudgetOf(db),
        cfg: llmCfg,
        now: () => new Date(),
        logger: console,
      });
    };
    const llmWanted =
      plansConfigOf(cfg).enabled && !!llmCfg.managementKey && !!transit;
    let llm: AppsDeps["llm"] = null;
    if (llmWanted) {
      try {
        llm = await buildLlm();
      } catch (err) {
        console.warn(
          `[vetra-apps] AI keys of plan instances unavailable (retrying every minute): ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    const deps: AppsDeps = {
      llm,
      db,
      envs: createReactorEnvGateway(this.reactorClient as never),
      cfg,
      github: cfg.github ? createGithubDeployApi(cfg.github) : null,
      harbor: cfg.harbor ? createHarborApi(cfg.harbor) : null,
      renown: cfg.renown ? createRenownApi(cfg.renown, cfg.renownWebUrl) : null,
      generateSubdomain,
      now: () => new Date(),
      newId: () => randomUUID(),
      logger: console,
      orgs: defaultRenownOrgs(),
      orgHandoverDb,
      observabilityDb: orgHandoverDb,
      envTenant: tenantOfIn(envReadModel),
      probe: fetchProbe,
      studioSecrets,
      instanceSecrets: tenantSecrets,
      settingsVault: createSettingsVault(transit),
      holderVault: createSettingsVault(
        transit,
        INSTANCE_SETTINGS_TRANSIT_TENANT,
      ),
      // A namespace exists once Argo synced it (an environment created stopped has no pods yet).
      tenantLive: (tenantId) => namespaceExists(orgHandoverDb, tenantId),
      studioGithubConnections: (studioEnvironmentId) =>
        environmentConnections(githubAuthDb, studioEnvironmentId),
      // A product's <slug>.vetra.io must not collide with an env's hosts.
      subdomainTaken: subdomainTakenIn(envReadModel),
      // An instance label is blocked only by an exact env subdomain.
      subdomainUsed: subdomainUsedIn(envReadModel),
      // Custom domains: one holder per domain across environments and instances.
      customDomainUsed: customDomainUsedIn(envReadModel),
      domainProbe: defaultDomainProbe,
      protectAppDoc: perm
        ? (id, owner) => protectAppDocument(perm, id, owner)
        : null,
      docs: createReactorAppDocStore(
        this.reactorClient as never,
        appDocProtect,
        appLedger,
        console,
      ),
      releasePolicy,
      licensingDb,
    };
    if (llmWanted && !llm) {
      // The broker's database may not be ready at boot: keep trying.
      const timer = setInterval(() => {
        if (deps.llm) return clearInterval(timer);
        buildLlm().then(
          (b) => {
            deps.llm = b;
            clearInterval(timer);
            console.log("[vetra-apps] AI key broker is up");
          },
          (err) =>
            console.warn(
              `[vetra-apps] AI key broker still unavailable: ${err instanceof Error ? err.message : String(err)}`,
            ),
        );
      }, 60_000);
      timer.unref?.();
    }
    if (cfg.allowUnattestedReleases)
      console.warn(
        "[vetra-apps] VETRA_APPS_ALLOW_UNATTESTED_RELEASES is on: release reports are accepted without an attestation when no verifier is wired",
      );
    if (deps.github) {
      const github = deps.github;
      deps.attestations = createGithubAttestationVerifier({
        token: (repository, installationId) =>
          github.installationToken(installationId, repository),
      });
    }
    if (backupsConfigOf(cfg).enabled) {
      deps.backups = await instanceBackupDepsFromEnv().catch((err: unknown) => {
        console.warn(
          `[vetra-apps] instance backups: kubernetes client failed: ${String(err)}`,
        );
        return null;
      });
      if (!deps.backups)
        console.warn(
          "[vetra-apps] VETRA_APPS_BACKUPS is on but dumps are not configured (VETRA_DUMPS_S3_*): rollout steps fail with 'backups are not configured'",
        );
    }
    // The switch-over (plan 9) copies with the backups' cluster client and
    // buckets even when VETRA_APPS_BACKUPS (the daily backups) is off.
    if (switchoverConfigOf(cfg).enabled) {
      deps.backups ??= await instanceBackupDepsFromEnv().catch(
        (err: unknown) => {
          console.warn(
            `[vetra-apps] switch-over: kubernetes client failed: ${String(err)}`,
          );
          return null;
        },
      );
      if (deps.backups && deps.observabilityDb) {
        const k8s = deps.backups.k8s;
        deps.switchover = switchoverPortsOver({
          backups: createSwitchoverBackups({
            backups: deps.backups,
            observabilityDb: deps.observabilityDb,
            now: () => new Date(),
          }),
          counts: createCountsRunner({
            k8s,
            image: deps.backups.dumpJob.image,
          }),
          k8s,
          observabilityDb: deps.observabilityDb,
        });
      } else
        console.warn(
          "[vetra-apps] VETRA_APPS_SWITCHOVER is on but dumps (VETRA_DUMPS_S3_*) or observability are not configured: the switch-over runner does nothing",
        );
    }
    deps.onDeploymentChanged = (id) => reportDeploymentToGithub(deps, id);
    // A Studio launch/rollback is applied right after it was recorded (the
    // agent's request returns at once); the watcher picks up any it misses.
    deps.onDeploymentQueued = (id) => {
      void applyQueuedDeployment(deps, id).catch((err: unknown) =>
        console.warn(
          `[vetra-apps] applying deployment ${id} failed (the watcher retries): ${String(err)}`,
        ),
      );
    };
    deps.onPreviewRemoved = (app, preview, reason) =>
      reportPreviewRemovedToGithub(deps, app, preview, reason);

    this.resolvers = withoutStacktraces(createResolvers(deps));
    // Licensing's personal app list adopts transferred Apps through us.
    setPersonAppAdopter((address) => adoptPersonApps(deps, address));

    // GitHub App webhook: /api/@powerhousedao/vetra-cloud-package/github/webhook
    try {
      const handle = this.http.post(
        "github/webhook",
        { auth: "public", body: "raw", maxBodyBytes: 5 * 1024 * 1024 },
        async (request, ctx) => {
          const result = await handleGithubWebhook(deps, {
            rawBody: ctx.rawBody,
            signature: request.headers.get("x-hub-signature-256"),
            event: request.headers.get("x-github-event"),
          });
          return result.body
            ? Response.json(result.body, { status: result.status })
            : new Response(null, { status: result.status });
        },
      );
      this.routeHandles.push(handle);
    } catch (err) {
      console.warn(`[vetra-apps] webhook route not registered: ${String(err)}`);
    }

    // CI routes (Renown workload tokens for VETRA_APPS_CI_AUDIENCE only):
    // /api/@powerhousedao/vetra-cloud-package/apps/ci/...
    try {
      const ci = createCiRoutes(
        deps,
        createRenownCiVerifier({
          audience: cfg.ciAudience,
          renownUrl: cfg.renownWebUrl,
        }),
      );
      const json = { auth: "public" as const, maxBodyBytes: 256 * 1024 };
      this.routeHandles.push(
        this.http.post("apps/ci/registry-credentials", json, (request) =>
          ci.registryCredentials(request),
        ),
        this.http.post("apps/ci/registry-token", json, (request) =>
          ci.registryToken(request),
        ),
        this.http.post("apps/ci/releases", json, (request) =>
          ci.releases(request),
        ),
        this.http.post("apps/ci/github-token", json, (request) =>
          ci.githubToken(request),
        ),
        this.http.post("apps/ci/deploy", json, (request) => ci.deploy(request)),
        this.http.post("apps/ci/artifacts", json, (request) =>
          ci.artifacts(request),
        ),
        this.http.get(
          "apps/ci/deployments/:id",
          { auth: "public" },
          (request, ctx) => ci.deployment(request, ctx.params.id ?? ""),
        ),
      );
    } catch (err) {
      console.warn(`[vetra-apps] CI routes not registered: ${String(err)}`);
    }

    // Licence gate of shared instances (releases phase 3 slice 5): hosts with
    // ACCESS=licensed ask here with their instance's VETRA_GATE_TOKEN. Always
    // registered: a host still running with the gate env is never refused only
    // because VETRA_APPS_GATE was switched off.
    // /api/@powerhousedao/vetra-cloud-package/apps/gate/check
    let gate: ReturnType<typeof createGateRoutes> | null = null;
    try {
      const g = createGateRoutes(deps);
      gate = g;
      this.routeHandles.push(
        this.http.post(
          "apps/gate/check",
          { auth: "public", maxBodyBytes: 1024 },
          (request) => g.check(request),
        ),
      );
    } catch (err) {
      console.warn(`[vetra-apps] gate route not registered: ${String(err)}`);
    }

    // The package registry asks here whether a publisher holds a valid Vetra
    // Studio licence, with REGISTRY_LICENCE_CHECK_TOKEN.
    // /api/@powerhousedao/vetra-cloud-package/licences/studio/check
    try {
      const licensingDb = deps.licensingDb;
      if (licensingDb) {
        const check = createStudioCheck({
          db: licensingDb,
          token: () => process.env.REGISTRY_LICENCE_CHECK_TOKEN,
          now: () => new Date().toISOString(),
          warn: (message) => console.warn(message),
        });
        this.routeHandles.push(
          this.http.post(
            "licences/studio/check",
            { auth: "public", maxBodyBytes: 1024 },
            (request) => check(request),
          ),
        );
      }
    } catch (err) {
      console.warn(`[vetra-apps] licence check not registered: ${String(err)}`);
    }

    // Directory for an App's own site ("where does my <App> run?"): the
    // signed-in caller's environments running the App, never anyone else's.
    // /api/@powerhousedao/vetra-cloud-package/apps/directory/v1/environments?app=<id>
    try {
      const directory = {
        appMarks: appMarksIn(db, "cr.vetra.io"),
        candidates: candidatesIn(envReadModel),
        getState: (id: string) => deps.envs.getState(id),
        orgs: deps.orgs ?? null,
        logger: console,
        // Holders find their plan instances ("Open your Sektar").
        holderInstances:
          deps.licensingDb && plansConfigOf(cfg).enabled
            ? (appId: string, address: string) =>
                holderInstancesFor(deps, appId, address)
            : undefined,
      };
      this.routeHandles.push(
        this.http.get(
          "apps/directory/v1/environments",
          { auth: "renown" },
          async (request, ctx) => {
            const appId = new URL(request.url).searchParams.get("app")?.trim();
            if (!appId)
              return Response.json(
                { error: "BAD_USER_INPUT", message: "app is required" },
                { status: 400 },
              );
            if (!ctx.user)
              return Response.json(
                { error: "UNAUTHENTICATED", message: "Sign in first" },
                { status: 401 },
              );
            try {
              const environments = await listDirectory(
                directory,
                ctx.user.address,
                appId,
              );
              return Response.json(
                { environments },
                { headers: { "cache-control": "private, no-store" } },
              );
            } catch (err) {
              console.warn(`[vetra-apps] directory failed: ${String(err)}`);
              return Response.json(
                { error: "INTERNAL_SERVER_ERROR", message: "Internal error" },
                { status: 500 },
              );
            }
          },
        ),
      );
    } catch (err) {
      console.warn(
        `[vetra-apps] directory route not registered: ${String(err)}`,
      );
    }

    const every = (ms: number, name: string, run: () => Promise<unknown>) => {
      let busy = false;
      const timer = setInterval(() => {
        if (busy) return;
        busy = true;
        run()
          .catch((err: unknown) =>
            console.warn(`[vetra-apps] ${name} failed: ${String(err)}`),
          )
          .finally(() => {
            busy = false;
          });
      }, ms);
      timer.unref?.();
      this.timers.push(timer);
    };
    every(WATCH_INTERVAL_MS, "deployment watcher", () =>
      runDeploymentWatcherOnce(deps),
    );
    every(SWEEP_INTERVAL_MS, "preview sweeper", async () => {
      await runPreviewSweepOnce(deps);
      await runIdentityExpirySweepOnce(deps);
      await runUnlaunchedStudioAppSweepOnce(deps);
    });

    every(5 * 60 * 1000, "push robot sweep", () => sweepPushRobots(deps));

    // Gate counters (G7): one line per 5 minutes when anything happened.
    every(5 * 60 * 1000, "gate counters", () => {
      const line = gate?.counters.flush();
      if (line) console.info(`[vetra-apps] gate: ${line}`);
      return Promise.resolve();
    });

    // The audit log keeps one year (spec section 10); bounded batches per pass.
    every(SWEEP_INTERVAL_MS, "audit retention", () => sweepAuditOnce(deps));

    if (cfg.instances.enabled) {
      every(WATCH_INTERVAL_MS, "instance reconciler", () =>
        reconcileInstancesOnce(deps),
      );
      every(SWEEP_INTERVAL_MS, "instance sweeper", () =>
        sweepInstancesOnce(deps),
      );
      every(WATCH_INTERVAL_MS, "instance health", () =>
        monitorInstancesOnce(deps),
      );
      if (backupsConfigOf(cfg).enabled)
        every(5 * 60_000, "instance backups", () => runDailyBackupsOnce(deps));
      // The Sektar switch-over (plan 9): off unless VETRA_APPS_SWITCHOVER is on.
      if (switchoverConfigOf(cfg).enabled)
        every(15_000, "switch-over runner", () => advanceSwitchoversOnce(deps));
      // Holders' custom domains: dns → issuing → active (plan 7 Task 8).
      if (plansConfigOf(cfg).enabled)
        every(60_000, "custom domains", () => checkDomainsOnce(deps));
    } else {
      console.info("[vetra-apps] instances are off (VETRA_APPS_INSTANCES)");
    }

    every(DRIFT_INTERVAL_MS, "app document drift", () =>
      reportAppDocumentDrift({ db, docs: deps.docs!, logger: console }),
    );

    // One document per app row. Idempotent: a row whose document exists is
    // skipped. Not awaited — reads are served from the table, so startup must
    // not wait on the reactor.
    void backfillAppDocuments({ db, docs: deps.docs!, logger: console })
      .then(({ created, skipped }) => {
        if (created > 0 || skipped > 0)
          console.info(
            `[vetra-apps] app documents: ${created} created, ${skipped} already present`,
          );
      })
      .catch((err: unknown) =>
        console.warn(
          `[vetra-apps] app document backfill failed: ${String(err)}`,
        ),
      );
  }

  async onDisconnect() {
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    for (const h of this.routeHandles) h.dispose();
    this.routeHandles = [];
  }
}
