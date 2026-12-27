import type { DocumentChangeType } from "@powerhousedao/reactor";

/**
 * Runtime values of @powerhousedao/reactor that the subgraphs need.
 *
 * Copied, not imported: `ph-cli build` (6.3) keeps the reactor external, and a
 * switchboard that loads this package from the registry installs nothing, so a
 * runtime import would stop every subgraph and processor from loading. The
 * test next to this file fails when a copy differs from the reactor's own.
 */
export const REACTOR_SCHEMA = "reactor";

export const DOCUMENT_CHANGE = {
  Created: "created",
  Deleted: "deleted",
  Updated: "updated",
} as const satisfies Partial<Record<keyof typeof DocumentChangeType, `${DocumentChangeType}`>>;
