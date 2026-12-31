import { describe, expect, it } from "vitest";
import type { VetraCloudEnvironmentState } from "../../document-models/vetra-cloud-environment/v1/gen/schema/types.js";
import { environmentHosts, environmentProblems, sharedHost } from "./environment-values.js";

const OWNER = "0x2222222222222222222222222222222222222222";
const base = {
  owner: OWNER,
  ownerOrgId: null,
  orgOperators: [OWNER],
  label: "My environment",
  genericSubdomain: "tall-duck-ab12cd34",
  genericBaseDomain: "vetra.io",
  customDomain: null,
  defaultPackageRegistry: "https://registry.vetra.io",
  services: [
    { type: "CONNECT", prefix: "connect", enabled: true, url: null, status: "ACTIVE", version: "v6.3.19", config: null, selectedRessource: null },
    { type: "SWITCHBOARD", prefix: "switchboard", enabled: true, url: null, status: "ACTIVE", version: null, config: null, selectedRessource: null },
  ],
  packages: [{ name: "@powerhousedao/knowledge-note", version: "1.0.73", registry: "https://registry.vetra.io" }],
  status: "CHANGES_APPROVED",
  apexService: "CONNECT",
  autoUpdateChannel: null,
  runtimeConfig: null,
  studioInstanceId: null,
  fusion: null,
  app: null,
  backupSchedule: null,
  managedBy: null,
} as unknown as VetraCloudEnvironmentState;
const env = (change: object) => ({ ...base, ...change }) as VetraCloudEnvironmentState;
const service = (change: object) => env({ services: [{ ...base.services[0], ...change }] });
const clint = (config: object) =>
  service({
    type: "CLINT",
    prefix: "vetra-agent",
    config: { package: { name: "vetra-cli", version: "0.0.8-dev.20", registry: "https://registry.vetra.io" }, env: [], serviceCommand: null, selectedRessource: null, ...config },
  });
const fusion = (change: object) =>
  env({ fusion: { image: "cr.vetra.io/app-sektar/host", autoUpdate: true, autoUpdateTagPattern: null, env: [], ...change } });

