import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  BRIDGE_TOOL_NAME_HASH_LENGTH,
  MAX_BRIDGE_TOOL_NAME_LENGTH,
  bridgeToolName,
  sanitizeBridgeToolNamePart,
} from "./tool-names.js";

/** Same rule as server/src/services/mcp-tool-names.ts: sha256 over JSON identity, 16 hex chars. */
function expectedHash(identity: readonly string[]): string {
  return createHash("sha256").update(JSON.stringify(identity)).digest("hex").slice(0, BRIDGE_TOOL_NAME_HASH_LENGTH);
}

describe("sanitizeBridgeToolNamePart", () => {
  it("keeps [A-Za-z0-9_-] characters unchanged", () => {
    expect(sanitizeBridgeToolNamePart("Gateway_1-alphaBeta")).toBe("Gateway_1-alphaBeta");
  });

  it("replaces every other character one-for-one with underscore", () => {
    expect(sanitizeBridgeToolNamePart("Gateway A.pipeline!")).toBe("Gateway_A_pipeline_");
    expect(sanitizeBridgeToolNamePart("echo/#1")).toBe("echo__1");
  });
});

describe("bridgeToolName (test a: name mapping, 64 cap, collision suffix)", () => {
  it("maps a simple pair to <server>_<tool>", () => {
    expect(bridgeToolName("gateway", "echo", new Set<string>())).toBe("gateway_echo");
  });

  it("sanitizes both parts and joins with a single underscore", () => {
    expect(bridgeToolName("my server.tools", "echo/#1", new Set<string>())).toBe("my_server_tools_echo__1");
  });

  it("falls back to server/tool placeholders for empty parts", () => {
    expect(bridgeToolName("", "", new Set<string>())).toBe("server_tool");
  });

  it("caps names at 64 chars with a deterministic hash suffix when too long", () => {
    const name = bridgeToolName("s".repeat(70), "t".repeat(10), new Set<string>());
    expect(name).toHaveLength(MAX_BRIDGE_TOOL_NAME_LENGTH);
    expect(name).toMatch(new RegExp(`^[A-Za-z0-9_-]{47}-[0-9a-f]{${BRIDGE_TOOL_NAME_HASH_LENGTH}}$`));
    expect(bridgeToolName("s".repeat(70), "t".repeat(10), new Set<string>())).toBe(name);
  });

  it("resolves collisions deterministically with the identity hash suffix", () => {
    const taken = new Set(["gateway_echo"]);
    const name = bridgeToolName("gateway", "echo", taken);
    expect(name).toBe(`gateway_echo-${expectedHash(["gateway", "echo"])}`);
    expect(name.length).toBeLessThanOrEqual(MAX_BRIDGE_TOOL_NAME_LENGTH);
    // Same call again (same taken-set) yields the same name; the result is a valid tool name.
    expect(bridgeToolName("gateway", "echo", taken)).toBe(name);
    expect(name).toMatch(/^[A-Za-z0-9_-]+$/);
  });

  it("caps a colliding long name at 64 chars with the hash suffix", () => {
    const server = "s".repeat(70);
    const taken = new Set<string>();
    const first = bridgeToolName(server, "echo", taken);
    taken.add(first);
    const second = bridgeToolName(server, "echo", taken);
    expect(second).toHaveLength(MAX_BRIDGE_TOOL_NAME_LENGTH);
    expect(second.endsWith(`-${expectedHash([server, "echo"])}`)).toBe(true);
    expect(second.startsWith(first.slice(0, 47))).toBe(true);
  });

  it("produces distinct names for distinct pairs sharing a truncated prefix", () => {
    const taken = new Set<string>();
    const a = bridgeToolName("long".repeat(30), "alpha", taken);
    const b = bridgeToolName("long".repeat(30), "beta", taken);
    expect(a).not.toBe(b);
    expect(b.startsWith(a.slice(0, 47))).toBe(true);
    expect(b.endsWith(`-${expectedHash(["long".repeat(30), "beta"])}`)).toBe(true);
  });
});
