import {
  buildASTSchema,
  isEnumType,
  isInputObjectType,
  isListType,
  isNonNullType,
  type DocumentNode,
  type GraphQLInputType,
  type GraphQLObjectType,
  type GraphQLSchema,
} from "graphql";
import { createResolvers as apps } from "../vetra-apps/resolvers.js";
import { schema as appsSchema } from "../vetra-apps/schema.js";
import { createResolvers as observability } from "../vetra-cloud-observability/resolvers.js";
import { schema as observabilitySchema } from "../vetra-cloud-observability/schema.js";
import { createResolvers as secrets } from "../vetra-cloud-secrets/resolvers.js";
import { schema as secretsSchema } from "../vetra-cloud-secrets/schema.js";
import { createResolvers as githubAuth } from "../vetra-github-auth/resolvers.js";
import { schema as githubAuthSchema } from "../vetra-github-auth/schema.js";
import { createResolvers as housekeeping } from "../vetra-housekeeping/resolvers.js";
import { schema as housekeepingSchema } from "../vetra-housekeeping/schema.js";
import { mergeResolvers } from "../vetra-licensing/merge-resolvers.js";
import { createPublisherResolvers } from "../vetra-licensing/publisher-resolvers.js";
import { createReleaseResolvers } from "../vetra-licensing/releases-resolvers.js";
import { createResolvers as licensing } from "../vetra-licensing/resolvers.js";
import { schema as licensingSchema } from "../vetra-licensing/schema.js";
import { createSubscriptionResolvers } from "../vetra-licensing/subscriptions-resolvers.js";
import { createLlmResolvers } from "../vetra-llm/resolvers.js";
import { schema as llmSchema } from "../vetra-llm/schema.js";
import { createResolvers as studioPool } from "../vetra-studio-pool/resolvers.js";
import { schema as studioPoolSchema } from "../vetra-studio-pool/schema.js";

/**
 * Calls every query and every mutation of every subgraph without a sign-in and
 * watches whether it gets as far as a database, a service or the cluster. One
 * that does has no check in front of its data.
 *
 * A new field that has to answer everybody goes into PUBLIC, with the reason.
 */
const PUBLIC: Record<string, string> = {
  "Query.packageInstallCounts": "totals per package, no environment",
  "Query.vetraEnvironmentHostKnown": "yes or no for a host the caller already has",
  "Query.latestRelease": "the version tag of Vetra's own images",
  "Query.viewer": "who the caller is: nobody",
  "Mutation.notifyNewImageRelease": "checks the release pipeline's shared secret",
  "VetraHousekeepingQueries.studioPowerState": "asleep or awake; owner and id stay hidden",
  "VetraHousekeepingMutations.wakeStudio": "a visitor of a sleeping host wakes it",
  "VetraStudioPoolQueries.config": "the subgraph's version",
  "VetraSubscriptionsQueries.directory": "the public list of apps",
  "VetraSubscriptionsQueries.inviteCode": "whether a code the caller has is valid",
  "VetraLicensingMutations.reportUserStat": "checks the environment's reporting token",
};

const REFUSED = /UNAUTHENTICATED|Unauthenticated|FORBIDDEN/;

/** Everything a resolver could reach. Calling anything on it is recorded. */
function outside(reached: string[], path: string): any {
  return new Proxy(() => {}, {
    get: (_t, key) =>
      typeof key === "symbol" || key === "then"
        ? undefined
        : outside(reached, `${path}.${key}`),
    apply: () => {
      reached.push(path);
      throw new Error(`REACHED ${path}`);
    },
  });
}

function sample(type: GraphQLInputType): unknown {
  if (isNonNullType(type)) return sample(type.ofType);
  if (isListType(type)) return [sample(type.ofType)];
  if (isEnumType(type)) return type.getValues()[0].value;
  if (isInputObjectType(type)) {
    return Object.fromEntries(
      Object.values(type.getFields()).map((f) => [f.name, sample(f.type)]),
    );
  }
  switch (type.name) {
    case "Int":
    case "Float":
      return 1;
    case "Boolean":
      return true;
    default:
      return "x";
  }
}

const now = () => "2026-12-28T00:00:00.000Z";
const silent = { info() {}, warn() {}, error() {}, debug() {} };

