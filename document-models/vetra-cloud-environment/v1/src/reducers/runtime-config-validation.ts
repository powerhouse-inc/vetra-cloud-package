// JSON-Schema validation for the Connect runtime config stored on
// `VetraCloudEnvironmentState.runtimeConfig`.
//
// This is the operator-editable subset of powerhouse.config.json — the same
// shape that `PH_CONNECT_CONFIG_JSON` carries and that the connect entrypoint
// deep-merges into /dist/powerhouse.config.json: the `connect.*` block plus the
// top-level `packageRegistryUrl`. The build-stamped fields (schemaVersion,
// packages, localPackage) are NOT operator-editable and are intentionally not
// part of this shape.
//
// Runs inside the SET_RUNTIME_CONFIG reducer (pure + synchronous — ajv
// compile/validate is sync and side-effect-free), so a malformed config is
// rejected before it can ever persist and reach the rendered values.yaml.
//
// CONNECT_SUBSCHEMA mirrors `runtimeConfigSchema.properties.connect` and the
// top-level `packageRegistryUrl` from
// `@powerhousedao/builder-tools/connect-utils/runtime-config-schema.ts`
// (powerhouse monorepo, branch `feat/connect-config-json-2`). Bundled here so
// the document model stays self-contained (it loads in both Switchboard and the
// browser). Keep in sync with that upstream schema when it changes.

import { Ajv } from "ajv";
import type { ErrorObject, ValidateFunction } from "ajv";

const CONNECT_SUBSCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    branding: {
      type: "object",
      additionalProperties: false,
      properties: {
        appName: { type: "string" },
        homeBackground: { type: ["string", "null"] },
      },
    },
    app: {
      type: "object",
      additionalProperties: false,
      properties: {
        logLevel: {
          type: "string",
          enum: ["debug", "info", "warn", "error"],
          default: "info",
        },
        basePath: { type: "string", default: "/" },
        workflowsEnabled: { type: "boolean", default: false },
        // Connect shows its sign-in gate on every page while nobody is
        // signed in (Powerhouse connect.app.requireSignIn).
        requireSignIn: { type: "boolean", default: false },
      },
    },
    packages: {
      type: "object",
      additionalProperties: false,
      properties: {
        externalEnabled: { type: "boolean", default: true },
        liveReload: { type: "boolean", default: false },
      },
    },
    drives: {
      type: "object",
      additionalProperties: false,
      properties: {
        allowAddDrive: { type: "boolean", default: true },
        defaultDrives: {
          type: "array",
          default: [],
          items: {
            type: "object",
            additionalProperties: false,
            required: ["url"],
            properties: {
              url: { type: "string" },
              name: { type: ["string", "null"] },
              icon: { type: ["string", "null"] },
              // Client mode: which of instance.remoteBackends serves it, and
              // `sync: false` for no copy in the browser.
              backend: { type: "string", minLength: 1 },
              sync: { type: "boolean" },
            },
          },
        },
        preserveStrategy: {
          type: "string",
          enum: ["preserve-all", "preserve-by-url-and-detach"],
        },
        sections: {
          type: "object",
          additionalProperties: false,
          properties: {
            remote: {
              type: "object",
              additionalProperties: false,
              properties: {
                enabled: { type: "boolean", default: true },
                allowAdd: { type: "boolean", default: true },
                allowDelete: { type: "boolean", default: true },
              },
            },
            local: {
              type: "object",
              additionalProperties: false,
              properties: {
                enabled: { type: "boolean", default: true },
                allowAdd: { type: "boolean", default: true },
                allowDelete: { type: "boolean", default: true },
              },
            },
          },
        },
      },
    },
    renown: {
      type: "object",
      additionalProperties: false,
      properties: {
        url: { type: "string", default: "https://www.renown.id" },
        networkId: { type: "string", default: "eip155" },
        chainId: { type: "number", default: 1 },
      },
    },
    // Which reactor Connect runs, and where. "router" is its client mode: it
    // reads and writes shared drives on the Switchboards listed here. Mirrors
    // `connectRuntimeInstanceSchema` of @powerhousedao/shared, which the
    // published runtime-config.schema.json leaves out.
    // `router.newDrives` isn't taken: with it, a drive that somebody makes
    // would no longer stay in their own browser.
    instance: {
      type: "object",
      additionalProperties: false,
      properties: {
        namespace: { type: ["string", "null"], default: null },
        reactorWorker: { type: "boolean", default: false },
        reactorClient: {
          type: "string",
          enum: ["in-process", "worker", "remote", "router"],
        },
        remoteBackends: {
          type: "array",
          items: {
            type: "object",
            additionalProperties: false,
            required: ["name", "url"],
            properties: {
              name: { type: "string", minLength: 1 },
              // The address of any drive on it.
              url: { type: "string", minLength: 1 },
              requestTimeoutMs: { type: "integer", minimum: 1 },
              breaker: {
                anyOf: [
                  { const: false },
                  {
                    type: "object",
                    additionalProperties: false,
                    properties: {
                      failures: { type: "integer", minimum: 1 },
                      openMs: { type: "integer", minimum: 0 },
                    },
                  },
                ],
              },
              realtime: { type: "boolean" },
            },
          },
        },
      },
    },
    // The reactor's own permission checks. They have to be the same here and on
    // the Switchboard (REACTOR_DOCUMENT_DECISIONS, REACTOR_AUTH_*), or the two
    // judge the same change differently. Each needs the one before it.
    reactor: {
      type: "object",
      additionalProperties: false,
      properties: {
        featureFlags: {
          type: "object",
          additionalProperties: false,
          properties: {
            documentDecisions: { type: "boolean", default: false },
            authEnforcement: { type: "boolean", default: false },
            authGroups: { type: "boolean", default: false },
            authConditions: { type: "boolean", default: false },
          },
        },
      },
    },
    sentry: {
      type: "object",
      additionalProperties: false,
      properties: {
        dsn: { type: ["string", "null"], default: null },
        env: { type: "string", default: "dev" },
        tracing: { type: "boolean", default: false },
      },
    },
  },
} as const;

