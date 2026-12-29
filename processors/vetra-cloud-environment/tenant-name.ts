/**
 * An environment runs in the namespace named after its subdomain and the first
 * characters of its document's id, and whoever makes the document chooses both.
 * On 2026-12-08 somebody made documents whose names were those of system
 * namespaces and of what was left of deleted environments, and counted as their
 * owner. So a new environment needs the id that follows from its header, and a
 * name that nothing has.
 */

/** The ids documents get; anything else was made by hand. */
export const isDocumentId = (id: string) => /^[A-Za-z0-9_-]+$/.test(id);

/** Whether something runs under this name already. */
export type NameTaken = (tenantId: string) => Promise<boolean>;

/** Asks the cluster this runs in; null outside of one (local, tests). */
export function nameTakenInCluster(): NameTaken | null {
  if (!process.env.KUBERNETES_SERVICE_HOST) return null;
  return async (tenantId) => {
    const { CoreV1Api, KubeConfig } = await import("@kubernetes/client-node");
    const config = new KubeConfig();
    config.loadFromCluster();
    const pods = await config
      .makeApiClient(CoreV1Api)
      .listNamespacedPod({ namespace: tenantId, limit: 1 });
    return pods.items.length > 0;
  };
}
