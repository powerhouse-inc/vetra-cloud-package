/**
 * Stopping an environment removes its database with the volume, and only the
 * backup is kept. So it isn't stopped before there is one that works.
 */

/** The parts of a CloudNativePG cluster this reads. */
export interface DatabaseCluster {
  metadata?: { name?: string };
  spec?: { backup?: { barmanObjectStore?: unknown } };
  status?: {
    conditions?: { type: string; status: string }[];
    lastSuccessfulBackup?: string;
  };
}

/** Why the databases of a tenant must not be removed yet, or null. */
export type MissingBackup = (tenantId: string) => Promise<string | null>;

/** They run every night; one may fail. */
const FRESH_MS = 48 * 60 * 60_000;
export const STOP_AGAIN_AFTER_MS = 60 * 60_000;

export function noBackupOf(clusters: DatabaseCluster[], now: number): string | null {
  for (const { metadata, spec, status } of clusters) {
    // Meant to have none: the throwaway database of a pull request's preview.
    if (!spec?.backup?.barmanObjectStore) continue;
    const name = metadata?.name ?? "the database";
    const saves = status?.conditions?.some(
      (c) => c.type === "ContinuousArchiving" && c.status === "True",
    );
    if (!saves) return `changes in ${name} aren't being backed up`;
    const last = status?.lastSuccessfulBackup;
    if (!last) return `${name} was never backed up in full`;
    if (!(now - Date.parse(last) < FRESH_MS)) return `the last full backup of ${name} is of ${last}`;
  }
  return null;
}

/** Asks the cluster this runs in; null outside of one (local, tests). */
export function missingBackupInCluster(): MissingBackup | null {
  if (!process.env.KUBERNETES_SERVICE_HOST) return null;
  return async (tenantId) => {
    const { CustomObjectsApi, KubeConfig } = await import("@kubernetes/client-node");
    const config = new KubeConfig();
    config.loadFromCluster();
    const list = (await config.makeApiClient(CustomObjectsApi).listNamespacedCustomObject({
      group: "postgresql.cnpg.io",
      version: "v1",
      namespace: tenantId,
      plural: "clusters",
    })) as { items?: DatabaseCluster[] };
    return noBackupOf(list.items ?? [], Date.now());
  };
}
