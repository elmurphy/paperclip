/**
 * Built-in tool restoration (slice D1 of MUR-3791), with the package's default export
 * mocked so the factory reaches the loader's own registration without any network: proves
 * that after a valid package-factory run the loader registers exactly one `session_start`
 * handler which
 * (a) does NOTHING when PAPERCLIP_PI_BUILTIN_TOOLS is unset or empty (no stderr, no
 *     setActiveTools call),
 * (b) re-activates only the listed names that exist as pi tools, on top of the current
 *     active set (unknown names dropped, no duplicates, nothing beyond the env list),
 * (c) never throws out of the handler and reports exactly ONE redacted stderr line on
 *     error,
 * and that the handler is registered only when the run-scoped bridge config is valid.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

vi.mock("pi-mcp-extension/src/index.ts", () => ({
  default: async () => {},
}));

const { default: factory } = await import("./index.js");

const CONFIG_ENV = "PAPERCLIP_MCP_BRIDGE_CONFIG";
const TOOLS_ENV = "PAPERCLIP_PI_BUILTIN_TOOLS";
const TOKEN = "tok-d1-1";

interface StubRecord {
  handlers: Record<string, Array<(evt: unknown, ctx: unknown) => unknown>>;
  setActiveToolsCalls: string[][];
}

function stubPi(
  options: { allTools?: string[]; activeTools?: string[] } = {},
): StubRecord & { pi: Record<string, unknown> } {
  const handlers: StubRecord["handlers"] = {};
  const setActiveToolsCalls: string[][] = [];
  const pi: Record<string, unknown> = {
    on(event: string, handler: (evt: unknown, ctx: unknown) => unknown) {
      (handlers[event] ??= []).push(handler);
      return () => {};
    },
    registerTool: () => {},
    registerCommand: () => {},
    getActiveTools: () => [...(options.activeTools ?? [])],
    getAllTools: () => (options.allTools ?? []).map((name) => ({ name })),
    setActiveTools: (names: string[]) => {
      setActiveToolsCalls.push([...names]);
    },
  };
  return { pi, handlers, setActiveToolsCalls };
}

function spyStderr(): { lines: string[]; restore: () => void } {
  const lines: string[] = [];
  const spy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
    lines.push(args.map((a) => String(a)).join(" "));
  });
  return { lines, restore: () => spy.mockRestore() };
}

/** Run the factory with a valid run-scoped config and return the registered handlers. */
async function loadAndGetHandlers(
  stub: ReturnType<typeof stubPi>,
): Promise<StubRecord["handlers"]> {
  process.env[CONFIG_ENV] = join(dir, "config.json");
  writeFileSync(
    process.env[CONFIG_ENV],
    JSON.stringify({
      version: 1,
      servers: [
        { name: "probe", url: "http://127.0.0.1:1/mcp", token: TOKEN, connectionId: "c1" },
      ],
    }),
    { mode: 0o600 },
  );
  await expect(factory(stub.pi as never)).resolves.toBeUndefined();
  return stub.handlers;
}

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "paperclip-mcp-bridge-builtin-"));
  delete process.env[CONFIG_ENV];
  delete process.env[TOOLS_ENV];
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe("(a) env unset or empty: the handler is a no-op", () => {
  const cases: Array<{ name: string; env: string | undefined }> = [
    { name: "env unset", env: undefined },
    { name: "env empty string", env: "" },
    { name: "env whitespace only", env: "   " },
    { name: "env only commas and blanks", env: " , ," },
  ];

  for (const c of cases) {
    it(`does not call setActiveTools and writes no stderr: ${c.name}`, async () => {
      const stub = stubPi({
        allTools: ["read", "bash", "grep", "find", "ls"],
        activeTools: ["read", "bash"],
      });
      const handlers = await loadAndGetHandlers(stub);
      expect(handlers.session_start).toHaveLength(1);

      if (c.env === undefined) delete process.env[TOOLS_ENV];
      else process.env[TOOLS_ENV] = c.env;

      const { lines, restore } = spyStderr();
      try {
        expect(() => handlers.session_start![0]!({}, {})).not.toThrow();
      } finally {
        restore();
      }
      expect(stub.setActiveToolsCalls).toHaveLength(0);
      expect(lines).toHaveLength(0);
    });
  }
});

describe("(b) restores only the listed, existing built-in tools", () => {
  it("drops nonexistent names and keeps the active set: read,grep,nonexistent over read,bash", async () => {
    const stub = stubPi({
      allTools: ["read", "bash", "edit", "write", "grep", "find", "ls"],
      activeTools: ["read", "bash"],
    });
    const handlers = await loadAndGetHandlers(stub);
    process.env[TOOLS_ENV] = "read,grep,nonexistent";

    handlers.session_start![0]!({}, {});

    expect(stub.setActiveToolsCalls).toEqual([["read", "bash", "grep"]]);
  });

  it("activates nothing beyond the env list even when more pi tools exist", async () => {
    const stub = stubPi({
      allTools: ["read", "bash", "edit", "write", "grep", "find", "ls"],
      activeTools: ["read", "bash"],
    });
    const handlers = await loadAndGetHandlers(stub);
    process.env[TOOLS_ENV] = "grep";

    handlers.session_start![0]!({}, {});

    expect(stub.setActiveToolsCalls).toEqual([["read", "bash", "grep"]]);
  });

  it("does not duplicate names that are already active", async () => {
    const stub = stubPi({
      allTools: ["read", "bash", "grep"],
      activeTools: ["read", "bash"],
    });
    const handlers = await loadAndGetHandlers(stub);
    process.env[TOOLS_ENV] = "read,grep";

    handlers.session_start![0]!({}, {});

    expect(stub.setActiveToolsCalls).toEqual([["read", "bash", "grep"]]);
  });

  it("matches names exactly (case-sensitive, pi tool names are lowercase)", async () => {
    const stub = stubPi({
      allTools: ["read", "bash", "grep"],
      activeTools: ["read", "bash"],
    });
    const handlers = await loadAndGetHandlers(stub);
    process.env[TOOLS_ENV] = "GREP";

    handlers.session_start![0]!({}, {});

    expect(stub.setActiveToolsCalls).toEqual([["read", "bash"]]);
  });

  it("trims whitespace around names", async () => {
    const stub = stubPi({
      allTools: ["read", "bash", "grep", "find"],
      activeTools: ["read", "bash"],
    });
    const handlers = await loadAndGetHandlers(stub);
    process.env[TOOLS_ENV] = " grep , find ";

    handlers.session_start![0]!({}, {});

    expect(stub.setActiveToolsCalls).toEqual([["read", "bash", "grep", "find"]]);
  });
});

