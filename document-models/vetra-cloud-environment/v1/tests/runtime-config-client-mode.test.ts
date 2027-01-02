import { describe, expect, it } from "vitest";
import {
  reducer,
  setOwner,
  setRuntimeConfig,
  utils,
} from "document-models/vetra-cloud-environment/v1";
import { validateRuntimeConfig } from "../src/reducers/runtime-config-validation.js";

const SWITCHBOARD = "https://switchboard.workos.vetra.io";
const drive = (slug: string, more: object = {}) => ({
  url: `${SWITCHBOARD}/d/${slug}`,
  backend: "workos",
  sync: false,
  ...more,
});
type Drive = Record<string, unknown>;
const config = (instance: object = {}, defaultDrives: Drive[] = []) => ({
  connect: {
    instance: {
      namespace: null,
      reactorWorker: false,
      reactorClient: "router",
      remoteBackends: [{ name: "workos", url: `${SWITCHBOARD}/d/calendar` }],
      ...instance,
    },
    drives: { defaultDrives },
  },
});
const whyNot = (json: unknown) => {
  const result = validateRuntimeConfig(json);
  return result.ok
    ? null
    : result.issues.map(({ path, message }) => `${path}: ${message}`).join();
};

/*
  Connect's client mode (@powerhousedao/reactor-router): shared drives are read
  and written on their Switchboard, and the browser keeps no copy of them.
*/
describe("Connect's client mode in the runtime config", () => {
  it("can be switched on, with each default drive on its Switchboard", () => {
    const drives = [drive("calendar"), drive("powerhouse-knowledge")];
    expect(validateRuntimeConfig(config({}, drives))).toStrictEqual({
      ok: true,
    });
  });

  it("is saved by the environment's owner, just as it was written", () => {
    const address = "0xAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
    const user = { address, networkId: "eip155:1", chainId: 1 };
    const signed = {
      context: {
        signer: { user, app: { name: "test", key: "k" }, signatures: [] },
      },
    };
    const text = JSON.stringify(config({}, [drive("calendar")]));
    let document = utils.createDocument();
    document = reducer(document, { ...setOwner({ address }), ...signed });
    document = reducer(document, {
      ...setRuntimeConfig({ config: text }),
      ...signed,
    });
    expect(document.operations.global.at(-1)?.error).toBeUndefined();
    expect(JSON.parse(document.state.global.runtimeConfig as string)).toEqual(
      JSON.parse(text),
    );
  });

  it("takes all that Powerhouse lets a host say of a Switchboard", () => {
    const backend = { name: "workos", url: `${SWITCHBOARD}/d/calendar` };
    const more = [
      { requestTimeoutMs: 10_000, realtime: false },
      { breaker: false },
      { breaker: { failures: 3, openMs: 0 } },
    ];
    for (const one of more) {
      const remoteBackends = [{ ...backend, ...one }];
      expect(whyNot(config({ remoteBackends }))).toBeNull();
    }
  });

  it.each([
    ["a mode that Connect doesn't have", { reactorClient: "routr" }],
    ["a backend without an address", { remoteBackends: [{ name: "workos" }] }],
    ["one without a name", { remoteBackends: [{ name: "", url: "x" }] }],
    ["a setting of it that is misspelt", { remoteBackend: [] }],
    // New drives have to stay in the browser of whoever makes them.
    ["where new drives go", { router: { newDrives: "workos" } }],
  ])("refuses %s", (_, instance) => {
    expect(validateRuntimeConfig(config(instance)).ok).toBe(false);
  });

  it("refuses what would keep Connect from opening, or still make a copy", () => {
    const at = "/connect/drives/defaultDrives/1";
    const second = (more: object) => [drive("a"), drive("b", more)];
    expect(whyNot(config({}, second({ backend: "other" })))).toBe(
      `${at}/backend: there is no "other" among connect.instance.remoteBackends`,
    );
    expect(whyNot(config({}, second({ backend: undefined })))).toBe(
      `${at}/sync: false needs a backend that serves the drive`,
    );
    expect(whyNot(config({ remoteBackends: [] }))).toBe(
      "/connect/instance/remoteBackends: the router needs at least one",
    );
    const twice = [
      { name: "workos", url: "https://a.example/d/a" },
      { name: "workos", url: "https://b.example/d/b" },
    ];
    expect(whyNot(config({ remoteBackends: twice }))).toBe(
      '/connect/instance/remoteBackends/1/name: "workos" is there already',
    );
  });

  it("changes nothing for an environment without it", () => {
    for (const json of [
      {},
      { connect: {} },
      { connect: { drives: { defaultDrives: [{ url: "https://x/d/a" }] } } },
      { connect: { instance: { namespace: null, reactorWorker: false } } },
    ]) {
      expect(validateRuntimeConfig(json)).toStrictEqual({ ok: true });
    }
  });
});
