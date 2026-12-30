import type { IProcessor, IProcessorHostModule, OperationWithContext } from "@powerhousedao/reactor-browser";
import type { IDocumentView } from "@powerhousedao/reactor";
import type { Kysely } from "kysely";
import { markChangesPushed, type VetraCloudEnvironmentAction, type VetraCloudEnvironmentDocument, type VetraCloudEnvironmentState, type VetraCloudAppLink, type BackupSchedule, type VetraCloudManagedBy } from "../../document-models/vetra-cloud-environment/index.js";
import { syncEnvironment, deleteEnvironmentFromGitops, getTenantId } from "./gitops.js";
import { removeEnvironmentRecord, tenantIdOwner } from "./cleanup.js";
import { reactorSnapshotMarkedDeleted } from "../../subgraphs/vetra-cloud-observability/env-existence.js";
import type { DB } from "./schema.js";
import type {
  AppImageProjectResolver,
  HoldLookup,
  WarmPoolLookup,
} from "./app-image-project.js";
import { childLogger } from "document-model";
import { type MissingBackup, STOP_AGAIN_AFTER_MS } from "./backup-guard.js";
import { hasDerivedDocumentId } from "document-model";
import { isDocumentId, type NameTaken } from "./tenant-name.js";
import { environmentHosts, environmentProblems, type HostState, sharedHost } from "./environment-values.js";
import { type DeployGate, type DeployGateMode, RECHECK_AFTER_MS } from "./deploy-gate.js";
import type { SecretsService } from "../../subgraphs/vetra-cloud-secrets/services/secrets-service.js";

const logger = childLogger(["vetra-cloud-environment-processor"]);

/** What has these states serves nothing any more; its hosts are free. */
const GONE = new Set(["ARCHIVED", "DESTROYED", "TERMINATING"]);


export class VetraCloudEnvironmentProcessor implements IProcessor {
  private relationalDb: Kysely<DB>;
  private dispatch: IProcessorHostModule["dispatch"];
  private documentView: IDocumentView;
  /**
   * Optional — null when OPENBAO_ADDR is unset (local dev, tests). When
   * present, gitops sync routes secret env entries through the encrypted
   * tenant_secrets table so they never land in values.yaml plaintext.
   */
  private secretsService: SecretsService | null;
  private resolveAppImageProject: AppImageProjectResolver | null;
  private isWarm: WarmPoolLookup | null;
  private isHeld: HoldLookup | null;
  /** Who may have an environment deployed (deploy-gate.ts); null: anyone (tests). */
  private gate: DeployGate | null;
  private gateMode: DeployGateMode;
  /** Why an environment's database can't go yet (backup-guard.ts); null: not asked. */
  private missingBackup: MissingBackup | null;
  /** Whether something runs under a name already (tenant-name.ts); null: not asked. */
  private nameTaken: NameTaken | null;
  private rechecks = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(
    relationalDb: Kysely<DB>,
    dispatch: IProcessorHostModule["dispatch"],
    documentView: IDocumentView,
    secretsService: SecretsService | null = null,
    resolveAppImageProject: AppImageProjectResolver | null = null,
    isWarm: WarmPoolLookup | null = null,
    isHeld: HoldLookup | null = null,
    gate: DeployGate | null = null,
    gateMode: DeployGateMode = "enforce",
    missingBackup: MissingBackup | null = null,
    nameTaken: NameTaken | null = null,
  ) {
    this.nameTaken = nameTaken;
    this.missingBackup = missingBackup;
    this.gate = gate;
    this.gateMode = gateMode;
    this.isWarm = isWarm;
    this.isHeld = isHeld;
    this.resolveAppImageProject = resolveAppImageProject;
    this.relationalDb = relationalDb;
    this.dispatch = dispatch;
    this.documentView = documentView;
    this.secretsService = secretsService;
  }

  private async dispatchAction(documentId: string, action: VetraCloudEnvironmentAction) {
    try {
      await this.dispatch.execute(documentId, "main", [action]);
      logger.info(`Dispatched ${action.type} for ${documentId}`);
    } catch (err) {
      logger.error(`Failed to dispatch ${action.type} for ${documentId}: ${String(err)}`);
    }
  }

