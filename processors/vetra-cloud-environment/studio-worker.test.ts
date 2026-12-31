import { PGlite } from "@electric-sql/pglite";
import { Kysely } from "kysely";
import { PGliteDialect } from "kysely-pglite-dialect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { VetraCloudEnvironmentState } from "../../document-models/vetra-cloud-environment/v1/gen/schema/types.js";
import {
  effectivePackages,
  generateValuesYaml,
  STUDIO_ADDON_PACKAGE_DEFAULT,
} from "./gitops.js";
import { up } from "./migrations.js";
import type { DB } from "./schema.js";

const warned = vi.hoisted(() => vi.fn());
vi.mock("document-model", async (original) => ({
  ...(await original<object>()),
  childLogger: () => ({
    warn: warned,
    info: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    verbose: vi.fn(),
  }),
}));

let db: Kysely<DB>;
beforeEach(async () => {
  warned.mockReset();
  db = new Kysely<DB>({ dialect: new PGliteDialect(new PGlite()) });
  await up(db as Kysely<any>);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await db.destroy();
});

const ID = "c497cfbd-0000-4000-8000-000000000001";
const service = (type: string, prefix: string, enabled = true) => ({
  type,
  prefix,
  enabled,
  url: null,
  status: "ACTIVE",
  version: null,
  config: null,
  selectedRessource: null,
});
const others = [service("CONNECT", "connect")];
const state = (services: object[]) =>
  ({
    owner: "0x1111111111111111111111111111111111111111",
    label: "Secret plans",
    genericSubdomain: "quiet-owl",
    status: "CHANGES_APPROVED",
    packages: [],
    services,
  }) as unknown as VetraCloudEnvironmentState;
const render = (services: object[]) =>
  generateValuesYaml(db, state(services), ID);

describe("a service type nothing here knows", () => {
  it("leaves the values as they are without the service, byte for byte", async () => {
    const without = await render(others);
    for (const enabled of [true, false]) {
      expect(
        await render([...others, service("FUTURE_ADDON", "future", enabled)]),
      ).toBe(without);
    }
    // Alone, it neither claims the apex nor anything else.
    expect(await render([service("FUTURE_ADDON", "future")])).toBe(
      await render([]),
    );
  });
});

describe("the Studio Worker in an environment that isn't listed", () => {
  const worker = service("STUDIO_WORKER", "studio-worker");

  it("is named in the log by the document's id, and nothing else", async () => {
    vi.stubEnv("STUDIO_WORKER_ENVIRONMENTS", "someone-else");
    await render([...others, worker]);
    expect(warned.mock.calls).toEqual([
      [
        `${ID} has the Studio Worker on but isn't on STUDIO_WORKER_ENVIRONMENTS: left out`,
      ],
    ]);
  });

  it("is not named when it is listed, or the add-on is off or absent", async () => {
    vi.stubEnv("STUDIO_WORKER_ENVIRONMENTS", ID);
    await render([...others, worker]);
    vi.stubEnv("STUDIO_WORKER_ENVIRONMENTS", "");
    await render([...others, service("STUDIO_WORKER", "studio-worker", false)]);
    await render(others);
    expect(warned).not.toHaveBeenCalled();
  });
});

describe("STUDIO_ADDON_PACKAGE", () => {
  const worker = service("STUDIO_WORKER", "studio-worker");

  it("is taken without the spaces around it", () => {
    vi.stubEnv("STUDIO_WORKER_ENVIRONMENTS", ID);
    vi.stubEnv("STUDIO_ADDON_PACKAGE", " @froid1911/workos-studio@0.2.0\n");
    expect(effectivePackages(state([worker]), ID)).toEqual([
      { name: "@froid1911/workos-studio", version: "0.2.0" },
    ]);
  });

  it("of spaces only is as good as unset", () => {
    vi.stubEnv("STUDIO_WORKER_ENVIRONMENTS", ID);
    vi.stubEnv("STUDIO_ADDON_PACKAGE", "  ");
    const [pkg] = effectivePackages(state([worker]), ID);
    expect(`${pkg.name}@${pkg.version}`).toBe(STUDIO_ADDON_PACKAGE_DEFAULT);
  });
});