type Make = (out: (path: string) => any) => Record<string, any>;
const SUBGRAPHS: Record<string, { schema: DocumentNode; make: Make }> = {
  "vetra-apps": {
    schema: appsSchema,
    make: (out) =>
      apps(
        new Proxy(
          { cfg: { vetraAppUrl: "https://vetra.test" }, logger: silent, now: () => new Date(now()) },
          { get: (t: any, k: string) => t[k] ?? out(k) },
        ),
      ),
  },
  "vetra-cloud-observability": {
    schema: observabilitySchema,
    make: (out) =>
      observability(out("db"), {
        prometheusUrl: "http://prometheus.test",
        lokiUrl: "http://loki.test",
        envDb: out("envDb"),
        dispatch: out("dispatch"),
        access: out("access"),
        dumpDeps: { repo: out("dumps"), restores: out("restores"), envDb: out("envDb") },
        restartDeps: { envDb: out("envDb"), k8s: out("k8s") },
      } as never),
  },
  "vetra-cloud-secrets": {
    schema: secretsSchema,
    make: (out) =>
      secrets(out("db"), out("transit"), {
        tenantEnvironments: out("tenantEnvironments"),
        access: out("access"),
        tenantWait: { timeoutMs: 0, intervalMs: 1 },
      }),
  },
  "vetra-github-auth": {
    schema: githubAuthSchema,
    make: (out) => githubAuth(out("db"), silent as never),
  },
  "vetra-housekeeping": {
    schema: housekeepingSchema,
    make: (out) =>
      housekeeping({
        powerState: out("powerState"),
        sleep: out("sleep"),
        wake: out("wake"),
        studioActivity: out("studioActivity"),
        readyStudios: out("readyStudios"),
      }),
  },
  "vetra-licensing": {
    schema: licensingSchema,
    make: (out) => {
      const deps = licensingDeps(out);
      return [
        createPublisherResolvers(deps),
        createReleaseResolvers(deps),
        createSubscriptionResolvers(deps),
      ].reduce((all, more) => mergeResolvers(all as never, more as never), licensing(deps) as never);
    },
  },
  "vetra-llm": {
    schema: llmSchema,
    make: (out) =>
      createLlmResolvers(
        new Proxy({ logger: silent } as any, { get: (t, k: string) => t[k] ?? out(k) }),
      ),
  },
  "vetra-studio-pool": {
    schema: studioPoolSchema,
    make: (out) => studioPool({ claim: out("claim"), version: "test" } as never),
  },
};

function licensingDeps(out: (path: string) => any): any {
  return new Proxy(
    { cfg: { enabled: true }, now, logger: silent },
    { get: (t: any, k: string) => t[k] ?? out(k) },
  );
}

/** `extend type Query` becomes the Query itself: each subgraph stands alone here. */
function build(doc: DocumentNode): GraphQLSchema {
  const defined = new Set(
    doc.definitions.flatMap((d) => (d.kind === "ObjectTypeDefinition" ? [d.name.value] : [])),
  );
  return buildASTSchema(
    {
      ...doc,
      definitions: doc.definitions.map((d) =>
        d.kind === "ObjectTypeExtension" && !defined.has(d.name.value)
          ? { ...d, kind: "ObjectTypeDefinition" as never }
          : d,
      ),
    } as DocumentNode,
    { assumeValid: true },
  );
}

/** Root fields, and the fields of the namespace types that hang off them. */
function fieldsOf(schema: GraphQLSchema): { type: GraphQLObjectType; name: string }[] {
  const out: { type: GraphQLObjectType; name: string }[] = [];
  for (const root of [schema.getQueryType(), schema.getMutationType()]) {
    for (const field of Object.values(root?.getFields() ?? {})) {
      const named = isNonNullType(field.type) ? field.type.ofType : field.type;
      const namespace = /(Queries|Mutations)$/.test(String(named));
      if (!namespace) out.push({ type: root!, name: field.name });
      else {
        for (const inner of Object.keys((named as GraphQLObjectType).getFields())) {
          out.push({ type: named as GraphQLObjectType, name: inner });
        }
      }
    }
  }
  return out;
}

const seen = new Set<string>();

describe.each(Object.entries(SUBGRAPHS))("%s without a sign-in", (_name, { schema, make }) => {
  const built = build(schema);
  const fields = fieldsOf(built);

  it("has queries or mutations to ask", () => {
    expect(fields.length).toBeGreaterThan(0);
  });

  it.each(fields.map((f) => [`${f.type.name}.${f.name}`, f] as const))(
    "%s gives nothing",
    async (id, { type, name }) => {
      const reached: string[] = [];
      let answer: unknown;
      let refusal: (Error & { extensions?: { code?: string } }) | undefined;
      vi.stubGlobal("fetch", (url: unknown) => {
        reached.push(`fetch ${String(url)}`);
        throw new Error("REACHED fetch");
      });
      try {
        const resolver = make((path) => outside(reached, path))[type.name]?.[name];
        expect(resolver, `${id} has no resolver`).toBeTypeOf("function");
        const args = Object.fromEntries(
          type.getFields()[name].args.map((a) => [a.name, a.name === "host" ? "a.vetra.io" : sample(a.type)]),
        );
        try {
          answer = await resolver(undefined, args, { headers: {} });
        } catch (err) {
          refusal = err as Error & { extensions?: { code?: string } };
        }
      } finally {
        vi.unstubAllGlobals();
      }
      if (id in PUBLIC) {
        seen.add(id);
        return;
      }
      expect(reached).toEqual([]);
      // Refused because nobody is signed in, not because of an argument; or an
      // answer that holds nothing.
      if (refusal) {
        expect(`${refusal.extensions?.code} ${refusal.name} ${refusal.message}`).toMatch(REFUSED);
      } else {
        expect(answer ?? []).toEqual([]);
      }
    },
  );
});

it("lists no public field that no longer exists", () => {
  expect(Object.keys(PUBLIC).filter((id) => !seen.has(id))).toEqual([]);
});
