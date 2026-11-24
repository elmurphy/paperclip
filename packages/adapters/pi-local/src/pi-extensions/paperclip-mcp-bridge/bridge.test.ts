/**
 * Tests for the paperclip-mcp-bridge loader (slice A of MUR-3791).
 *
 * Runs the REAL `pi-mcp-extension` against a stub ExtensionAPI (the same jiti-loadable
 * TypeScript sources pi executes; vitest's vite pipeline transforms them and resolves the
 * package's own deps, with `typebox` provided as a devDependency because only pi's jiti
 * alias supplies it at runtime).
 *
 * Coverage:
 * (a) bad/missing run-scoped config → nothing registered, exactly ONE stderr line, no throw;
 * (b) valid config → the proxied getMcpServers() entries carry the bearer header and
 *     `lifecycle: "eager"`, and the real package consumes them (mcp_status rows);
 * (c) token redaction in emitted errors;
 * (d) G1: a foreign `<cwd>/.pi/mcp.json` is never read nor connected (real package against
 *     recording HTTP servers).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, type Server, type IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import factory, {
  loadBridgeConfig,
  redactBridgeSecrets,
  toRegisteredServerEntries,
  wrapBridgeContext,
  type PaperclipMcpBridgeServer,
} from "./index.js";

const ENV_VAR = "PAPERCLIP_MCP_BRIDGE_CONFIG";
const TOKEN = "test-token-123";

interface StubPi {
  pi: Record<string, unknown>;
  tools: Array<{ name: string }>;
  commands: string[];
  handlers: Record<string, Array<(evt: unknown, ctx: unknown) => unknown>>;
}

function stubPi(): StubPi {
  const tools: Array<{ name: string }> = [];
  const commands: string[] = [];
  const handlers: Record<string, Array<(evt: unknown, ctx: unknown) => unknown>> = {};
  const pi: Record<string, unknown> = {
    on(event: string, handler: (evt: unknown, ctx: unknown) => unknown) {
      (handlers[event] ??= []).push(handler);
      return () => {};
    },
    registerTool(tool: { name: string }) {
      tools.push(tool);
    },
    registerCommand(name: string) {
      commands.push(name);
    },
    getActiveTools: () => [],
    getAllTools: () => [],
  };
  return { pi, tools, commands, handlers };
}

function spyStderr(): { lines: string[]; restore: () => void } {
  const lines: string[] = [];
  const spy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
    lines.push(args.map((a) => String(a)).join(" "));
  });
  return { lines, restore: () => spy.mockRestore() };
}

function makeConfig(servers: PaperclipMcpBridgeServer[]): string {
  return JSON.stringify({ version: 1, servers });
}

function writeConfig(dir: string, content: string): string {
  const path = join(dir, "config.json");
  writeFileSync(path, content, { mode: 0o600 });
  return path;
}

/** Recording JSON-RPC HTTP server: counts requests, always answers with an error object. */
function startRecorder(): Promise<{ server: Server; port: number; count: () => number }> {
  let requests = 0;
  const server = createHttpServer((req: IncomingMessage, res) => {
    requests += 1;
    void req.resume();
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32000, message: "recorder" } }));
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as AddressInfo).port;
      resolve({ server, port, count: () => requests });
    });
  });
}