  async onOperations(operations: OperationWithContext[]): Promise<void> {
    if (operations.length === 0) return;

    logger.info(`Received ${operations.length} operations`);

    // Collect deleted document IDs from drive operations
    const deletedIds = new Set<string>();
    for (const { operation, context } of operations) {
      if (context.documentType === "powerhouse/document-drive") {
        const deletedId = await this.handleDriveOperation(operation);
        if (deletedId) deletedIds.add(deletedId);
      }
    }

    // Deduplicate environment operations: only process the last operation per document.
    // Skip documents that were deleted in this same batch to avoid resurrecting them.
    const lastByDocument = new Map<string, OperationWithContext>();
    // Capture the FIRST user-signed signer per document for the legacy createdBy column.
    // We still populate createdBy for historical reference and to seed the owner-backfill
    // in the observability subgraph, but ownership itself is now sourced from state.owner.
    const firstUserSignerByDocument = new Map<string, string>();
    for (const entry of operations) {
      if (entry.context.documentType === "powerhouse/vetra-cloud-environment"
        && !deletedIds.has(entry.context.documentId)) {
        lastByDocument.set(entry.context.documentId, entry);

        if (!firstUserSignerByDocument.has(entry.context.documentId)) {
          const userAddress = extractUserSignerAddress(entry.operation);
          if (userAddress) {
            firstUserSignerByDocument.set(entry.context.documentId, userAddress);
          }
        }
      }
    }

    if (lastByDocument.size > 0) {
      logger.info(
        `Processing ${lastByDocument.size} environment(s) ` +
        `(deduplicated from ${operations.filter((o) => o.context.documentType === "powerhouse/vetra-cloud-environment").length} operations)`,
      );
    }

    // Every operation, not only the last: any may carry the signature.
    if (this.gate && this.gateMode !== "off") {
      for (const { operation, context } of operations) {
        if (!lastByDocument.has(context.documentId)) continue;
        try {
          await this.gate.observe(context.documentId, operation);
        } catch (err) {
          logger.error(`Couldn't check who signed for ${context.documentId}: ${String(err)}`);
        }
      }
    }

    for (const [documentId, { operation, context }] of lastByDocument) {
      let phState = context.resultingState
        ? JSON.parse(context.resultingState) as { global: VetraCloudEnvironmentState }
        : undefined;

      // Fallback: fetch current document state if resultingState is missing
      if (!phState) {
        try {
          const doc = await this.documentView.get<VetraCloudEnvironmentDocument>(documentId);
          phState = doc.state;
          if (phState) {
            logger.info(`Fetched current state for ${documentId} (resultingState was missing)`);
          }
        } catch (err) {
          logger.warn(`Failed to fetch state for ${documentId}: ${String(err)}`);
        }
      }

      if (!phState) {
        logger.warn(`No state available for operation ${operation.index} on ${documentId}`);
        continue;
      }

      const state = phState.global;
      const { owner, label: envLabel, genericSubdomain, customDomain, packages, services, status, autoUpdateChannel, studioInstanceId } = state;
      const label = envLabel ?? documentId;
      const tenantId = genericSubdomain
        ? getTenantId(genericSubdomain, documentId)
        : null;

      logger.info(
        `Processing document ${label} (op ${operation.index}): ` +
        `label=${envLabel ?? "unset"}, status=${status ?? "unset"}, ` +
        `subdomain=${genericSubdomain ?? "unset"}, tenantId=${tenantId ?? "unset"}, ` +
        `owner=${owner ?? "unset"}, ` +
        `services=[${services?.map((s) => `${s.type}:${s.enabled}`).join(", ") ?? ""}], ` +
        `packages=[${(packages?.map((p) => `${p.name}@${p.version}`).join(", ")) ?? ""}]`,
      );

      const refused = await this.refusal(documentId, state);
      if (refused) {
        logger.error(`Refusing environment ${documentId}: ${refused}. Not projected, no gitops sync.`);
        continue;
      }

      // Fail closed on a tenantId collision: another (older) environment
      // document is already deployed as this tenant (same subdomain + same 8-character id
      // prefix; document ids can be chosen client-side). Projecting this one
      // would make it a co-owner of the tenant's env vars and secrets and
      // point its gitops sync at the other environment's namespace.
      // Only a document newly taking the tenantId (no row yet, or a row with
      // another tenantId) is refused; re-projecting a document that already
      // holds it never is, so legacy rows sharing a tenantId keep updating.
      const alreadyHolds = tenantId
        ? !!(await this.relationalDb
            .selectFrom("environments")
            .select("id")
            .where("id", "=", documentId)
            .where("tenantId", "=", tenantId)
            .executeTakeFirst())
        : false;
      if (tenantId && !alreadyHolds) {
        const holder = await tenantIdOwner(this.relationalDb, tenantId, documentId);
        if (holder) {
          logger.error(
            `Refusing environment ${documentId}: tenantId "${tenantId}" is already deployed by environment ${holder}. ` +
              `Not projected, no gitops sync.`,
          );
          continue;
        }
        const taken = await this.isNameTaken(documentId, tenantId);
        if (taken) {
          logger.error(`Refusing environment ${documentId}: ${taken}. Not projected, no gitops sync.`);
          continue;
        }
      }

      // owner mirrors state.owner, refreshed on every upsert (it can change via
      // a SET_OWNER transfer). Normalize to lowercase for consistent matching
      // against the auth context's user address.
      const ownerNormalized = owner ? owner.toLowerCase() : null;

      const row = {
        name: envLabel ?? null,
        subdomain: genericSubdomain ?? null,
        tenantId,
        customDomain: customDomain?.domain ?? null,
        ...hostColumns(state),
        packages: JSON.stringify(packages ?? []),
        services: JSON.stringify(services ?? []),
        status: status ?? null,
        owner: ownerNormalized,
        autoUpdateChannel: autoUpdateChannel ?? null,
        studioInstanceId: studioInstanceId ?? null,
        fusion: state.fusion ? JSON.stringify(state.fusion) : null,
        ...appLinkColumns(state),
        ...orgColumns(state),
        ...backupScheduleColumn(state),
        ...managedByColumn(state),
      };

      // createdBy is INSERT-only — never overwritten by later updates.
      // Pulled from the first user-signed op in this batch for this document.
      // Kept for historical reference and to seed the owner-backfill.
      const createdBy = firstUserSignerByDocument.get(documentId) ?? null;

      logger.info(
        `Upserting environment record for "${label}"` +
          `${createdBy ? ` (createdBy=${createdBy})` : ""}` +
          `${ownerNormalized ? ` (owner=${ownerNormalized})` : ""}`,
      );
      await this.relationalDb
        .insertInto("environments")
        .values({ id: documentId, ...row, createdBy })
        .onConflict((oc) => oc.column("id").doUpdateSet(row))
        .execute();

      // Only sync to git when changes are approved
      if (status === "CHANGES_APPROVED") {
        if (await this.mayDeploy(documentId, label, 0)) {
          await this.deploy(documentId, label, state);
        }
      } else if (status === "STOPPED" || status === "TERMINATING") {
        await this.stop(documentId, label, state);
      } else {
        // No gitops re-render on a bare ownership transfer (warm-pool claim).
        // ADMINS — the only owner-gated value that remained after the network
        // lock was removed — is now delivered through the tenant Secret in the
        // claim's batched write (one Reloader bounce), so the slow ~30s
        // owner-change gitops rollout is gone. A real config change still
        // renders via the CHANGES_APPROVED path above.
        logger.info(`Skipping gitops sync for "${label}" (status: ${status})`);
      }
    }
  }

