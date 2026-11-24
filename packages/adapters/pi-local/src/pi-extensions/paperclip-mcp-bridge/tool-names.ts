import { createHash } from "node:crypto";

/**
 * Maximum length of a bridged tool name registered with Pi.
 *
 * Mirrors the deterministic-hash approach of `server/src/services/mcp-tool-names.ts`
 * (which copies rules/constants instead of importing from `server/`): overflow and
 * collisions are resolved with a 16-hex-char sha256 suffix over the raw identity.
 */
export const MAX_BRIDGE_TOOL_NAME_LENGTH = 64;

/** Length of the sha256 hex suffix used for overflow and collision handling. */
export const BRIDGE_TOOL_NAME_HASH_LENGTH = 16;

/**
 * Replace every character outside `[A-Za-z0-9_-]` one-for-one with `_`,
 * so the mapping is deterministic and reversible in length.
 */
export function sanitizeBridgeToolNamePart(part: string): string {
  return part.replace(/[^A-Za-z0-9_-]/g, "_");
}

/** sha256 over the JSON-encoded raw identity, first 16 hex chars (same rule as the server). */
function hashIdentity(identity: readonly string[]): string {
  return createHash("sha256")
    .update(JSON.stringify(identity))
    .digest("hex")
    .slice(0, BRIDGE_TOOL_NAME_HASH_LENGTH);
}

/**
 * Deterministic bridged tool name for a gateway `<server>_<tool>` pair.
 *
 * - Base name is `<sanitized server>_<sanitized tool>` (charset `[A-Za-z0-9_-]`).
 * - If the base fits in 64 chars and is not taken, it is returned as-is.
 * - Otherwise (too long or already taken) a `"-<16 hex>"` suffix derived from the
 *   raw `[server, tool]` identity is appended, truncated to 64 chars total.
 *   The result stays deterministic for a given server/tool pair and taken-set.
 */
export function bridgeToolName(server: string, tool: string, taken: ReadonlySet<string>): string {
  const serverPart = sanitizeBridgeToolNamePart(server) || "server";
  const toolPart = sanitizeBridgeToolNamePart(tool) || "tool";
  const base = `${serverPart}_${toolPart}`;
  if (base.length <= MAX_BRIDGE_TOOL_NAME_LENGTH && !taken.has(base)) return base;
  const suffix = `-${hashIdentity([server, tool])}`;
  const stem = base.slice(0, MAX_BRIDGE_TOOL_NAME_LENGTH - suffix.length);
  return `${stem}${suffix}`;
}
