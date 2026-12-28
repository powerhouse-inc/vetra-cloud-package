import { describe, expect, it } from "vitest";
import { validateRuntimeConfig } from "../src/reducers/runtime-config-validation.js";

const withFlags = (featureFlags: unknown) => ({
  connect: { reactor: { featureFlags } },
});

describe("the reactor's permission flags for Connect", () => {
  it("can be turned on", () => {
    const flags = {
      documentDecisions: true,
      authEnforcement: true,
      authGroups: true,
      authConditions: true,
    };
    expect(validateRuntimeConfig(withFlags(flags))).toStrictEqual({ ok: true });
  });

  it.each([{ authEnforcment: true }, { authEnforcement: "true" }])(
    "are refused if misspelt or no boolean: %j",
    (flags) => {
      expect(validateRuntimeConfig(withFlags(flags)).ok).toBe(false);
    },
  );

  it("open nothing else of the reactor's settings", () => {
    const config = { connect: { reactor: { storage: "memory" } } };
    expect(validateRuntimeConfig(config).ok).toBe(false);
  });
});