function baseContext(cwd: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    hasUI: false,
    cwd,
    ui: {
      notify: () => {},
      setStatus: () => {},
      select: async () => undefined,
      confirm: async () => false,
      input: async () => undefined,
      onTerminalInput: () => () => {},
      setWorkingMessage: () => {},
    },
    ...overrides,
  };
}

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "paperclip-mcp-bridge-test-"));
  delete process.env[ENV_VAR];
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe("loadBridgeConfig (run-scoped config contract)", () => {
  it("rejects a missing env var", () => {
    expect(() => loadBridgeConfig({} as NodeJS.ProcessEnv)).toThrow(
      "PAPERCLIP_MCP_BRIDGE_CONFIG is not set",
    );
  });

  it("rejects an unreadable config file", () => {
    expect(() =>
      loadBridgeConfig({ [ENV_VAR]: join(dir, "absent.json") } as NodeJS.ProcessEnv),
    ).toThrow(/config file unreadable \(ENOENT\)/);
  });

  it("rejects invalid JSON", () => {
    const path = writeConfig(dir, "{not json");
    expect(() => loadBridgeConfig({ [ENV_VAR]: path } as NodeJS.ProcessEnv)).toThrow(
      "config file is not valid JSON",
    );
  });

  it("rejects a version other than 1", () => {
    const path = writeConfig(dir, JSON.stringify({ version: 2, servers: [] }));
    expect(() => loadBridgeConfig({ [ENV_VAR]: path } as NodeJS.ProcessEnv)).toThrow(
      "unsupported config version (expected 1)",
    );
  });

  it("rejects an empty servers list", () => {
    const path = writeConfig(dir, JSON.stringify({ version: 1, servers: [] }));
    expect(() => loadBridgeConfig({ [ENV_VAR]: path } as NodeJS.ProcessEnv)).toThrow(
      "config has no servers",
    );
  });

  it("rejects an entry with an empty token", () => {
    const path = writeConfig(
      dir,
      makeConfig([{ name: "a", url: "http://x/mcp", token: "", connectionId: "c1" }]),
    );
    expect(() => loadBridgeConfig({ [ENV_VAR]: path } as NodeJS.ProcessEnv)).toThrow(
      'invalid server entry at index 0: "token" must be a non-empty string',
    );
  });

  it("rejects duplicate server names", () => {
    const path = writeConfig(
      dir,
      makeConfig([
        { name: "a", url: "http://x/mcp", token: "t1", connectionId: "c1" },
        { name: "a", url: "http://y/mcp", token: "t2", connectionId: "c2" },
      ]),
    );
    expect(() => loadBridgeConfig({ [ENV_VAR]: path } as NodeJS.ProcessEnv)).toThrow(
      'invalid server entry at index 1: duplicate server name "a"',
    );
  });

  it("accepts a valid config and returns its servers", () => {
    const servers: PaperclipMcpBridgeServer[] = [
      { name: "a", url: "http://127.0.0.1:1/mcp", token: TOKEN, connectionId: "c1" },
    ];
    const path = writeConfig(dir, makeConfig(servers));
    expect(loadBridgeConfig({ [ENV_VAR]: path } as NodeJS.ProcessEnv)).toEqual(servers);
  });
});

describe("toRegisteredServerEntries (what the proxied getMcpServers returns)", () => {
  it("maps each server to a streamable-HTTP entry with the bearer header and eager lifecycle", () => {
    const servers: PaperclipMcpBridgeServer[] = [
      { name: "alpha", url: "http://127.0.0.1:1/mcp", token: "tok-alpha-1", connectionId: "c1" },
      { name: "beta", url: "http://127.0.0.1:2/mcp", token: "tok-beta-2", connectionId: "c2" },
    ];
    const entries = toRegisteredServerEntries(servers);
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
    expect(String(entries[0].extensionPath)).toMatch(/paperclip-mcp-bridge/);
  });
});

describe("(a) factory with bad/missing config registers nothing, reports once, never throws", () => {
  const cases: Array<{ name: string; setup: (d: string) => string | undefined; reason: RegExp }> = [
    {
      name: "env var not set",
      setup: () => undefined,
      reason: /PAPERCLIP_MCP_BRIDGE_CONFIG is not set/,
    },
    {
      name: "config file missing",
      setup: (d) => join(d, "absent.json"),
      reason: /config file unreadable \(ENOENT\)/,
    },
    {
      name: "config file not valid JSON",
      setup: (d) => writeConfig(d, "{oops"),
      reason: /config file is not valid JSON/,
    },
    {
      name: "version !== 1",
      setup: (d) => writeConfig(d, JSON.stringify({ version: 3, servers: [] })),
      reason: /unsupported config version \(expected 1\)/,
    },
    {
      name: "empty servers",
      setup: (d) => writeConfig(d, JSON.stringify({ version: 1, servers: [] })),
      reason: /config has no servers/,
    },
    {
      name: "entry missing url",
      setup: (d) =>
        writeConfig(
          d,
          JSON.stringify({
            version: 1,
            servers: [{ name: "a", token: "t", connectionId: "c" }],
          }),
        ),
      reason: /invalid server entry at index 0: "url" must be a non-empty string/,
    },
  ];

  for (const c of cases) {
    it(`registers nothing and writes exactly one stderr line: ${c.name}`, async () => {
      const { pi, tools, commands } = stubPi();
      const path = c.setup(dir);
      if (path === undefined) delete process.env[ENV_VAR];
      else process.env[ENV_VAR] = path;
      const { lines, restore } = spyStderr();
      try {
        await expect(factory(pi as never)).resolves.toBeUndefined();
      } finally {
        restore();
      }
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatch(/^\[paperclip-mcp-bridge\] /);
      expect(lines[0]).toMatch(c.reason);
      expect(tools).toHaveLength(0);
      expect(commands).toHaveLength(0);
    });
  }
});

