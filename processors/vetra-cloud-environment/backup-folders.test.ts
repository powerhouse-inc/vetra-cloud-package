import { PGlite } from "@electric-sql/pglite";
import { Kysely } from "kysely";
import { PGliteDialect } from "kysely-pglite-dialect";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { backupFolder } from "./backup-folders.js";
import { up } from "./migrations.js";
import type { DB } from "./schema.js";

let db: Kysely<DB>;
beforeEach(async () => {
  db = new Kysely<DB>({ dialect: new PGliteDialect(new PGlite()) });
  await up(db as Kysely<any>);
});
afterEach(async () => {
  await db.destroy();
});

const at = (time: string) => new Date(`2026-12-28T${time}Z`);

describe("the backup folder of a tenant's database", () => {
  it("is the usual one for its first database, however often it is deployed", async () => {
    expect(await backupFolder(db, "shop", true, at("10:00:00"))).toBeNull();
    expect(await backupFolder(db, "shop", true, at("11:00:00"))).toBeNull();
  });

  it("is a new one for each database made after one was removed, and stays", async () => {
    await backupFolder(db, "shop", true, at("10:00:00"));
    expect(await backupFolder(db, "shop", false, at("11:00:00"))).toBeNull();
    await backupFolder(db, "shop", false, at("11:30:00"));
    expect(await backupFolder(db, "shop", true, at("12:00:00"))).toBe("shop-pg-20261228120000");
    expect(await backupFolder(db, "shop", true, at("13:00:00"))).toBe("shop-pg-20261228120000");
    await backupFolder(db, "shop", false, at("14:00:00"));
    expect(await backupFolder(db, "shop", true, at("15:00:00"))).toBe("shop-pg-20261228150000");
  });

  it("is a new one, too, where the database went before this was noted", async () => {
    await backupFolder(db, "old", false, at("10:00:00"));
    expect(await backupFolder(db, "old", true, at("12:00:00"))).toBe("old-pg-20261228120000");
  });

  it("is each tenant's own", async () => {
    await backupFolder(db, "a", false, at("10:00:00"));
    expect(await backupFolder(db, "b", true, at("12:00:00"))).toBeNull();
  });
});
