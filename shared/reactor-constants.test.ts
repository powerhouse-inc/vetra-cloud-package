import * as reactor from "@powerhousedao/reactor";
import { describe, expect, it } from "vitest";
import { DOCUMENT_CHANGE, REACTOR_SCHEMA } from "./reactor-constants.js";

describe("copies of the reactor's runtime constants", () => {
  it("match the installed reactor", () => {
    expect(REACTOR_SCHEMA).toBe(reactor.REACTOR_SCHEMA);
    expect(DOCUMENT_CHANGE).toEqual({
      Created: reactor.DocumentChangeType.Created,
      Deleted: reactor.DocumentChangeType.Deleted,
      Updated: reactor.DocumentChangeType.Updated,
    });
  });
});