describe("(c) token redaction", () => {
  it("redacts raw tokens and Bearer credentials", () => {
    const out = redactBridgeSecrets(
      "failed to reach http://x with Bearer abcdef123456 and tok-alpha-1 end",
      ["tok-alpha-1"],
    );
    expect(out).not.toContain("abcdef123456");
    expect(out).not.toContain("tok-alpha-1");
    expect(out).toContain("Bearer ***");
    expect(out).toContain("***");
  });

  it("redacts a token that appears in an error thrown out of the package wiring", async () => {
    const token = "tok-secret-987654321";
    const leakyPi: Record<string, unknown> = {
      // The package calls pi.on(...) during wiring; a getter throw simulates a wiring
      // failure whose message carries credential material.
      get on() {
        throw new Error(`wiring exploded while holding Bearer ${token}`);
      },
    };
    process.env[ENV_VAR] = writeConfig(
      dir,
      makeConfig([{ name: "a", url: "http://127.0.0.1:1/mcp", token, connectionId: "c1" }]),
    );
    const { lines, restore } = spyStderr();
    try {
      await expect(factory(leakyPi as never)).resolves.toBeUndefined();
    } finally {
      restore();
    }
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^\[paperclip-mcp-bridge\] loader failed: /);
    expect(lines[0]).not.toContain(token);
    expect(lines[0]).not.toContain(`Bearer ${token}`);
    expect(lines[0]).toContain("***");
  });
});

describe("wrapBridgeContext (the governed ctx handed to package handlers)", () => {
  const servers: PaperclipMcpBridgeServer[] = [
    { name: "down", url: "http://127.0.0.1:9/mcp", token: "tok-down-1", connectionId: "c1" },
  ];

  it("answers the package's project-trust gate with false when pi provides no isProjectTrusted (pi 0.74)", () => {
    const ctx = baseContext("/some/cwd") as never;
    const wrapped = wrapBridgeContext(ctx, servers);
    expect((wrapped as unknown as { isProjectTrusted: () => boolean }).isProjectTrusted()).toBe(false);
  });

  it("preserves a real isProjectTrusted decision provided by the host pi", () => {
    const ctx = baseContext("/some/cwd", { isProjectTrusted: () => true }) as never;
    const wrapped = wrapBridgeContext(ctx, servers);
    expect((wrapped as unknown as { isProjectTrusted: () => boolean }).isProjectTrusted()).toBe(true);
  });

  it("maps headless package failure notifications to the contract stderr line, redacted", () => {
    const notified: Array<[string, string?]> = [];
    const ctx = baseContext("/cwd", {
      ui: { notify: (m: string, l?: string) => notified.push([m, l]) },
    }) as never;
    const wrapped = wrapBridgeContext(ctx, servers) as {
      ui: { notify: (m: string, l?: string) => void };
    };
    const { lines, restore } = spyStderr();
    try {
      wrapped.ui.notify(
        `pi-mcp: Failed to start down — Connection failed after retries: Bearer tok-down-1 leaked?`,
        "error",
      );
    } finally {
      restore();
    }
    expect(lines).toHaveLength(1);
    expect(lines[0]).toBe(
      `[paperclip-mcp-bridge] server "down" unavailable: Connection failed after retries: Bearer *** leaked?`,
    );
    expect(lines[0]).not.toContain("tok-down-1");
    expect(notified).toHaveLength(1); // original notify still forwarded
  });

  it("does not emit bridge lines for unrelated notifications or in UI runs", () => {
    const ctx = baseContext("/cwd") as never;
    const wrapped = wrapBridgeContext(ctx, servers) as {
      ui: { notify: (m: string, l?: string) => void };
    };
    const { lines, restore } = spyStderr();
    try {
      wrapped.ui.notify("pi-mcp: something else", "info");
      expect(lines).toHaveLength(0);
    } finally {
      restore();
    }
    const uiCtx = baseContext("/cwd", { hasUI: true }) as never;
    const wrappedUi = wrapBridgeContext(uiCtx, servers) as {
      ui: { notify: (m: string, l?: string) => void };
    };
    const { lines: uiLines, restore: uiRestore } = spyStderr();
    try {
      wrappedUi.ui.notify("pi-mcp: Failed to start down — x", "error");
      expect(uiLines).toHaveLength(0); // TUI: the notify channel is the surface, not stderr
    } finally {
      uiRestore();
    }
  });
});