describe("environmentProblems", () => {
  it("finds nothing wrong with what people use", () => {
    for (const state of [
      base,
      env({ genericSubdomain: null, label: null, owner: null }),
      env({ genericSubdomain: "keen-orca-4p1m_izl" }),
      env({ customDomain: { enabled: true, domain: "app.example.com", dnsRecords: [] } }),
      env({ customDomain: { enabled: true, domain: "workos.vetra.io", dnsRecords: [] } }),
      env({ label: "Büro Müller & Söhne: Plan #3 — \"neu\"" }),
      service({ version: "1.0.0-main.16@sha256:" + "a".repeat(64) }),
      service({ version: "staging-a4aae21" }),
      clint({ env: [{ name: "SERVICE_COMMAND", value: "any text\nwith: lines", isSecret: false }], serviceCommand: "node /app/x.mjs --flag" }),
      fusion({ env: [{ name: "PH_HOST", value: "x", isSecret: false }] }),
      env({ packages: [{ name: "atelier", version: "latest", registry: "" }] }),
    ])
      expect(environmentProblems(state)).toEqual([]);
  });

  it.each([
    ["version with a line break", service({ version: "v1\nglobal:\n  x: y" })],
    ["version with a quote", service({ version: 'v1"' })],
    ["version with a template", service({ version: "{{ .Values }}" })],
    ["prefix", service({ prefix: "a.b" })],
    ["prefix with a slash", service({ prefix: "a/b" })],
    ["subdomain with a dot", env({ genericSubdomain: "a.b" })],
    ["subdomain in capitals", env({ genericSubdomain: "Tall-duck" })],
    ["subdomain with a quote", env({ genericSubdomain: 'x"} #' })],
    ["base domain", env({ genericBaseDomain: "example.com" })],
    ["custom domain", env({ customDomain: { enabled: true, domain: "a b.com", dnsRecords: [] } })],
    ["custom domain with a wildcard", env({ customDomain: { enabled: true, domain: "*.example.com", dnsRecords: [] } })],
    ["registry", env({ defaultPackageRegistry: "https://registry.example.com" })],
    ["registry of a package", env({ packages: [{ name: "x", version: "1.0.0", registry: "http://10.0.0.1" }] })],
    ["package name", env({ packages: [{ name: "../x", version: "1.0.0", registry: "https://registry.vetra.io" }] })],
    ["package version", env({ packages: [{ name: "x", version: "1 || 2", registry: "https://registry.vetra.io" }] })],
    ["image of another host", fusion({ image: "example.com/app/host" })],
    ["image that only starts alike", fusion({ image: "cr.vetra.io.example.com/app/host" })],
    ["image with a path upwards", fusion({ image: "cr.vetra.io/../x" })],
    ["tag pattern", fusion({ autoUpdateTagPattern: "(a+)+".repeat(60) })],
    ["name of a variable", fusion({ env: [{ name: "A: b", value: "", isSecret: false }] })],
    ["agent's package", clint({ package: { name: "x y", version: "1.0.0", registry: "https://registry.vetra.io" } })],
    ["agent's command", clint({ serviceCommand: "a\nb" })],
    ["owner", env({ owner: "0x22\nx" })],
    ["operator", env({ orgOperators: ["me"] })],
    ["label with a line break", env({ label: "a\nb" })],
    ["studio", env({ studioInstanceId: 'x"' })],
    ["App", env({ app: { appId: "x y", role: "PREVIEW", gitRef: null, imageProject: null, prNumber: null } })],
    ["App's image project", env({ app: { appId: "x", role: "PREVIEW", gitRef: null, imageProject: "../x", prNumber: null } })],
    ["type in small letters", service({ type: "connect" })],
    ["type with a line break", service({ type: "CONNECT\nX" })],
    ["type that is too long", service({ type: "X".repeat(65) })],
    ["type that starts with a digit", service({ type: "1X" })],
    ["type that is no text", service({ type: ["CONNECT"] })],
    ["kind of a value", service({ version: { a: 1 } })],
  ])("refuses a wrong %s", (_what, state) => {
    expect(environmentProblems(state)).toHaveLength(1);
  });

  it("names the field, not the value", () => {
    expect(environmentProblems(service({ version: "v1\nsecret" }))).toEqual(["services[0].version"]);
  });

  it("takes a type it doesn't know yet, if it has a type's form", () => {
    for (const type of ["X", "FUTURE_ADDON_2", "X".repeat(64)]) {
      expect(environmentProblems(service({ type }))).toEqual([]);
    }
  });

  it.each(["switchboard", "www", "registry", "cr", "argocd", "openbao", "connect", "staging"])(
    "keeps %s.vetra.io for Vetra",
    (name) => {
      expect(environmentProblems(env({ genericSubdomain: name }))).toHaveLength(1);
      expect(environmentProblems(env({ customDomain: { enabled: true, domain: `${name}.vetra.io`, dnsRecords: [] } }))).toHaveLength(1);
    },
  );

  it("keeps Vetra's and Renown's own domains", () => {
    for (const domain of ["vetra.io", "x.staging.vetra.io", "grafana.monitoring.vetra.io", "switchboard.renown.vetra.io", "renown.id", "www.renown.id", "powerhouse.inc"])
      expect(environmentProblems(env({ customDomain: { enabled: true, domain, dnsRecords: [] } }))).toHaveLength(1);
  });
});

describe("sharedHost", () => {
  const other = (change: object) => [{ id: "other", state: env({ genericSubdomain: "other-one", ...change }) }];

  it("is a host that another environment has", () => {
    expect(sharedHost(base, other({}))).toBeNull();
    expect(sharedHost(base, other({ genericSubdomain: "tall-duck-ab12cd34" }))).toBe("tall-duck-ab12cd34.vetra.io");
    const domain = { customDomain: { enabled: true, domain: "App.example.com", dnsRecords: [] } };
    expect(sharedHost(env({ customDomain: { enabled: true, domain: "app.example.com", dnsRecords: [] } }), other(domain))).toBe("app.example.com");
  });

  it("sees a name that is made of two parts", () => {
    // "tall-duck-ab12cd34" + "-switchboard" as somebody's whole subdomain
    expect(sharedHost(env({ genericSubdomain: "tall-duck-ab12cd34-switchboard" }), [{ id: "o", state: base }])).toBe(
      "tall-duck-ab12cd34-switchboard.vetra.io",
    );
  });

  it("knows the hosts of a custom domain", () => {
    const hosts = environmentHosts(env({ customDomain: { enabled: true, domain: "app.example.com", dnsRecords: [] } }));
    expect(hosts).toContain("app.example.com");
    expect(hosts).toContain("switchboard.app.example.com");
  });
});
