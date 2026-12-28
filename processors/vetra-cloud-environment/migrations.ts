import type { Kysely } from "kysely";

export async function up(db: Kysely<any>): Promise<void> {
  await db.schema
    .createTable("environments")
    .addColumn("id", "varchar(255)")
    .addColumn("name", "varchar(255)")
    .addColumn("subdomain", "varchar(255)")
    .addColumn("tenantId", "varchar(255)")
    .addColumn("customDomain", "varchar(255)")
    .addColumn("packages", "text")
    .addColumn("services", "text")
    .addColumn("status", "varchar(50)")
    .addColumn("deployingSince", "varchar(255)")
    .addColumn("createdBy", "varchar(255)")
    .addPrimaryKeyConstraint("environments_pkey", ["id"])
    .ifNotExists()
    .execute();

  // Migrate from old schema: add columns that may not exist yet
  for (const column of ["subdomain", "tenantId", "customDomain"] as const) {
    try {
      await db.schema
        .alterTable("environments")
        .addColumn(column, "varchar(255)")
        .execute();
    } catch {
      // Column already exists — expected for fresh installs
    }
  }

  // Drop legacy "domain" column if present
  try {
    await db.schema
      .alterTable("environments")
      .dropColumn("domain")
      .execute();
  } catch {
    // Column doesn't exist — expected for fresh installs
  }

  // Add deployingSince column for tracking deployment grace period
  try {
    await db.schema
      .alterTable("environments")
      .addColumn("deployingSince", "varchar(255)")
      .execute();
  } catch {
    // Column already exists — expected for fresh installs
  }

  // Add createdBy column for per-user environment scoping
  // Stores the lowercased EthereumAddress of the user who first signed
  // an action on this document (captured by the processor on first insert).
  try {
    await db.schema
      .alterTable("environments")
      .addColumn("createdBy", "varchar(255)")
      .execute();
  } catch {
    // Column already exists — expected for fresh installs
  }

  // Add owner column — mirrors document state's `owner` field.
  // Populated by the processor from state.owner on each upsert.
  // Used by the `myEnvironments` subgraph resolver for per-user scoping.
  try {
    await db.schema
      .alterTable("environments")
      .addColumn("owner", "varchar(255)")
      .execute();
  } catch {
    // Column already exists — expected for fresh installs
  }

  // Add autoUpdateChannel column — mirrors state's `autoUpdateChannel`.
  // Read by the observability subgraph's notifyNewImageRelease mutation
  // to find envs subscribed to a given release channel.
  try {
    await db.schema
      .alterTable("environments")
      .addColumn("autoUpdateChannel", "varchar(32)")
      .execute();
  } catch {
    // Column already exists — expected for fresh installs
  }

  // Add studioInstanceId column — mirrors state's `studioInstanceId`, the
  // document id of the Vetra Studio that deployed a package into this env.
  // Read by the observability subgraph's myEnvironments resolver to group
  // environments under the studio that produced them.
  try {
    await db.schema
      .alterTable("environments")
      .addColumn("studioInstanceId", "varchar(255)")
      .execute();
  } catch {
    // Column already exists — expected for fresh installs
  }

  // backupSchedule column — JSON mirror of state's `backupSchedule`, read by
  // the observability subgraph's backup scheduler. NULL = platform default.
  try {
    await db.schema
      .alterTable("environments")
      .addColumn("backupSchedule", "text")
      .execute();
  } catch {
    // Column already exists — expected for fresh installs
  }

  // managedBy column — JSON mirror of state's `managedBy` (the licence
  // template managing a holder's environment), read by myEnvironments.
  try {
    await db.schema
      .alterTable("environments")
      .addColumn("managedBy", "text")
      .execute();
  } catch {
    // Column already exists — expected for fresh installs
  }

  // Warm-pool columns (added 2026-06-15) — see
  // docs/superpowers/specs/2026-06-15-warm-pool-vetra-studio-design.md.
  // Written by the studio-pool-keeper service and the claim subgraph.
  for (const column of [
    "poolState",
    "claimedBy",
    "claimedAt",
    "pinnedVersion",
  ] as const) {
    try {
      await db.schema
        .alterTable("environments")
        .addColumn(column, "varchar(255)")
        .execute();
    } catch {
      // Column already exists — expected for fresh installs
    }
  }

  // Add fusion column — JSON mirror of state's `fusion` config, read by the
  // observability subgraph's FUSION auto-update poller.
  try {
    await db.schema
      .alterTable("environments")
      .addColumn("fusion", "text")
      .execute();
  } catch {
    // Column already exists
  }

  // Vetra Apps link (state.app) — lets myEnvironments / the vetra-apps
  // subgraph tell standalone envs from App production/preview envs.
  for (const [column, type] of [
    ["appId", "varchar(255)"],
    ["appRole", "varchar(32)"],
    ["prNumber", "integer"],
  ] as const) {
    try {
      await db.schema.alterTable("environments").addColumn(column, type).execute();
    } catch {
      // Column already exists
    }
  }

  // Renown organisation ownership (state.ownerOrgId / state.orgOperators).
  for (const [column, type] of [
    ["ownerOrgId", "varchar(255)"],
    ["orgOperators", "text"],
  ] as const) {
    try {
      await db.schema.alterTable("environments").addColumn(column, type).execute();
    } catch {
      // Column already exists
    }
  }
  await db.schema
    .createIndex("environments_owner_org_idx")
    .on("environments")
    .column("ownerOrgId")
    .ifNotExists()
    .execute();

  // Fast claim selection: index only the rows the atomic claim query scans.
  try {
    await db.schema
      .createIndex("environments_pool_available_idx")
      .on("environments")
      .column("poolState")
      .where("poolState", "=", "AVAILABLE")
      .ifNotExists()
      .execute();
  } catch {
    // Index already exists or partial-index syntax unsupported on this backend
  }

  // Public host lookup (vetraEnvironmentHostKnown, observability subgraph):
  // an env's generated hosts need its base domain (state.genericBaseDomain,
  // NULL = vetra.io), the service pinned to the apex (state.apexService) and
  // whether the custom domain is on (state.customDomain.enabled: a service at
  // the apex of an enabled custom domain has no generated host). Rows
  // projected before these columns existed read as NULL until their next
  // projection: the default base domain, no pinned apex, no custom domain.
  for (const [column, type] of [
    ["genericBaseDomain", "varchar(255)"],
    ["apexService", "varchar(255)"],
    ["customDomainEnabled", "boolean"],
  ] as const) {
    try {
      await db.schema
        .alterTable("environments")
        .addColumn(column, type)
        .execute();
    } catch {
      // Column already exists
    }
  }
  await db.schema
    .createIndex("environments_subdomain_idx")
    .on("environments")
    .column("subdomain")
    .ifNotExists()
    .execute();

  // Environments from before the column count as deployed, drafts don't. Only
  // when it is added: later the processor alone says so.
  let added = true;
  try {
    await db.schema.alterTable("environments").addColumn("deployedAt", "timestamptz").execute();
  } catch {
    added = false; // Column already exists
  }
  if (added) {
    await db
      .updateTable("environments")
      .set({ deployedAt: new Date() })
      .where("status", "!=", "DRAFT")
      .execute();
  }

  // UDP ports of the voice servers (livekit-ports.ts). Not derived from
  // documents: emptied, running environments would get other ports.
  await db.schema
    .createTable("livekit_ports")
    .addColumn("tenantId", "varchar(255)", (col) => col.primaryKey())
    .addColumn("port", "integer", (col) => col.notNull().unique())
    .ifNotExists()
    .execute();

  // Backup folders of the tenants' databases (backup-folders.ts). Not derived
  // from documents either.
  await db.schema
    .createTable("database_backup_folders")
    .addColumn("tenantId", "varchar(255)", (col) => col.primaryKey())
    .addColumn("folder", "varchar(255)")
    .addColumn("hasDatabase", "boolean", (col) => col.notNull())
    .ifNotExists()
    .execute();

  // CLINT agents now expose endpoints via pull (see
  // docs/superpowers/specs/2026-05-01-clint-endpoints-pull-design.md).
  // Drop the legacy token table if a previous version created it.
  try {
    await db.schema.dropTable("clint_announce_tokens").execute();
  } catch {
    // Table doesn't exist — fresh installs and post-drop no-ops.
  }
}

export async function down(db: Kysely<any>): Promise<void> {
  await db.schema.dropTable("database_backup_folders").execute();
  await db.schema.dropTable("livekit_ports").execute();
  await db.schema.dropTable("environments").execute();
}
