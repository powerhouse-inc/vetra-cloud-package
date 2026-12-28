import type { Kysely } from "kysely";
import type { DB } from "./schema.js";

/**
 * Stopping an environment removes its database, and its backup is kept. A
 * database made anew under the same name can't be backed up to the same
 * folder: Barman refuses to write where an earlier one's backup lies. So each
 * later database gets a folder of its own, named after when it was made.
 *
 * `hasDatabase` is what is about to be deployed. Null: the usual folder, named
 * after the database.
 */
export async function backupFolder(
  db: Kysely<DB>,
  tenantId: string,
  hasDatabase: boolean,
  now: Date = new Date(),
): Promise<string | null> {
  const before = await db
    .selectFrom("database_backup_folders")
    .select(["folder", "hasDatabase"])
    .where("tenantId", "=", tenantId)
    .executeTakeFirst();
  let folder = before?.folder ?? null;
  if (before && !before.hasDatabase && hasDatabase) {
    folder = `${tenantId}-pg-${now.toISOString().replace(/\D/g, "").slice(0, 14)}`;
  }
  if (!before || before.hasDatabase !== hasDatabase || before.folder !== folder) {
    await db
      .insertInto("database_backup_folders")
      .values({ tenantId, folder, hasDatabase })
      .onConflict((oc) => oc.column("tenantId").doUpdateSet({ folder, hasDatabase }))
      .execute();
  }
  return hasDatabase ? folder : null;
}
