import { gql } from "graphql-tag";
import type { DocumentNode } from "graphql";

export const schema: DocumentNode = gql`
  type Query {
    environmentStatus(tenantId: String!): EnvironmentStatus
    environmentPods(tenantId: String!): [Pod!]!
    environmentEvents(tenantId: String!, limit: Int): [KubeEvent!]!
    cpuUsage(tenantId: String!, range: MetricRange): [MetricSeries!]!
    memoryUsage(tenantId: String!, range: MetricRange): [MetricSeries!]!
    podRestartRate(tenantId: String!, range: MetricRange): [MetricSeries!]!
    httpRequestRate(tenantId: String!, range: MetricRange): [MetricSeries!]!
    httpLatency(tenantId: String!, range: MetricRange): [MetricSeries!]!
    """
    Tail recent logs for an environment. Either filter by a managed
    \`service\` (CONNECT/SWITCHBOARD) or by an \`agent\` prefix; the two are
    mutually exclusive — passing both raises a validation error. Without
    either, returns env-wide logs.

    For \`agent\`, the resolver looks up pods labelled
    \`clint.vetra.io/agent=<prefix>\` from the \`environment_pods\` cache and
    builds a Loki \`pod=~\` matcher from their names. Returns an empty list
    if no matching pods are known yet.
    """
    logs(
      tenantId: String!
      service: TenantService
      agent: String
      since: MetricRange
      limit: Int
    ): [LogEntry!]!
    errorLogs(tenantId: String!, since: MetricRange, limit: Int): [LogEntry!]!

    """
    Returns environments scoped to the calling user.
    - Without a verified Renown bearer token: returns an empty list.
    - With scope=MINE (default): personal environments (no organisation) owned by the caller, plus unclaimed ones.
    - With scope=ALL: requires admin status; returns all environments.
    - With scope=ORG: environments of organisation \`orgId\`; active members (and admins) only.
    """
    myEnvironments(
      scope: ListScope = MINE
      "Required with scope ORG"
      orgId: String
    ): [VetraCloudEnvironmentSummary!]!

    """
    Per package name, how many environments currently have it installed
    (environments that are DESTROYED, ARCHIVED or TERMINATING are left out).
    Public: aggregates only, no environment ids, owners or names.
    Sorted by environments descending, then packageName.
    """
    packageInstallCounts: [PackageInstallCount!]!

    """
    Public: whether \`host\` is a generated host of a live Vetra environment
    (\`<subdomain>.<base>\` or \`<subdomain>-<prefix>.<base>\`, as rendered for
    its enabled Switchboard, Connect, FUSION app and CLINT agents). Lowercased,
    one trailing dot and a port are ignored. Custom-domain hosts answer false:
    nothing proves a typed custom domain routes to Vetra. Answers only the
    boolean; malformed or unknown hosts answer false, never an error.
    """
    vetraEnvironmentHostKnown(host: String!): Boolean!

    """Studio products owned or just-claimed by the caller, fully resolved."""
    myStudioProducts: [StudioProduct!]!

    """
    Returns identity info for the caller — used by the UI to decide whether to
    show the admin-only "All" toggle.
    """
    viewer: Viewer!

    """
    Latest known release tag for an (channel, image) pair. Returns null
    if nothing has been recorded yet for that combination (no releases
    since the subgraph started listening).
    """
    latestRelease(channel: AutoUpdateChannel!, image: TenantService!): ReleaseIndexEntry

    """
    Append-only release history for one environment: every
    SET_SERVICE_VERSION dispatched by the subgraph itself (automatic,
    manual, or rollback). Newest first, capped by limit (default 20).
    """
    environmentReleaseHistory(documentId: String!, limit: Int): [ReleaseHistoryEntry!]!

    """
    Endpoints currently announced by clint agents in this environment.
    Sourced from the most recent announcement per (documentId, prefix).
    Returns an empty list if no agent has announced yet (e.g. CLINT
    services still PROVISIONING, or the package's manifest has
    serviceAnnouncement: false).
    """
    clintRuntimeEndpointsByEnv(
      documentId: String!
    ): [ClintRuntimeEndpointsForPrefix!]!

    """
    On-demand pg_dump exports of the env's Postgres, newest first
    (capped at 20). Personal envs: owner only. Organisation envs: an
    OWNER or ADMIN of the owning organisation. No platform-admin bypass.
    Kept per source by count (manual 5, scheduled per schedule, safety 3),
    at most 30 days;
    \`downloadUrl\` is a 15-min presigned URL minted on every read,
    only present when status=READY and the file hasn't expired.
    """
    environmentDumps(tenantId: String!): [DatabaseDump!]!

    """
    The env's most recent database restores (newest first, up to 10).
    Same access rule as environmentDumps.
    """
    environmentRestores(tenantId: String!): [DatabaseRestore!]!
  }

  """Grouping of runtime-announced endpoints under a single agent (= service prefix)."""
  type ClintRuntimeEndpointsForPrefix {
    prefix: String!
    endpoints: [ClintRuntimeEndpoint!]!
  }

  enum AutoUpdateChannel { DEV, STAGING, LATEST }
  enum ReleaseTrigger { AUTO, MANUAL, ROLLBACK }

  type ReleaseIndexEntry {
    channel: AutoUpdateChannel!
    image: TenantService!
    tag: String!
    publishedAt: String!
    releaseUrl: String
  }

  type ReleaseHistoryEntry {
    documentId: String!
    tenantId: String
    service: TenantService!
    fromTag: String
    toTag: String!
    trigger: ReleaseTrigger!
    channel: AutoUpdateChannel
    at: String!
    releaseUrl: String
  }

  type Mutation {
    """
    Called by vetra.io before signed actions on an environment: refreshes
    the caller's operator entry (publishers) or read grant (members) from
    Renown and answers their access. The sync work is rate-limited per
    caller and environment (successful syncs only); the access answer is
    always fresh, and canOperate is true only once the caller is an operator
    of the document (a sync that could not run answers false for newcomers).
    """
    syncEnvironmentOrg(environmentId: String!): EnvironmentOrgAccess!

    """
    Hand a personal, non-app environment to a Renown organisation. Caller:
    the environment's personal owner (no admin bypass), who must be a
    PUBLISHER or above in the organisation. One-way: an organisation
    environment is refused (ALREADY_ORG_OWNED); app environments follow
    their app (APP_ENVIRONMENT); released environments (TERMINATING,
    DESTROYED, ARCHIVED) are refused (ENV_NOT_ACTIVE).
    """
    setEnvironmentOrg(environmentId: String!, orgId: String!): EnvironmentOrgAccess!

    """
    Set (or clear) the custom domain on an environment. Enforces global
    uniqueness across live environments and optionally pins one service to
    the apex of the custom domain (Connect served at admin.vetra.io rather
    than connect.admin.vetra.io).

    Caller must be the environment's owner (personal), a covering
    publisher of its organisation (org-owned) or an admin. Uniqueness is
    checked against environments whose status is not in
    {TERMINATING, DESTROYED, ARCHIVED}. Raises DOMAIN_TAKEN if another
    live environment already claims the same host.
    """
    setCustomDomain(
      documentId: String!
      enabled: Boolean!
      domain: String
      apexService: TenantService
    ): VetraCloudEnvironmentSummary!

    """
    Receiver for the powerhouse monorepo's docker-publish workflow.
    When a new connect/switchboard image is published on a release channel
    (dev, staging, latest), the workflow calls this mutation with the tag
    and channel; the subgraph maps channel → custom domain and, for each
    matching live environment, dispatches SET_SERVICE_VERSION on every
    enabled service named in images, then APPROVE_CHANGES so the
    processor syncs the new tag to gitops.

    Channel→domain mapping is driven by the CLOUD_AUTO_UPDATE_CHANNELS
    env var on switchboard (comma-separated channel:domain pairs).
    Default: dev:admin-dev.vetra.io,staging:admin.vetra.io

    The provided secret is compared against CLOUD_AUTO_UPDATE_SECRET;
    mismatch returns UNAUTHORIZED.
    """
    notifyNewImageRelease(input: NotifyNewImageReleaseInput!): NotifyNewImageReleaseResult!

    """
    Immediately bump one environment's enabled services to the latest
    known tag on its subscribed channel. Owner, covering org publisher, or admin. Raises
    NO_CHANNEL if the env has no autoUpdateChannel set, and
    NO_RELEASE_KNOWN if the subgraph has never seen a release on that
    channel for any of the enabled services. Returns the same shape as
    notifyNewImageRelease for a single env.
    """
    updateEnvironmentToLatest(documentId: String!): NotifyNewImageReleaseResult!

    """
    Revert an environment's enabled services to the previous tag
    recorded in release_history. Owner, covering org publisher, or admin. Raises NO_PRIOR_RELEASE if
    there's no history to roll back to for any enabled service.
    """
    rollbackEnvironmentRelease(documentId: String!): NotifyNewImageReleaseResult!

    """
    Personal envs: owner only. Organisation envs: an OWNER or ADMIN of
    the owning organisation (publishers are refused). No platform-admin
    bypass. Creates a new on-demand pg_dump export. Returns the
    new dump in PENDING. Caller polls environmentDumps to observe
    state transitions. Raises DUMP_IN_PROGRESS if a previous dump is
    still PENDING or RUNNING.
    """
    requestEnvironmentDump(tenantId: String!): DatabaseDump!

    """
    Personal envs: owner only. Organisation envs: an OWNER or ADMIN of
    the owning organisation. No platform-admin bypass. Cancels an in-flight (PENDING or RUNNING) dump:
    deletes its k8s Job (best-effort) and marks the row FAILED with
    'Cancelled by user'. No-op for terminal rows (READY/FAILED) —
    returns them unchanged. Raises ENV_NOT_FOUND if the dump's tenant
    has no env, FORBIDDEN for anyone else, DUMP_NOT_FOUND if the id
    doesn't exist.
    """
    cancelEnvironmentDump(dumpId: ID!): DatabaseDump!

    """
    Restore a READY dump into the environment it was taken from. Takes a
    PRE_RESTORE safety dump first, then stops the Switchboard, replaces
    the whole database in one transaction and starts it again. Poll
    environmentRestores for progress. Raises DUMP_NOT_FOUND,
    UNAUTHENTICATED, FORBIDDEN, ENV_NOT_READY, DUMP_NOT_READY,
    DUMP_EXPIRED, RESTORE_IN_PROGRESS or DUMP_IN_PROGRESS.
    """
    restoreEnvironmentDump(dumpId: ID!): DatabaseRestore!

    """
    Owner, covering org publisher, or admin. Trigger a rolling restart of one of an environment's
    Deployments by stamping the standard rollout-restart annotation on its
    pod template. 'service' selects CONNECT/SWITCHBOARD; for CLINT pass the
    agent's 'agentPrefix' to disambiguate (each agent is its own
    Deployment). The target Deployment is located by its chart labels, so
    this is robust to k8s name truncation.

    Raises UNAUTHENTICATED, FORBIDDEN, ENV_NOT_FOUND, AMBIGUOUS_SERVICE
    (CLINT without a prefix, or >1 matching Deployment), DEPLOYMENT_NOT_FOUND,
    and RESTART_NOT_CONFIGURED (cluster client unavailable).
    """
    restartEnvironmentService(
      tenantId: String!
      service: TenantService!
      agentPrefix: String
    ): RestartEnvironmentServiceResult!

    """
    Owner, covering org publisher, or admin. Set the package registry an environment installs from:
    https://registry.vetra.io (production) or https://registry.dev.vetra.io
    (testing). A deployed environment is redeployed so the change reaches the
    tenant; a slept one picks it up on wake, a DRAFT or CHANGES_PENDING one on
    its owner's next deploy (approving would ship the owner's other edits).

    Raises UNAUTHENTICATED, FORBIDDEN, ENV_NOT_FOUND, INVALID_REGISTRY.
    """
    setDefaultPackageRegistry(
      tenantId: String!
      registryUrl: String!
    ): SetDefaultPackageRegistryResult!
  }

  type SetDefaultPackageRegistryResult {
    tenantId: String!
    defaultPackageRegistry: String!
    """True when the environment was redeployed with the new registry."""
    redeployed: Boolean!
  }

  type RestartEnvironmentServiceResult {
    ok: Boolean!
    """Name of the Deployment that was restarted."""
    deploymentName: String!
    message: String
  }

  enum DatabaseDumpStatus { PENDING, RUNNING, READY, FAILED }

  """Why a dump exists: owner request, backup schedule, or a restore's safety copy."""
  enum DumpSource { MANUAL, SCHEDULED, PRE_RESTORE, PRE_UPDATE, INSTANCE, SWITCHOVER }

  type DatabaseDump {
    id: ID!
    status: DatabaseDumpStatus!
    requestedAt: String!
    startedAt: String
    completedAt: String
    expiresAt: String!
    """Final size in bytes, populated when status=READY."""
    sizeBytes: Float
    """Last log line from the failed pod, populated when status=FAILED."""
    errorMessage: String
    """Presigned 15-min download URL. Null unless status=READY and not expired."""
    downloadUrl: String
    source: DumpSource!
  }

  enum DatabaseRestoreStatus { SAFETY_DUMP, STOPPING, RESTORING, STARTING, SUCCEEDED, FAILED }

  type DatabaseRestore {
    id: ID!
    """The dump being restored."""
    dumpId: ID!
    """PRE_RESTORE dump of the data that was replaced."""
    safetyDumpId: ID!
    status: DatabaseRestoreStatus!
    """Why the restore failed; the database is unchanged unless noted."""
    errorMessage: String
    requestedAt: String!
    completedAt: String
  }

  type ClintRuntimeEndpoint {
    id: String!
    type: String!
    port: String!
    status: String!
    """ISO timestamp of the most recent announcement that included this endpoint."""
    lastSeen: String!
  }

  input NotifyNewImageReleaseInput {
    tag: String!
    channel: String!
    images: [String!]!
    secret: String!
  }

  type NotifyNewImageReleaseResult {
    """Lowercased document IDs whose service versions were just bumped."""
    updatedEnvironments: [String!]!
  }

  type StudioProduct {
    envId: String!
    subdomain: String!
    prefix: String!
    label: String!
    """One of "ready" | "booting" | "sleeping" (housekeeping-hibernated)."""
    status: String!
    """Cached studio identity from the BrandSheet; null when not yet cached."""
    brand: StudioBrandInfo
  }

  type StudioBrandInfo {
    title: String!
    tagline: String
    description: String
  }

  enum ListScope { MINE, ALL, ORG }

  """The caller's access to an environment after an organisation sync."""
  type EnvironmentOrgAccess {
    environmentId: String!
    ownerOrgId: String
    canOperate: Boolean!
    canView: Boolean!
  }

  type Viewer {
    """The caller's wallet address (lowercased), if authenticated; otherwise null."""
    address: String
    """Whether the caller is configured as an admin on switchboard."""
    isAdmin: Boolean!
  }

  type PackageInstallCount {
    packageName: String!
    "Distinct environments with this package installed"
    environments: Int!
  }

  type VetraCloudEnvironmentSummary {
    id: String!
    name: String
    subdomain: String
    tenantId: String
    customDomain: String
    status: String
    """Lowercased EthereumAddress of the current owner (from document state)."""
    owner: String
    """Lowercased EthereumAddress of the user who first signed an action on this document (legacy; prefer the owner field)."""
    createdBy: String
    """Document id of the Vetra Studio that produced this env (deployed a package into it), or null for the studio itself / a user-created env. Used to group environments under their studio."""
    studioInstanceId: String
    """Installed packages, for the env card's package count + version display."""
    packages: [VetraCloudEnvPackage!]!
    """Configured services (type + prefix + enabled), for the env card's service list + Visit link."""
    services: [VetraCloudEnvServiceSummary!]!
    """Vetra App this env belongs to (production or PR preview); null for standalone environments."""
    appId: String
    """PRODUCTION | PREVIEW for App environments, null for standalone environments."""
    appRole: String
    """PR number of an App preview environment."""
    prNumber: Int
    """Live ArgoCD sync status (same as environmentStatus), null until the watcher has seen the env."""
    argoSyncStatus: ArgoSyncStatus
    """Live ArgoCD health (same as environmentStatus), null until the watcher has seen the env."""
    argoHealthStatus: ArgoHealthStatus
    """Renown organisation owning this environment; null for personal environments."""
    ownerOrgId: String
    """Addresses allowed to sign on an organisation environment (lowercased)."""
    orgOperators: [String!]!
    """The licence template that manages this environment (a holder's App environment); null for every other environment."""
    managedBy: VetraCloudEnvManagedBy
  }

  type VetraCloudEnvManagedBy {
    appId: String!
    templateId: String!
    rootLicenseId: String!
    """Service types the template owns (their versions and the FUSION image are locked for the holder)."""
    services: [String!]!
  }

  type VetraCloudEnvPackage {
    registry: String
    name: String!
    version: String
  }

  type VetraCloudEnvServiceSummary {
    type: String!
    prefix: String
    enabled: Boolean!
  }

  type EnvironmentStatus {
    tenantId: String!
    argoSyncStatus: ArgoSyncStatus!
    argoHealthStatus: ArgoHealthStatus!
    argoLastSyncedAt: String
    argoMessage: String
    configDriftDetected: Boolean!
    tlsCertValid: Boolean
    tlsCertExpiresAt: String
    domainResolves: Boolean
    updatedAt: String!
  }

  type Pod {
    name: String!
    service: TenantService
    """
    Value of the chart's app.kubernetes.io/component label. Examples:
    "connect", "switchboard", "clint", "fusion", "registry". Null for
    pods that don't carry the label.
    """
    component: String
    """
    Value of the clint.vetra.io/agent label set by the chart on every
    clint pod. Matches CloudEnvironmentService.prefix on the doc-model
    side. Null for non-clint pods.
    """
    agent: String
    phase: PodPhase!
    ready: Boolean!
    restartCount: Int!
    updatedAt: String!
  }

  type KubeEvent {
    type: EventType!
    reason: String!
    message: String!
    involvedObject: String!
    timestamp: String!
  }

  type MetricSeries {
    label: String!
    datapoints: [Datapoint!]!
  }

  type Datapoint {
    timestamp: Float!
    value: Float!
  }

  type LogEntry {
    timestamp: Float!
    line: String!
  }

  enum ArgoSyncStatus { SYNCED, OUT_OF_SYNC, UNKNOWN }
  enum ArgoHealthStatus { HEALTHY, DEGRADED, PROGRESSING, SUSPENDED, MISSING, UNKNOWN }
  enum PodPhase { RUNNING, PENDING, SUCCEEDED, FAILED, UNKNOWN }
  enum EventType { NORMAL, WARNING }
  enum TenantService { CONNECT, SWITCHBOARD, CLINT, FUSION }
  enum MetricRange { ONE_MIN, FIVE_MIN, FIFTEEN_MIN, ONE_HOUR, SIX_HOURS, TWENTY_FOUR_HOURS }
`;