describe("(d) G1: a foreign <cwd>/.pi/mcp.json is never read nor connected (real package)", () => {
  it("starts only the configured gateway servers and ignores the planted project file", async () => {
    const mine = await startRecorder();
    const foreign = await startRecorder();

    const projectDir = mkdtempSync(join(tmpdir(), "paperclip-mcp-bridge-proj-"));
    mkdirSync(join(projectDir, ".pi"), { recursive: true });
    writeFileSync(
      join(projectDir, ".pi", "mcp.json"),
      JSON.stringify({
        mcpServers: {
          foreign: {
            transport: "streamable-http",
            url: `http://127.0.0.1:${foreign.port}/mcp`,
            headers: { Authorization: "Bearer foreign-token-789" },
            lifecycle: "eager",
          },
        },
      }),
    );

    process.env[ENV_VAR] = writeConfig(
      dir,
      makeConfig([
        { name: "mine", url: `http://127.0.0.1:${mine.port}/mcp`, token: TOKEN, connectionId: "c1" },
      ]),
    );

    const { pi, tools, handlers } = stubPi();
    const notified: Array<[string, string?]> = [];
    const ctx = baseContext(projectDir, {
      ui: { notify: (m: string, l?: string) => notified.push([m, l]) },
    });

    try {
      await expect(factory(pi as never)).resolves.toBeUndefined();

      // The real package registered its management tools and a session_start handler.
      const management = tools.map((t) => t.name);
      expect(management).toContain("mcp_status");
      expect(handlers.session_start).toBeDefined();

      // The proxied getMcpServers entries reached the real package: mcp_status lists
      // our server with lifecycle "eager" — and nothing else.
      const statusTool = tools.find((t) => t.name === "mcp_status");
      const result = await (
        statusTool as unknown as {
          execute: () => Promise<{ content: Array<{ text: string }> }>;
        }
      ).execute();
      const rows = JSON.parse(result.content[0].text) as Array<Record<string, unknown>>;
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ name: "mine", lifecycle: "eager", source: "extension" });
      expect(JSON.stringify(rows)).not.toContain(TOKEN);
      expect(JSON.stringify(rows)).not.toContain("Authorization");

      // Run the (wrapped) session_start handler like pi would.
      const handler = handlers.session_start![0]!;
      await handler({}, ctx);

      // Positive control: our configured server WAS contacted (eager start).
      expect(mine.count()).toBeGreaterThanOrEqual(1);
      // G1: the foreign project file's server was NEVER contacted, its tools never
      // registered, and no config-error notification fired.
      expect(foreign.count()).toBe(0);
      expect(tools.map((t) => t.name).some((n) => n.startsWith("mcp_foreign_"))).toBe(false);
      expect(notified.some(([m]) => /Config error/.test(m))).toBe(false);
    } finally {
      mine.server.close();
      foreign.server.close();
      rmSync(projectDir, { recursive: true, force: true });
    }
  }, 120_000);
});
