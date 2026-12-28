import type {
  IProcessorHostModule,
  ProcessorFactoryBuilder,
  ProcessorRecord,
} from "@powerhousedao/reactor-browser";
import type { IDocumentView } from "@powerhousedao/reactor";
import type { Kysely } from "kysely";
import type { PHDocumentHeader } from "document-model";
import { type DB } from "./schema.js";
import { VetraCloudEnvironmentProcessor } from "./processor.js";
import { up } from "./migrations.js";
import { createWarmLookup } from "./warm-lookup.js";
import { createAppImageProjectResolver } from "./app-image-project.js";
import {
  adminsFromEnv,
  createDeployGate,
  delegatedByRenown,
  deployGateMode,
  deployLicenceMode,
  setUpDeployGate,
} from "./deploy-gate.js";
import { missingBackupInCluster } from "./backup-guard.js";
import { nameTakenInCluster } from "./tenant-name.js";
import { childLogger } from "document-model";
import type { SecretsDB } from "../../subgraphs/vetra-cloud-secrets/db/schema.js";
import { up as upSecrets } from "../../subgraphs/vetra-cloud-secrets/db/migrations.js";
import { OpenBaoTransitClient } from "../../subgraphs/vetra-cloud-secrets/openbao-transit.js";
import {
  createSecretsService,
  type SecretsService,
} from "../../subgraphs/vetra-cloud-secrets/services/secrets-service.js";

const logger = childLogger(["vetra-cloud-environment-factory"]);

const DEFAULT_TRANSIT_ROLE = "vetra-secrets";

/**
 * Wire a SecretsService for the processor. Returns null when OPENBAO_ADDR
 * is unset (test mode, local dev without OpenBao) — the processor will
 * keep emitting env vars inline in values.yaml in that case, same as
 * before the refactor. In production OPENBAO_ADDR is required.
 */
async function createSecretsServiceForProcessor(
  module: IProcessorHostModule,
): Promise<SecretsService | null> {
  const openbaoAddr = process.env.OPENBAO_ADDR;
  if (!openbaoAddr) {
    logger.warn(
      "[secrets] OPENBAO_ADDR is not set — env entries will be emitted inline " +
        "in values.yaml. Set OPENBAO_ADDR to route secrets through the " +
        "encrypted vetra-secrets-controller path.",
    );
    return null;
  }

  const secretsDb = (await module.relationalDb.createNamespace(
    "vetra-cloud-secrets",
  )) as unknown as Kysely<SecretsDB>;
  // Defensive: ensure tables exist. Idempotent — the subgraph runs the
  // same migrations on its own startup; whichever loads first wins.
  await upSecrets(secretsDb as Kysely<any>);

  const transit = new OpenBaoTransitClient({
    addr: openbaoAddr,
    role: process.env.OPENBAO_TRANSIT_ROLE ?? DEFAULT_TRANSIT_ROLE,
    keyNamePrefix: process.env.OPENBAO_TRANSIT_KEY_PREFIX,
  });

  return createSecretsService({ db: secretsDb, transit });
}

export const vetraCloudEnvironmentFactoryBuilder: ProcessorFactoryBuilder =
  (module: IProcessorHostModule) =>
  async (driveHeader: PHDocumentHeader): Promise<ProcessorRecord[]> => {
    logger.info(`Creating processor for drive ${driveHeader.id}`);

    const db = await module.relationalDb.createNamespace("vetra-cloud-environments") as unknown as Kysely<DB>;

    await up(db);

    const documentView = module.getReadModel<IDocumentView>("document-view");
    const secretsService = await createSecretsServiceForProcessor(module);
    // Vetra Apps: the FUSION allowlist trusts an App's Harbor project only as
    // recorded in the vetra-apps tables (the resolver tolerates them missing).
    const appsDb = (await module.relationalDb.createNamespace(
      "vetra-apps",
    )) as unknown as Kysely<any>;
    const licensingDb = (await module.relationalDb.createNamespace(
      "vetra-licensing",
    )) as unknown as Kysely<any>;
    // Licensing's pool (Sektar) first, then own plans' pools (phase 3 slice 8).
    const isWarm = createWarmLookup(licensingDb, appsDb);
    const taken = await setUpDeployGate(db, licensingDb, adminsFromEnv(), Date.now());
    if (taken > 0) logger.info(`Deploy gate: ${taken} running environment(s) taken over`);
    const gate = createDeployGate({
      db,
      licensingDb,
      appsDb,
      delegated: delegatedByRenown,
      admins: adminsFromEnv,
      now: Date.now,
      licence: deployLicenceMode(),
    });
    const known = await db.selectFrom("environments").select("id").limit(1).executeTakeFirst();
    const processor = new VetraCloudEnvironmentProcessor(
      db,
      module.dispatch,
      documentView,
      secretsService,
      createAppImageProjectResolver(
        appsDb,
        // Licence-provisioned envs (vetra-licensing) run their App's image too,
        // and so do warm-pool envs (no licence row until claimed).
        licensingDb,
        isWarm,
      ),
      isWarm,
      // Held environments (vetra-apps environment_holds): rendered with no app
      // pod and no ingress, their database and volumes kept.
      (documentId: string) =>
        appsDb
          .selectFrom("environment_holds")
          .select("environment_id")
          .where("environment_id", "=", documentId)
          .executeTakeFirst()
          .then(Boolean),
      gate,
      deployGateMode(),
      missingBackupInCluster(),
      // With an empty table every running environment is about to be read anew,
      // and all their names are taken: by themselves.
      known ? nameTakenInCluster() : null,
    );

    return [
      {
        processor,
        filter: {
          branch: ["main"],
          documentId: ["*"],
          documentType: ["powerhouse/vetra-cloud-environment", "powerhouse/document-drive"],
          scope: ["global"],
        },
      },
    ];
  };