describe("(c) handler errors: exactly one stderr line, never a throw", () => {
  it("reports once and does not throw when getAllTools fails", async () => {
    const handlers: StubRecord["handlers"] = {};
    const setActiveToolsCalls: string[][] = [];
    const pi: Record<string, unknown> = {
      on(event: string, handler: (evt: unknown, ctx: unknown) => unknown) {
        (handlers[event] ??= []).push(handler);
        return () => {};
      },
      registerTool: () => {},
      registerCommand: () => {},
      getActiveTools: () => ["read", "bash"],
      getAllTools: () => {
        throw new Error("tool registry exploded");
      },
      setActiveTools: (names: string[]) => {
        setActiveToolsCalls.push([...names]);
      },
    };
    process.env[CONFIG_ENV] = join(dir, "config.json");
    writeFileSync(
      process.env[CONFIG_ENV],
      JSON.stringify({
        version: 1,
        servers: [
          { name: "probe", url: "http://127.0.0.1:1/mcp", token: TOKEN, connectionId: "c1" },
        ],
      }),
      { mode: 0o600 },
    );
    await expect(factory(pi as never)).resolves.toBeUndefined();

    process.env[TOOLS_ENV] = "grep";
    const { lines, restore } = spyStderr();
    try {
      expect(() => handlers.session_start![0]!({}, {})).not.toThrow();
    } finally {
      restore();
    }
    expect(lines).toHaveLength(1);
    expect(lines[0]).toBe(
      "[paperclip-mcp-bridge] could not restore built-in tools: tool registry exploded",
    );
    expect(setActiveToolsCalls).toHaveLength(0);
  });

  it("reports once and does not throw when setActiveTools fails", async () => {
    const stub = stubPi({
      allTools: ["read", "bash", "grep"],
      activeTools: ["read", "bash"],
    });
    const handlers = await loadAndGetHandlers(stub);
    // Replace the stub's setActiveTools with a throwing one (same handler, later failure).
    (stub.pi as Record<string, unknown>).setActiveTools = () => {
      throw new Error("registry write failed");
    };

    process.env[TOOLS_ENV] = "grep";
    const { lines, restore } = spyStderr();
    try {
      expect(() => handlers.session_start![0]!({}, {})).not.toThrow();
    } finally {
      restore();
    }
    expect(lines).toHaveLength(1);
    expect(lines[0]).toBe(
      "[paperclip-mcp-bridge] could not restore built-in tools: registry write failed",
    );
  });

  it("redacts the configured server token if it appears in the error message", async () => {
    const handlers: StubRecord["handlers"] = {};
    const pi: Record<string, unknown> = {
      on(event: string, handler: (evt: unknown, ctx: unknown) => unknown) {
        (handlers[event] ??= []).push(handler);
        return () => {};
      },
      registerTool: () => {},
      registerCommand: () => {},
      getActiveTools: () => [],
      getAllTools: () => {
        throw new Error(`leak attempt ${TOKEN} Bearer abcdef123456`);
      },
      setActiveTools: () => {},
    };
    process.env[CONFIG_ENV] = join(dir, "config.json");
    writeFileSync(
      process.env[CONFIG_ENV],
      JSON.stringify({
        version: 1,
        servers: [
          { name: "probe", url: "http://127.0.0.1:1/mcp", token: TOKEN, connectionId: "c1" },
        ],
      }),
      { mode: 0o600 },
    );
    await expect(factory(pi as never)).resolves.toBeUndefined();

    process.env[TOOLS_ENV] = "grep";
    const { lines, restore } = spyStderr();
    try {
      handlers.session_start![0]!({}, {});
    } finally {
      restore();
    }
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^\[paperclip-mcp-bridge\] could not restore built-in tools: /);
    expect(lines[0]).not.toContain(TOKEN);
    expect(lines[0]).not.toContain("abcdef123456");
    expect(lines[0]).toContain("***");
  });
});

describe("registration", () => {
  it("registers exactly one session_start handler after the package factory returned", async () => {
    const stub = stubPi();
    const handlers = await loadAndGetHandlers(stub);
    expect(handlers.session_start).toHaveLength(1);
    expect(typeof handlers.session_start![0]).toBe("function");
  });

  it("registers nothing when the run-scoped bridge config is invalid", async () => {
    const stub = stubPi();
    // No PAPERCLIP_MCP_BRIDGE_CONFIG: the factory reports once and returns early.
    const { lines, restore } = spyStderr();
    try {
      await expect(factory(stub.pi as never)).resolves.toBeUndefined();
    } finally {
      restore();
    }
    expect(stub.handlers.session_start).toBeUndefined();
    expect(lines).toEqual(["[paperclip-mcp-bridge] PAPERCLIP_MCP_BRIDGE_CONFIG is not set"]);
  });
});