  /**
   * Whether the document has the id that follows from its header. An
   * environment Vetra deployed keeps running whatever its id: until autumn 2026
   * they were random ones.
   */
  private async hasItsOwnId(documentId: string): Promise<boolean> {
    const deployed = await this.relationalDb
      .selectFrom("environments")
      .select("id")
      .where("id", "=", documentId)
      .where("deployedAt", "is not", null)
      .executeTakeFirst();
    if (deployed) return true;
    const { header } = await this.documentView.get<VetraCloudEnvironmentDocument>(documentId);
    return header.id === documentId && hasDerivedDocumentId(header);
  }

  /**
   * Why a document isn't taken over as it is, or null: a value in a form that
   * nothing here is made for, or a host name that another environment has.
   * Its row and what runs stay as they were.
   */
  private async refusal(documentId: string, state: VetraCloudEnvironmentState): Promise<string | null> {
    const problems = environmentProblems(state);
    if (problems.length > 0) return `it has values it can't have (${problems.slice(0, 10).join(", ")})`;
    const rows = await this.relationalDb
      .selectFrom("environments")
      .select(["id", "subdomain", "customDomain", "customDomainEnabled", "services", "status", "deployedAt"])
      .where((eb) => eb.or([eb("deployedAt", "is not", null), eb("id", "=", documentId)]))
      .execute();
    const known = rows
      .filter((r) => !GONE.has(r.status ?? ""))
      .map((r) => ({
        id: r.id,
        deployed: !!r.deployedAt,
        state: {
          genericSubdomain: r.subdomain,
          customDomain: { enabled: !!r.customDomainEnabled, domain: r.customDomain, dnsRecords: [] },
          services: (typeof r.services === "string" ? JSON.parse(r.services) : (r.services ?? [])) as HostState["services"],
        },
      }));
    const host = sharedHost(state, known.filter((k) => k.id !== documentId));
    if (!host) return null;
    // Two that shared one before both go on; only taking one anew is refused.
    const own = known.find((k) => k.id === documentId);
    return own?.deployed && environmentHosts(own.state).includes(host) ? null : `another environment serves ${host}`;
  }

