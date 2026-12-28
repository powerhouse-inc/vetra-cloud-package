export interface Environments {
  id: string;
  name: string | null;
  subdomain: string | null;
  tenantId: string | null;
  customDomain: string | null;
  /** state.genericBaseDomain; NULL = the default, vetra.io. */
  genericBaseDomain: string | null;
  /** state.apexService: the service type pinned to the apex, else NULL. */
  apexService: string | null;
  /** state.customDomain.enabled; NULL = not projected since the column was added. */
  customDomainEnabled: boolean | null;
  packages: string | null;
  services: string | null;
  status: string | null;
  /**
   * When Vetra first deployed it; NULL for one it never did. The status can't
   * tell: whoever makes the document chooses the state it starts with. What
   * the cluster has under its name is shown only to the owner of one with it.
   */
  deployedAt: Date | null;
  deployingSince: string | null;
  /** EthereumAddress (lowercased) of the user who first signed an action on this document. */
  createdBy: string | null;
  /**
   * EthereumAddress (lowercased) read from document state's `owner` field.
   * Set when the user (or backfill) dispatches SET_OWNER on the document.
   * Used by `myEnvironments` resolver to scope listings per-user.
   */
  owner: string | null;
  /** Renown organisation id owning this env (state.ownerOrgId), else NULL. */
  ownerOrgId: string | null;
  /** JSON array of lowercased addresses allowed to sign (state.orgOperators). */
  orgOperators: string | null;
  /**
   * Release channel the environment is subscribed to for auto-updates
   * (DEV, STAGING, LATEST, or null for off). Mirrors doc state's
   * `autoUpdateChannel`. The observability subgraph's
   * `notifyNewImageRelease` mutation reads this column to find the envs
   * that should receive a new image tag when a release lands.
   */
  autoUpdateChannel: string | null;
  /**
   * Document id of the Vetra Studio that produced this environment (deployed
   * a package into it). Mirrors doc state's `studioInstanceId`. NULL = the
   * studio itself, or an environment created directly by the user. Read by the
   * observability subgraph's `myEnvironments` resolver to group environments
   * under their studio.
   */
  studioInstanceId: string | null;
  /**
   * JSON of doc state's `backupSchedule` ({ enabled, cadence, retention }).
   * NULL = no schedule set; the observability backup scheduler applies its
   * default (daily, keep 7).
   */
  backupSchedule: string | null;
  /**
   * JSON of doc state's `fusion` ({ image, env, autoUpdate, autoUpdateTagPattern })
   * or NULL. Read by the observability subgraph's FUSION auto-update poller.
   */
  fusion: string | null;
  /** Vetra App id when the env is linked to an App (state.app), else NULL. */
  appId: string | null;
  /** PRODUCTION | PREVIEW for App-linked envs, else NULL. */
  appRole: string | null;
  /** PR number of a PREVIEW env, else NULL. */
  prNumber: number | null;
  /**
   * JSON of doc state's `managedBy` ({ appId, templateId, rootLicenseId,
   * services }): the licence template that manages a holder's environment.
   * NULL for every other environment.
   */
  managedBy: string | null;
  /**
   * Warm-pool tracking (NULL for ordinary, non-pool environments).
   * Written by the studio-pool-keeper service and the claim subgraph.
   * WARMING | AVAILABLE | CLAIMED | FAILED.
   */
  poolState: string | null;
  /** Lowercased EthereumAddress of the caller who claimed this warm env. */
  claimedBy: string | null;
  /** ISO timestamp when the env was claimed. */
  claimedAt: string | null;
  /** vetra-cli version the warm env was built with (for version-drift recycling). */
  pinnedVersion: string | null;
}

/** The UDP port of a tenant's voice server; see livekit-ports.ts. */
export interface LivekitPorts {
  tenantId: string;
  port: number;
}

/** Where a tenant's database is backed up; see backup-folders.ts. */
export interface DatabaseBackupFolders {
  tenantId: string;
  /** NULL: the usual one, named after the database. */
  folder: string | null;
  /** Whether it was last deployed with a database. */
  hasDatabase: boolean;
}

export interface DB {
  environments: Environments;
  livekit_ports: LivekitPorts;
  database_backup_folders: DatabaseBackupFolders;
}
