/**
 * Argo CD's words for an environment, as the watcher stores them. Argo decides
 * which words there are; the schema's enums name the ones we know. GraphQL
 * refuses a whole answer over one word it doesn't have, so any other reads as
 * UNKNOWN. Keep in step with ArgoHealthStatus and ArgoSyncStatus in schema.ts.
 */
const HEALTH = ["HEALTHY", "DEGRADED", "PROGRESSING", "SUSPENDED", "MISSING", "UNKNOWN"];
const SYNC = ["SYNCED", "OUT_OF_SYNC", "UNKNOWN"];

const known = (words: string[]) => (word: string | null | undefined): string | null =>
  word ? (words.includes(word) ? word : "UNKNOWN") : null;

export const argoHealth = known(HEALTH);
export const argoSync = known(SYNC);