  /** Why a new environment can't have this name, or null. */
  private async isNameTaken(documentId: string, tenantId: string): Promise<string | null> {
    if (!isDocumentId(documentId)) return "no document gets such an id";
    if (!this.nameTaken) return null;
    try {
      if (!(await this.hasItsOwnId(documentId))) return "its maker chose its id";
      return (await this.nameTaken(tenantId)) ? `something runs as "${tenantId}" already` : null;
    } catch (err) {
      // Unknown isn't free. Its next operation asks again.
      return `couldn't check whether "${tenantId}" is free: ${String(err)}`;
    }
  }

  /**
   * Whether an approved environment may be deployed. Without a reason nothing
   * is rendered, and it is looked at again a few times: Vetra's own code may
   * write its row only after it approved the environment.
   */
  private async mayDeploy(documentId: string, label: string, attempt: number): Promise<boolean> {
    if (!this.gate || this.gateMode === "off") return true;
    let reason: string | null = null;
    try {
      reason = await this.gate.reason(documentId);
    } catch (err) {
      // Unknown isn't yes. The next look may be able to tell.
      logger.error(`Couldn't check who may deploy "${label}" (${documentId}): ${String(err)}`);
    }
    if (reason) {
      this.forget(documentId);
      return true;
    }
    if (this.gateMode === "report") {
      logger.warn(`Would refuse to deploy "${label}" (${documentId}): nobody with a licence asked for it`);
      return true;
    }
    this.forget(documentId);
    const delay = RECHECK_AFTER_MS[attempt];
    if (delay === undefined) {
      logger.error(
        `Refusing to deploy "${label}" (${documentId}): no one with a licence signed for it, and Vetra didn't make it.`,
      );
      return false;
    }
    const timer = setTimeout(() => {
      this.rechecks.delete(documentId);
      void this.recheck(documentId, attempt + 1);
    }, delay);
    timer.unref?.();
    this.rechecks.set(documentId, timer);
    return false;
  }

  /**
   * Re-render so the chart sees global.disabled=true: workload, ingress and
   * database go, the other volumes and the database's backup stay. No
   * MARK_CHANGES_PUSHED dance: neither STOPPED (housekeeping sleep) nor
   * TERMINATING is a deploy. Waking flips the env back to CHANGES_APPROVED,
   * which re-enables it through the normal deploy pipeline.
   */
  private async stop(documentId: string, label: string, state: VetraCloudEnvironmentState): Promise<void> {
    this.forget(documentId);
    if (this.missingBackup && state.genericSubdomain) {
      const missing = await this.missingBackup(getTenantId(state.genericSubdomain, documentId)).catch(
        (err: unknown) => `its backup couldn't be checked: ${String(err)}`,
      );
      if (missing) {
        logger.error(`Not stopping "${label}" (${documentId}) yet, its data would be lost: ${missing}`);
        const timer = setTimeout(() => void this.stopAgain(documentId), STOP_AGAIN_AFTER_MS);
        timer.unref?.();
        this.rechecks.set(documentId, timer);
        return;
      }
    }
    logger.info(`Triggering gitops sync for "${label}" (${state.status} → disabled)`);
    try {
      await syncEnvironment(
        this.relationalDb,
        state,
        documentId,
        this.secretsService,
        this.resolveAppImageProject,
        this.isWarm,
        this.isHeld,
      );
      logger.info(`Gitops stop sync completed for "${label}"`);
    } catch (error) {
      logger.error(`Gitops stop sync failed for "${label}": ${String(error)}`);
    }
  }