// The operator-editable powerhouse.config.json partial: the connect.* block +
// the top-level packageRegistryUrl (+ optional $schema). All optional, so a
// partial override validates. Unknown top-level keys are rejected so a typo
// can't silently end up in PH_CONNECT_CONFIG_JSON.
export const BUNDLED_RUNTIME_CONFIG_SCHEMA = {
  $schema: "http://json-schema.org/draft-07/schema#",
  $id: "https://powerhouse.inc/schemas/powerhouse.config.editable.json",
  title: "Powerhouse Connect runtime configuration — operator-editable subset",
  type: "object",
  additionalProperties: false,
  properties: {
    $schema: { type: "string" },
    packageRegistryUrl: { type: "string" },
    connect: CONNECT_SUBSCHEMA,
  },
} as const;

export type RuntimeConfigIssue = { path: string; message: string };

export type ValidationResult =
  | { ok: true }
  | { ok: false; issues: RuntimeConfigIssue[] };

const ajv = new Ajv({ allErrors: true, strict: false });
const validate: ValidateFunction = ajv.compile(
  BUNDLED_RUNTIME_CONFIG_SCHEMA as unknown as Record<string, unknown>,
);

/**
 * Validate the operator-editable runtime-config partial (connect.* +
 * packageRegistryUrl). An empty object `{}` passes (it means "clear all
 * overrides, fall back to bundled defaults"); anything else must conform.
 */
export function validateRuntimeConfig(json: unknown): ValidationResult {
  if (validate(json)) {
    const issues = clientModeIssues(json as EditableConfig);
    return issues.length > 0 ? { ok: false, issues } : { ok: true };
  }
  const issues: RuntimeConfigIssue[] = (validate.errors ?? []).map(
    (e: ErrorObject) => ({
      path: e.instancePath || "/",
      message: `${e.message ?? "invalid"} (${JSON.stringify(e.params)})`,
    }),
  );
  return { ok: false, issues };
}

type EditableConfig = {
  connect?: {
    instance?: { reactorClient?: string; remoteBackends?: { name: string }[] };
    drives?: { defaultDrives?: { backend?: string; sync?: boolean }[] };
  };
};

/**
 * What the schema can't say: settings of the client mode that don't fit
 * together. Connect wouldn't open with them, or would go on copying a drive.
 */
function clientModeIssues({ connect }: EditableConfig): RuntimeConfigIssue[] {
  const issues: RuntimeConfigIssue[] = [];
  const at = "/connect/instance/remoteBackends";
  const names = new Set<string>();
  for (const [i, { name }] of (
    connect?.instance?.remoteBackends ?? []
  ).entries()) {
    if (names.has(name)) {
      const message = `"${name}" is there already`;
      issues.push({ path: `${at}/${i}/name`, message });
    }
    names.add(name);
  }
  if (connect?.instance?.reactorClient === "router" && names.size === 0) {
    issues.push({ path: at, message: "the router needs at least one" });
  }
  for (const [i, { backend, sync }] of (
    connect?.drives?.defaultDrives ?? []
  ).entries()) {
    const path = `/connect/drives/defaultDrives/${i}`;
    if (backend !== undefined && !names.has(backend)) {
      const message = `there is no "${backend}" among connect.instance.remoteBackends`;
      issues.push({ path: `${path}/backend`, message });
    }
    if (sync === false && backend === undefined) {
      const message = "false needs a backend that serves the drive";
      issues.push({ path: `${path}/sync`, message });
    }
  }
  return issues;
}
