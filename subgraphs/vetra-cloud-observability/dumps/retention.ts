import type { DumpSource, ObservabilityDumpSource } from "../db/schema.js";
import type { DumpsRepo } from "./repo.js";

/** Newest dumps kept per environment and source. SCHEDULED is overridden by the env's schedule. */
export const RETENTION: Record<ObservabilityDumpSource, number> = {
  MANUAL: 5,
  SCHEDULED: 7,
  PRE_RESTORE: 3,
};

/**
 * Keeps the newest `keep` dumps of one source that are ready, and deletes the
 * older ones, S3 object first, then the row. Only a ready dump replaces a ready
 * one: a failed dump, or one still being made, never costs a good one. Failed
 * rows stay as long as they are among the newest `keep` rows; in-flight dumps
 * are never deleted. A failed S3 delete is logged and the row goes anyway: the
 * bucket lifecycle removes an orphaned file within 30 days, while a kept row
 * would keep pointing at a file retention meant to delete. Returns deleted ids.
 */
export async function applyRetention(
  repo: Pick<DumpsRepo, "listBySource" | "deleteById">,
  deleteObject: (key: string) => Promise<void>,
  tenantId: string,
  source: DumpSource,
  keep: number,
): Promise<string[]> {
  const rows = await repo.listBySource(tenantId, source); // oldest first
  const ready = rows.filter((row) => row.status === "READY");
  const keptReady = new Set(ready.slice(Math.max(0, ready.length - keep)));
  const newest = new Set(rows.slice(Math.max(0, rows.length - keep)));
  const excess = rows.filter((row) => {
    if (row.status === "PENDING" || row.status === "RUNNING") return false;
    return row.status === "READY" ? !keptReady.has(row) : !newest.has(row);
  });
  const deleted: string[] = [];
  for (const row of excess) {
    if (row.s3Key) {
      await deleteObject(row.s3Key).catch((err: unknown) => {
        console.warn(`[dump-retention] S3 delete failed for ${row.s3Key}:`, err);
      });
    }
    await repo.deleteById(row.id);
    deleted.push(row.id);
  }
  return deleted;
}
