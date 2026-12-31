/**
 * What an environment's document may say. Its values become host names, image
 * references, names in Kubernetes and queries, and a document can be written
 * without the reducers' checks. So everything here has one allowed form, and a
 * document with any other value isn't taken over: it gets no row, and what
 * works from the rows never sees it.
 *
 * Free text stays free where it is only ever quoted (label, values of
 * variables, command); there only control characters are out.
 */
import type { VetraCloudEnvironmentState } from "../../document-models/vetra-cloud-environment/v1/gen/schema/types.js";

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
/** Older subdomains end in the start of a document id, "_" and "-" included. */
const SUBDOMAIN = /^[a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_-])?$/;
const DOMAIN = /^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;
const VERSION = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}(@sha256:[0-9a-f]{64})?$/;
const PACKAGE = /^(@[a-z0-9][a-z0-9._-]{0,63}\/)?[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const IMAGE = /^cr\.vetra\.io(\/[a-z0-9]+([._-]+[a-z0-9]+)*){2,6}$/;
const PROJECT = /^[a-z0-9]+([._-]+[a-z0-9]+)*$/;
const VARIABLE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const REGISTRY = /^https:\/\/registry(\.dev|\.staging)?\.vetra\.io\/?$/;
const GIT_REF = /^[A-Za-z0-9][A-Za-z0-9._/#-]{0,255}$/;
/** Line breaks included; tabs are harmless in quotes. */
// eslint-disable-next-line no-control-regex
const ONE_LINE = /^[^\u0000-\u0008\u000a-\u001f\u007f\u0085\u2028\u2029]*$/;

/** The form of a service type, one that a later version of the model adds too. */
const SERVICE_TYPE = /^[A-Z][A-Z0-9_]{0,63}$/;

const BASE_DOMAIN = "vetra.io";
const SERVICE_TYPES = new Set([
  "CLINT", "CONNECT", "DOCLING", "FUSION", "LIVEKIT", "LIVEKIT_RECORDING",
  "PAPERLESS", "SPECKLE", "STUDIO_WORKER", "SWITCHBOARD", "WORKFLOWS",
]);

/**
 * Whether this version knows a service type. One it doesn't know is no problem
 * with a document, or its environment could no longer be deployed, put to sleep
 * or terminated; but nothing is rendered for it.
 */
export function isKnownServiceType(type: string): boolean {
  return SERVICE_TYPES.has(type);
}

/** First labels under vetra.io that are Vetra's, or would pass for it. */
const RESERVED = new Set([
  "academy", "account", "accounts", "admin", "api", "app", "apps", "argocd",
  "auth", "billing", "blog", "cdn", "connect", "cr", "dev", "docs", "get",
  "grafana", "harbor", "id", "login", "mail", "monitoring", "openbao",
  "openpanel", "postmaster", "registry", "renown", "renown-staging", "s3",
  "security", "sentry", "staging", "status", "studio", "support",
  "switchboard", "umami", "vault", "vetra", "www",
]);
/** Domains no environment gets a host under, themselves included. */
const OWN_DOMAINS = ["renown.id", "powerhouse.inc", "powerhouse.io"];

/** Whether a host name is Vetra's own. */
function isReserved(host: string): boolean {
  const name = host.toLowerCase();
  if (name === BASE_DOMAIN) return true;
  if (OWN_DOMAINS.some((d) => name === d || name.endsWith(`.${d}`))) return true;
  if (!name.endsWith(`.${BASE_DOMAIN}`)) return false;
  // The part next to vetra.io decides: x.staging.vetra.io is staging's.
  return RESERVED.has(name.slice(0, -BASE_DOMAIN.length - 1).split(".").at(-1)!);
}

/** A tenant's name as it goes into a query. Throws on any other form. */
export function tenantInQuery(tenantId: string): string {
  if (typeof tenantId !== "string" || !SUBDOMAIN.test(tenantId)) throw new Error("not a tenant's name");
  return tenantId;
}

type Check = (value: unknown) => boolean;
const text = (form: RegExp, max = 256): Check => (v) =>
  typeof v === "string" && v.length <= max && form.test(v);
/** Unset is fine: null, undefined and "" all mean that nobody chose a value. */
const maybe = (check: Check): Check => (v) => v === null || v === undefined || v === "" || check(v);

/** The fields with a value they can't have, as paths. Empty: all is well. */
export function environmentProblems(state: VetraCloudEnvironmentState): string[] {
  const problems: string[] = [];
  const need = (path: string, value: unknown, check: Check) => {
    if (!check(value)) problems.push(path);
  };
  const list = (path: string, value: unknown, each: (path: string, item: any) => void) => {
    if (value === null || value === undefined) return;
    if (!Array.isArray(value) || value.length > 200) problems.push(path);
    else value.forEach((item, i) => each(`${path}[${i}]`, item ?? {}));
  };
  const variables = (path: string, value: unknown) =>
    list(path, value, (p, v) => {
      need(`${p}.name`, v.name, text(VARIABLE));
      need(`${p}.value`, v.value, maybe((x) => typeof x === "string"));
    });
  const pkg = (path: string, p: any) => {
    need(`${path}.name`, p.name, text(PACKAGE));
    need(`${path}.version`, p.version, maybe(text(VERSION)));
    need(`${path}.registry`, p.registry, maybe(text(REGISTRY)));
  };

  need("owner", state.owner, maybe(text(ADDRESS)));
  need("ownerOrgId", state.ownerOrgId, maybe(text(ID)));
  list("orgOperators", state.orgOperators, () => undefined);
  if (Array.isArray(state.orgOperators) && !state.orgOperators.every(text(ADDRESS))) {
    problems.push("orgOperators");
  }
  need("label", state.label, maybe(text(ONE_LINE)));
  need("genericSubdomain", state.genericSubdomain, maybe((v) => text(SUBDOMAIN)(v) && !RESERVED.has(v as string)));
  need("genericBaseDomain", state.genericBaseDomain, maybe((v) => v === BASE_DOMAIN));
  need("customDomain.domain", state.customDomain?.domain, maybe((v) => text(DOMAIN)(v) && !isReserved(v as string)));
  need("defaultPackageRegistry", state.defaultPackageRegistry, maybe(text(REGISTRY)));
  need("runtimeConfig", state.runtimeConfig, maybe((v) => typeof v === "string"));
  need("studioInstanceId", state.studioInstanceId, maybe(text(ID)));

  list("services", state.services, (path, s) => {
    need(`${path}.type`, s.type, text(SERVICE_TYPE, 64));
    need(`${path}.prefix`, s.prefix, maybe(text(LABEL)));
    need(`${path}.version`, s.version, maybe(text(VERSION)));
    if (!s.config) return;
    pkg(`${path}.config.package`, s.config.package ?? {});
    need(`${path}.config.serviceCommand`, s.config.serviceCommand, maybe(text(ONE_LINE, 2000)));
    variables(`${path}.config.env`, s.config.env);
  });
  list("packages", state.packages, pkg);

  need("fusion.image", state.fusion?.image, maybe(text(IMAGE)));
  need("fusion.autoUpdateTagPattern", state.fusion?.autoUpdateTagPattern, maybe(text(ONE_LINE, 120)));
  variables("fusion.env", state.fusion?.env);

  need("app.appId", state.app?.appId, maybe(text(ID)));
  need("app.gitRef", state.app?.gitRef, maybe(text(GIT_REF)));
  need("app.imageProject", state.app?.imageProject, maybe(text(PROJECT)));
  need("managedBy.appId", state.managedBy?.appId, maybe(text(ID)));
  need("managedBy.rootLicenseId", state.managedBy?.rootLicenseId, maybe(text(ID)));
  need("managedBy.templateId", state.managedBy?.templateId, maybe(text(ID)));
  return problems;
}

/** What of an environment its host names follow from. */
export type HostState = Pick<
  VetraCloudEnvironmentState,
  "genericSubdomain" | "customDomain" | "services"
>;

/** Every host an environment can come to serve, whatever is turned on in it. */
export function environmentHosts(state: HostState): string[] {
  const prefixes = new Set(["connect", "switchboard", "fusion"]);
  for (const s of state.services ?? []) if (s.prefix) prefixes.add(s.prefix);
  const hosts: string[] = [];
  if (state.genericSubdomain) {
    hosts.push(`${state.genericSubdomain}.${BASE_DOMAIN}`);
    for (const p of prefixes) hosts.push(`${state.genericSubdomain}-${p}.${BASE_DOMAIN}`);
  }
  if (state.customDomain?.enabled && state.customDomain.domain) {
    hosts.push(state.customDomain.domain);
    for (const p of prefixes) hosts.push(`${p}.${state.customDomain.domain}`);
  }
  return hosts.map((h) => h.toLowerCase());
}

/** The first host an environment would share with one of the others, or null. */
export function sharedHost(state: HostState, others: Array<{ id: string; state: HostState }>): string | null {
  const taken = new Set(others.flatMap((o) => environmentHosts(o.state)));
  return environmentHosts(state).find((h) => taken.has(h)) ?? null;
}
