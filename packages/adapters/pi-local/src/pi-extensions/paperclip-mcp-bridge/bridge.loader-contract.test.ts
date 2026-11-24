/**
 * Loader ⇄ package boundary contract (slice A of MUR-3791), with the package's default
 * export mocked: proves the loader hands the package a Proxy over pi that carries
 * `getMcpServers()` (the hook pi reads on pi 0.74), the exact registered-server entries,
 * and a `globalConfigPath` pointing at a file that does not exist (G1 global switch) —
 * and that nothing is handed over at all when the run-scoped config is invalid.
 */

import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const factoryCalls: Array<{ pi: unknown; paths: { globalConfigPath?: string } | undefined }> = [];

vi.mock("pi-mcp-extension/src/index.ts", () => ({
  default: async (pi: unknown, paths?: { globalConfigPath?: string }) => {
    factoryCalls.push({ pi, paths });
  },
}));

const { default: factory, toRegisteredServerEntries } = await import("./index.js");

const ENV_VAR = "PAPERCLIP_MCP_BRIDGE_CONFIG";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "paperclip-mcp-bridge-contract-"));
  factoryCalls.length = 0;
  delete process.env[ENV_VAR];
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe("loader hands the package a governed proxy (package mocked)", () => {
  it("passes a pi proxy exposing getMcpServers() with bearer-header eager entries and a nonexistent globalConfigPath", async () => {
    const servers = [
      { name: "alpha", url: "http://127.0.0.1:1/mcp", token: "tok-alpha-1", connectionId: "c1" },
      { name: "beta", url: "http://127.0.0.1:2/mcp", token: "tok-beta-2", connectionId: "c2" },
    ];
    process.env[ENV_VAR] = join(dir, "config.json");
    writeFileSync(process.env[ENV_VAR], JSON.stringify({ version: 1, servers }), { mode: 0o600 });

    const basePi = {
      on: () => () => {},
      registerTool: () => {},
      registerCommand: () => {},
      getActiveTools: () => [],
      getAllTools: () => [],
    };
    await expect(factory(basePi as never)).resolves.toBeUndefined();

    expect(factoryCalls).toHaveLength(1);
    const { pi, paths } = factoryCalls[0]!;

    // Proxy: not the stub itself, and it adds getMcpServers() (pi 0.74 has none).
    expect(pi).not.toBe(basePi);
    const proxied = pi as { getMcpServers: () => Array<Record<string, unknown>> };
    expect(typeof proxied.getMcpServers).toBe("function");

    const entries = proxied.getMcpServers();
    expect(entries).toEqual(toRegisteredServerEntries(servers));
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({
      name: "alpha",
      config: {
        transport: "streamable-http",
        url: "http://127.0.0.1:1/mcp",
        headers: { Authorization: "Bearer tok-alpha-1" },
        lifecycle: "eager",
      },
    });
    expect(entries[1]).toMatchObject({
      name: "beta",
      config: {
        transport: "streamable-http",
        url: "http://127.0.0.1:2/mcp",
        headers: { Authorization: "Bearer tok-beta-2" },
        lifecycle: "eager",
      },
    });

    // G1 global switch: the package must never read the shared ~/.pi/agent/mcp.json.
    expect(paths).toBeDefined();
    expect(paths!.globalConfigPath).toBeDefined();
    expect(existsSync(paths!.globalConfigPath!)).toBe(false);
    expect(paths!.globalConfigPath).toContain("paperclip-mcp-bridge-no-global");
  });

  it("never reaches the package when the config is missing or invalid", async () => {
    const { lines } = (() => {
      const captured: string[] = [];
      vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
        captured.push(args.map((a) => String(a)).join(" "));
      });
      return { lines: captured };
    })();

    // Missing env.
    await expect(factory({} as never)).resolves.toBeUndefined();
    expect(factoryCalls).toHaveLength(0);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toBe("[paperclip-mcp-bridge] PAPERCLIP_MCP_BRIDGE_CONFIG is not set");

    // Invalid version.
    process.env[ENV_VAR] = join(dir, "config.json");
    writeFileSync(process.env[ENV_VAR], JSON.stringify({ version: 9, servers: [] }));
    await expect(factory({} as never)).resolves.toBeUndefined();
    expect(factoryCalls).toHaveLength(0);
    expect(lines).toHaveLength(2);
    expect(lines[1]).toBe("[paperclip-mcp-bridge] unsupported config version (expected 1)");

    vi.mocked(console.error).mockRestore();
  });
});
