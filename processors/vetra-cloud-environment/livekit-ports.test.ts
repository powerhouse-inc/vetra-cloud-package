import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { Kysely } from "kysely";
import { PGliteDialect } from "kysely-pglite-dialect";
import { generateValuesYaml } from "./gitops.js";
import { livekitPort, portRange } from "./livekit-ports.js";
import { up } from "./migrations.js";
import type { DB } from "./schema.js";

let db: Kysely<DB>;
beforeEach(async () => {
  db = new Kysely<DB>({ dialect: new PGliteDialect(new PGlite()) });
  await up(db as Kysely<any>);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await db.destroy();
});

describe("the range of ports", () => {
  it("is read from LIVEKIT_UDP_PORTS, and none without it", () => {
    expect(portRange("20001-24999")).toEqual({ from: 20001, to: 24999 });
    expect(portRange(undefined)).toBeNull();
    expect(portRange("")).toBeNull();
  });

  it("is none when it isn't within what the chart takes, or makes no sense", () => {
    for (const wrong of ["19999-20010", "29990-30000", "20010-20001", "20001", "a-b"]) {
      expect(portRange(wrong), wrong).toBeNull();
    }
  });
});

describe("an environment's port", () => {
  const few = { from: 20001, to: 20003 };

  it("stays the same, and is nobody else's", async () => {
    const first = await livekitPort(db, "one", few);
    expect(await livekitPort(db, "one", few)).toBe(first);
    const all = [first, await livekitPort(db, "two", few), await livekitPort(db, "three", few)];
    expect(new Set(all)).toEqual(new Set([20001, 20002, 20003]));
  });

  it("differs for environments that ask at the same time", async () => {
    const asked = await Promise.all(["a", "b", "c"].map((id) => livekitPort(db, id, few)));
    expect(new Set(asked).size).toBe(3);
    expect(asked).not.toContain(null);
  });

  it("is none once all are given out: calls then run over the relay", async () => {
    for (const id of ["a", "b", "c"]) await livekitPort(db, id, few);
    expect(await livekitPort(db, "d", few)).toBeNull();
  });

  it("is a new one when the range has moved", async () => {
    await livekitPort(db, "one", few);
    expect(await livekitPort(db, "one", { from: 25000, to: 25000 })).toBe(25000);
  });
});

describe("the values of an environment", () => {
  const render = (enabled: boolean | null, id = "doc-voice") =>
    generateValuesYaml(
      db,
      {
        label: "Voice",
        genericSubdomain: "talk",
        status: "CHANGES_APPROVED",
        packages: [],
        services: enabled === null ? [] : [{ type: "LIVEKIT", prefix: "voice", enabled }],
      } as never,
      id,
    );
  const port = (yaml: string) => /^ {2}udp:\n {4}port: (\d+)$/m.exec(yaml)?.[1];

  it("name a port only while the add-on is on, and the same one again later", async () => {
    vi.stubEnv("LIVEKIT_UDP_PORTS", "20001-24999");
    expect(port(await render(null))).toBeUndefined();
    const first = port(await render(true));
    expect(Number(first)).toBeGreaterThanOrEqual(20001);
    const off = await render(false);
    expect(port(off)).toBeUndefined();
    expect(off).toMatch(/^livekit:\n {2}enabled: false$/m);
    expect(port(await render(true))).toBe(first);
    expect(port(await render(true, "other-doc"))).not.toBe(first);
  });

  it("name none where no range is set", async () => {
    vi.stubEnv("LIVEKIT_UDP_PORTS", "");
    expect(port(await render(true))).toBeUndefined();
  });
});