  private async stopAgain(documentId: string): Promise<void> {
    this.forget(documentId);
    try {
      const doc = await this.documentView.get<VetraCloudEnvironmentDocument>(documentId);
      const state = doc?.state?.global;
      if (state?.status !== "STOPPED" && state?.status !== "TERMINATING") return;
      await this.stop(documentId, state.label ?? documentId, state);
    } catch (err) {
      logger.error(`Couldn't look at ${documentId} again: ${String(err)}`);
    }
  }

  private forget(documentId: string): void {
    clearTimeout(this.rechecks.get(documentId));
    this.rechecks.delete(documentId);
  }

  private async recheck(documentId: string, attempt: number): Promise<void> {
    try {
      const doc = await this.documentView.get<VetraCloudEnvironmentDocument>(documentId);
      const state = doc?.state?.global;
      if (state?.status !== "CHANGES_APPROVED") return;
      const label = state.label ?? documentId;
      // It may have changed since; only what was taken over then is deployed.
      const row = await this.relationalDb
        .selectFrom("environments")
        .select("tenantId")
        .where("id", "=", documentId)
        .executeTakeFirst();
      const tenantId = state.genericSubdomain ? getTenantId(state.genericSubdomain, documentId) : null;
      const refused = !row || row.tenantId !== tenantId ? "it wasn't taken over" : await this.refusal(documentId, state);
      if (refused) {
        logger.error(`Refusing to deploy ${documentId}: ${refused}.`);
        return;
      }
      if (await this.mayDeploy(documentId, label, attempt)) await this.deploy(documentId, label, state);
    } catch (err) {
      logger.error(`Couldn't look at ${documentId} again: ${String(err)}`);
    }
  }

  private async deploy(documentId: string, label: string, state: VetraCloudEnvironmentState): Promise<void> {
    logger.info(`Triggering gitops sync for "${label}"`);
    try {
      await syncEnvironment(
        this.relationalDb,
        state,
        documentId,
        this.secretsService,
        this.resolveAppImageProject,
        this.isWarm,
        this.isHeld,
      );
      logger.info(`Gitops sync completed for "${label}"`);
      await this.relationalDb
        .updateTable("environments")
        .set({ deployedAt: new Date() })
        .where("id", "=", documentId)
        .where("deployedAt", "is", null)
        .execute();

      // Re-check status before dispatching to avoid duplicate transitions
      // when multiple processor instances process the same document
      const freshDoc = await this.documentView.get<VetraCloudEnvironmentDocument>(documentId);
      const freshStatus = freshDoc?.state?.global?.status;
      if (freshStatus !== "CHANGES_APPROVED") {
        logger.info(`Skipping MARK_CHANGES_PUSHED for "${label}" — status already changed to ${freshStatus}`);
      } else {
        await this.dispatchAction(documentId, markChangesPushed({}));
      }
    } catch (error) {
      logger.error(`Gitops sync failed for "${label}": ${String(error)}`);
    }
  }

