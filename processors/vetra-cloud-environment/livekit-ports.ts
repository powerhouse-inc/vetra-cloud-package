import { randomInt } from "node:crypto";
import { childLogger } from "document-model";
import type { Kysely } from "kysely";
import type { DB } from "./schema.js";

const logger = childLogger(["livekit-ports"]);

/**
 * The voice servers of all environments share one machine, so each needs a UDP
 * port of its own there. The chart opens it only while the voice server runs.
 */
export interface PortRange {
  from: number;
  to: number;
}

/** What the chart takes: NodePorts and the machine's own ports lie above. */
const LOWEST = 20000;
const HIGHEST = 29999;

/**
 * `LIVEKIT_UDP_PORTS`, as "20001-24999". Production and staging deploy to the
 * same machine and know nothing of each other's ports: their ranges must not
 * overlap. Without one, calls run over the relay only.
 */
export function portRange(
  setting: string | undefined = process.env.LIVEKIT_UDP_PORTS,
): PortRange | null {
  if (!setting?.trim()) return null;
  const parts = /^(\d+)-(\d+)$/.exec(setting.trim());
  const [from, to] = [Number(parts?.[1]), Number(parts?.[2])];
  if (parts && from >= LOWEST && from <= to && to <= HIGHEST) return { from, to };
  logger.error(
    `LIVEKIT_UDP_PORTS must be a range within ${LOWEST}-${HIGHEST}, not "${setting}": no ports are given out`,
  );
  return null;
}

/**
 * The tenant's port, given out at the first call. It keeps it for good, so
 * turning the add-on off and on doesn't change it. Null when there is none.
 */
export async function livekitPort(
  db: Kysely<DB>,
  tenantId: string,
  range: PortRange | null = portRange(),
): Promise<number | null> {
  if (!range) return null;
  const own = async () => {
    const row = await db
      .selectFrom("livekit_ports")
      .select("port")
      .where("tenantId", "=", tenantId)
      .executeTakeFirst();
    return row?.port ?? null;
  };
  const had = await own();
  if (had !== null) {
    if (had >= range.from && had <= range.to) return had;
    await db.deleteFrom("livekit_ports").where("tenantId", "=", tenantId).execute();
  }
  for (;;) {
    const taken = new Set(
      (await db.selectFrom("livekit_ports").select("port").execute()).map((r) => r.port),
    );
    const free: number[] = [];
    for (let port = range.from; port <= range.to; port++) {
      if (!taken.has(port)) free.push(port);
    }
    if (free.length === 0) {
      logger.warn(`No UDP port is left for ${tenantId}: its calls run over the relay`);
      return null;
    }
    // Someone else may take the port, or give this tenant one, in the meantime.
    await db
      .insertInto("livekit_ports")
      .values({ tenantId, port: free[randomInt(free.length)] })
      .onConflict((oc) => oc.doNothing())
      .execute();
    const port = await own();
    if (port !== null) return port;
  }
}
