import { describe, expect, it } from "vitest";
import { buildASTSchema, isEnumType } from "graphql";
import { argoHealth, argoSync } from "../argo-status.js";
import { schema } from "../schema.js";

const built = buildASTSchema(schema);
const values = (name: string) => {
  const type = built.getType(name);
  if (!isEnumType(type)) throw new Error(`${name} is no enum`);
  return type.getValues().map((v) => v.name);
};

describe("Argo's status in the API", () => {
  // Argo CD calls an environment with a sleeping database "Suspended". One such
  // row made the API refuse the whole list of environments.
  it("knows an environment that sleeps", () => {
    expect(values("ArgoHealthStatus")).toContain("SUSPENDED");
    expect(argoHealth("SUSPENDED")).toBe("SUSPENDED");
  });

  it("answers UNKNOWN for a word the schema doesn't have", () => {
    expect(argoHealth("SOMETHING_NEW")).toBe("UNKNOWN");
    expect(argoSync("SOMETHING_NEW")).toBe("UNKNOWN");
  });

  it("keeps every word of the schema, and null where nothing is known", () => {
    for (const v of values("ArgoHealthStatus")) expect(argoHealth(v)).toBe(v);
    for (const v of values("ArgoSyncStatus")) expect(argoSync(v)).toBe(v);
    expect(argoHealth(null)).toBeNull();
    expect(argoSync(undefined)).toBeNull();
  });
});