  /**
   * Handle a drive-level operation. Returns the deleted document ID if a
   * DELETE_NODE was processed, so the caller can skip syncing it.
   */
  private async handleDriveOperation(operation: OperationWithContext["operation"]): Promise<string | undefined> {
    if (operation.action.type !== "DELETE_NODE") return undefined;
    // A refused DELETE_NODE removed nothing.
    if (operation.error) return undefined;

    const input = operation.action.input as { id?: string } | undefined;
    const deletedNodeId = input?.id;
    if (!deletedNodeId) return undefined;

    // A DELETE_NODE only proves a node left some drive: any drive's writer can
    // name any document id. So the document itself has to be deleted. When that
    // isn't recorded yet, studio-pool's reactor `Deleted` subscription cleans up;
    // the tenant's env vars and secrets are always left to it.
    if (!(await this.isDeleted(deletedNodeId))) return undefined;
    const removed = await removeEnvironmentRecord(this.relationalDb, deletedNodeId);

    if (!removed) return deletedNodeId;

    const label = removed.name ?? deletedNodeId;
    logger.info(`Deleting environment record for "${label}"`);

    // Clean up gitops tenant directory
    if (removed.subdomain) {
      const tenantId = getTenantId(removed.subdomain, deletedNodeId);
      logger.info(`Removing gitops tenant "${tenantId}" for deleted environment "${label}"`);
      try {
        await deleteEnvironmentFromGitops(tenantId);
        logger.info(`Gitops cleanup completed for "${label}"`);
      } catch (error) {
        logger.error(`Gitops cleanup failed for "${label}": ${String(error)}`);
      }
    }

    return deletedNodeId;
  }

  /** Whether the reactor recorded the document's deletion; not knowing is no. */
  private async isDeleted(documentId: string): Promise<boolean> {
    try {
      return await reactorSnapshotMarkedDeleted(this.relationalDb, documentId);
    } catch (err) {
      logger.error(`Couldn't tell whether ${documentId} is deleted: ${String(err)}`);
      return false;
    }
  }

  async onDisconnect() {
    for (const id of [...this.rechecks.keys()]) this.forget(id);
  }
}

/**
 * Extract a user's EthereumAddress from a signed action's signer context.
 * Returns null for unsigned actions, or for actions signed by system identities
 * (e.g. switchboard) where there is no human user.
 *
 * The returned address is lowercased to match the convention used by
 * reactor-api's AuthService when comparing against the configured ADMINS list.
 */
function extractUserSignerAddress(
  operation: OperationWithContext["operation"],
): string | null {
  const signer = operation.action?.context?.signer;
  if (!signer) return null;

  const userAddress = signer.user?.address;
  if (!userAddress) return null;

  // System actions have an empty user address (only an app signer);
  // we only want human creators here.
  if (typeof userAddress !== "string" || userAddress.length === 0) return null;

  return userAddress.toLowerCase();
}

/** Read-model columns mirroring the system-only App link (state.app). */
export function appLinkColumns(state: {
  app?: VetraCloudAppLink | null;
}): { appId: string | null; appRole: string | null; prNumber: number | null } {
  const app = state.app ?? null;
  return {
    appId: app?.appId ?? null,
    appRole: app?.role ?? null,
    prNumber: app?.prNumber ?? null,
  };
}

/**
 * Read-model column mirroring `state.backupSchedule` as JSON. Read by the
 * observability subgraph's backup scheduler; NULL means the platform default.
 */
export function backupScheduleColumn(state: {
  backupSchedule?: BackupSchedule | null;
}): { backupSchedule: string | null } {
  const schedule = state.backupSchedule ?? null;
  return { backupSchedule: schedule ? JSON.stringify(schedule) : null };
}

/**
 * Read-model column mirroring the system-only `state.managedBy` as JSON. Read
 * by myEnvironments; NULL for an environment no licence template manages.
 */
export function managedByColumn(state: {
  managedBy?: VetraCloudManagedBy | null;
}): { managedBy: string | null } {
  const managed = state.managedBy ?? null;
  return { managedBy: managed ? JSON.stringify(managed) : null };
}

/** Columns the public host lookup reads to rebuild an env's generated hosts. */
export function hostColumns(state: {
  genericBaseDomain?: string | null;
  apexService?: string | null;
  customDomain?: { enabled?: boolean | null } | null;
}): {
  genericBaseDomain: string | null;
  apexService: string | null;
  customDomainEnabled: boolean;
} {
  return {
    genericBaseDomain: state.genericBaseDomain ?? null,
    apexService: state.apexService ?? null,
    customDomainEnabled: state.customDomain?.enabled === true,
  };
}

/** Read-model columns mirroring organisation ownership. */
export function orgColumns(state: {
  ownerOrgId?: string | null;
  orgOperators?: readonly string[] | null;
}): { ownerOrgId: string | null; orgOperators: string } {
  return {
    ownerOrgId: state.ownerOrgId ?? null,
    orgOperators: JSON.stringify(state.orgOperators ?? []),
  };
}
