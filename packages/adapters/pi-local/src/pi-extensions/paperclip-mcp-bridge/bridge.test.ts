import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import paperclipMcpBridge, {
  CONFIG_ENV_VAR,
  LOG_PREFIX,
  activateBridge,
  loadBridgeConfig,
  redactSecrets,
  type BridgeServerConfig,
  type ExtensionAPI,
} from "./index.js";

/** Shared, hoisted state for the mocked gateway SDK modules. */
const h = vi.hoisted(() => {
  return {
    scripts: new Map<string, { connectError?: string; tools?: Array<Record<string, unknown>> }>(),
    clients: [] as Array<{
      url: string;
      callTool(request: { name: string; arguments?: unknown }): Promise<unknown>;
    }>,
    transports: [] as Array<{ url: string; closed: boolean }>,
    callToolImpl: (async (_request: { name: string; arguments?: unknown }) => ({
      content: [{ type: "text", text: "ok" }],
    })) as (request: { name: string; arguments?: unknown }) => Promise<unknown>,
  };
});

// "typebox" is provided by the Pi loader at runtime and is not installed in this workspace.
vi.mock("typebox", () => ({
  Type: {
    Unsafe: (schema: unknown) => ({ ...(schema as Record<string, unknown>), __typeboxUnsafe: true }),
  },
}));

vi.mock("@modelcontextprotocol/sdk/client/streamableHttp.js", () => ({
  StreamableHTTPClientTransport: class {
    url: URL;
    constructor(url: URL, _options?: unknown) {
      this.url = url;
      h.transports.push({ url: url.href, closed: false });
    }
    async close(): Promise<void> {
      const record = h.transports.find((t) => t.url === this.url.href);
      if (record) record.closed = true;
    }
  },
}));

vi.mock("@modelcontextprotocol/sdk/client/index.js", () => ({
  Client: class {
    url = "";
    constructor(_info: unknown) {
      h.clients.push(this);
    }
    async connect(transport: { url: URL }): Promise<void> {
      this.url = transport.url.href;
      const script = h.scripts.get(this.url);
      if (script?.connectError !== undefined) throw new Error(script.connectError);
    }
    async listTools(): Promise<{ tools: Array<Record<string, unknown>> }> {
      return { tools: h.scripts.get(this.url)?.tools ?? [] };
    }
    async callTool(request: { name: string; arguments?: unknown }): Promise<unknown> {
      return h.callToolImpl(request);
    }
    async close(): Promise<void> {}
  },
}));

interface RegisteredTool {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  execute(toolCallId: string, args: unknown): Promise<{ content: Array<Record<string, unknown>> }>;
}

interface PiHarness {
  pi: ExtensionAPI;
  registered: RegisteredTool[];
  registerTool: ReturnType<typeof vi.fn>;
  setActiveTools: ReturnType<typeof vi.fn>;
  on: ReturnType<typeof vi.fn>;
  getActive: () => string[];
  fire(event: string): Promise<void>;
}

function makePi(): PiHarness {
  const registered: RegisteredTool[] = [];
  let active: string[] = ["read"];
  const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown | Promise<unknown>>();
  const registerTool = vi.fn((definition: RegisteredTool) => {
    registered.push(definition);
  });
  const getActiveTools = vi.fn(() => [...active]);
  const setActiveTools = vi.fn((names: string[]) => {
    active = [...names];
  });
  const on = vi.fn((event: string, handler: (event: unknown, ctx: unknown) => unknown | Promise<unknown>) => {
    handlers.set(event, handler);
  });
  const fire = async (event: string) => {
    await handlers.get(event)?.({}, {});
  };
  return {
    pi: { registerTool, getActiveTools, setActiveTools, on } as unknown as ExtensionAPI,
    registered,
    registerTool,
    setActiveTools,
    on,
    getActive: () => [...active],
    fire,
  };
}

function stderrLines(): string[] {
  return stderrSpy.mock.calls
    .map((call) => String(call[0]))
    .join("")
    .split("\n")
    .filter((line) => line.includes(LOG_PREFIX));
}

const tempDirs: string[] = [];

function writeConfigFile(content: string): string {
  const dir = mkdtempSync(join(tmpdir(), "paperclip-mcp-bridge-test-"));
  tempDirs.push(dir);
  const file = join(dir, "config.json");
  writeFileSync(file, content, { mode: 0o600 });
  return file;
}

function writeConfig(servers: unknown): string {
  return writeConfigFile(JSON.stringify({ version: 1, servers }));
}

const UP_TOOLS: Array<Record<string, unknown>> = [
  {
    name: "echo",
    description: "Echo a message",
    inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
  },
];

function downServer(token: string): BridgeServerConfig {
  return { name: "down", url: "http://127.0.0.1:9/down", token, connectionId: "conn-down" };
}

function upServer(token: string): BridgeServerConfig {
  return { name: "up", url: "http://127.0.0.1:10/up", token, connectionId: "conn-up" };
}

let stderrSpy: MockInstance;

beforeEach(() => {
  stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  h.scripts.clear();
  h.clients.length = 0;
  h.transports.length = 0;
  h.callToolImpl = async () => ({ content: [{ type: "text", text: "ok" }] });
  delete process.env[CONFIG_ENV_VAR];
});

afterEach(() => {
  stderrSpy.mockRestore();
  delete process.env[CONFIG_ENV_VAR];
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop() as string, { recursive: true, force: true });
  }
});

describe("redactSecrets (test b: token and Bearer redaction)", () => {
  it("removes raw tokens and Bearer-prefixed values from error text", () => {
    const raw = "handshake failed: Authorization Bearer test-token-123 rejected (token=test-token-123)";
    const out = redactSecrets(raw, ["test-token-123"]);
    expect(out).not.toContain("test-token-123");
    expect(out).not.toMatch(/Bearer\s+\S/);
  });

  it("redacts each configured secret and keeps the rest readable", () => {
    const out = redactSecrets("up failed with sk-up-token, down failed with sk-down-token", [
      "sk-up-token",
      "sk-down-token",
    ]);
    expect(out).toBe("up failed with [redacted], down failed with [redacted]");
  });
});

describe("loadBridgeConfig", () => {
  it("rejects a missing path", () => {
    expect(loadBridgeConfig(undefined)).toEqual({ ok: false, reason: `${CONFIG_ENV_VAR} is not set` });
  });

  it("rejects an unreadable file without leaking content", () => {
    const result = loadBridgeConfig("/nonexistent/paperclip-mcp-bridge/config.json");
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain("not readable");
  });

  it("rejects invalid JSON", () => {
    const result = loadBridgeConfig(writeConfigFile("{oops"));
    expect(result).toEqual({ ok: false, reason: "config file is not valid JSON" });
  });

  it("rejects a version other than 1", () => {
    const result = loadBridgeConfig(writeConfigFile(JSON.stringify({ version: 2, servers: [] })));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain("unsupported config version");
  });

  it("rejects an empty servers array", () => {
    expect(loadBridgeConfig(writeConfig([]))).toEqual({
      ok: false,
      reason: "config servers must be a non-empty array",
    });
  });

  it("rejects a server entry with missing or non-string fields", () => {
    const result = loadBridgeConfig(writeConfig([{ name: "x", url: 42, token: "t", connectionId: "c" }]));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain("server entry 0");
  });

  it("accepts a valid config with the exact AdapterRuntimeMcpServer fields", () => {
    const servers = [upServer("sk-up-token")];
    const result = loadBridgeConfig(writeConfig(servers));
    expect(result).toEqual({ ok: true, config: { version: 1, servers } });
  });
});

describe("factory config handling (test c: bad/missing config -> nothing registered, ONE stderr line, no throw)", () => {
  const cases: Array<{ label: string; setup: () => string | undefined }> = [
    { label: "missing env var", setup: () => undefined },
    { label: "unreadable file", setup: () => "/nonexistent/paperclip-mcp-bridge/config.json" },
    { label: "invalid JSON", setup: () => writeConfigFile("{oops") },
    { label: "wrong version", setup: () => writeConfigFile(JSON.stringify({ version: 2, servers: [] })) },
    { label: "empty servers", setup: () => writeConfig([]) },
    {
      label: "invalid server entry",
      setup: () => writeConfig([{ name: "x", url: "http://127.0.0.1:1", token: 7, connectionId: "c" }]),
    },
  ];

  for (const testCase of cases) {
    it(`${testCase.label}: registers nothing, one stderr line, does not throw`, async () => {
      const harness = makePi();
      const path = testCase.setup();
      if (path === undefined) delete process.env[CONFIG_ENV_VAR];
      else process.env[CONFIG_ENV_VAR] = path;
      // No throw: the async factory resolves (never rejects) and emits exactly one stderr line.
      await expect(paperclipMcpBridge(harness.pi)).resolves.toBeUndefined();
      expect(harness.registerTool).not.toHaveBeenCalled();
      expect(harness.setActiveTools).not.toHaveBeenCalled();
      expect(harness.on).not.toHaveBeenCalled();
      const lines = stderrLines();
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain(LOG_PREFIX);
    });
  }
});

describe("factory server handling (test d: one server down + one up -> only the up server registers)", () => {
  it("registers only the up server's tools and keeps the token out of stderr", async () => {
    const downToken = "sk-down-token";
    const upToken = "sk-up-token";
    h.scripts.set("http://127.0.0.1:9/down", {
      connectError: `handshake failed: Authorization Bearer ${downToken} rejected (${downToken})`,
    });
    h.scripts.set("http://127.0.0.1:10/up", { tools: UP_TOOLS });

    process.env[CONFIG_ENV_VAR] = writeConfig([downServer(downToken), upServer(upToken)]);

    const harness = makePi();
    await expect(paperclipMcpBridge(harness.pi)).resolves.toBeUndefined();
    // Activation happens in session_start (runtime is only bound then).
    expect(harness.setActiveTools).not.toHaveBeenCalled();
    await harness.fire("session_start");
    expect(harness.setActiveTools).toHaveBeenCalledTimes(1);
    expect(harness.setActiveTools).toHaveBeenCalledWith(["read", "up_echo"]);

    // Only the up server's tool got registered, with the gateway description and a wrapped schema.
    expect(harness.registered).toHaveLength(1);
    const tool = harness.registered[0];
    expect(tool.name).toBe("up_echo");
    expect(tool.description).toBe("Echo a message");
    expect(tool.parameters).toEqual({
      type: "object",
      properties: { text: { type: "string" } },
      required: ["text"],
      __typeboxUnsafe: true,
    });

    // Bridged tools are activated on top of the existing allowlist.
    expect(harness.setActiveTools).toHaveBeenCalledTimes(1);
    expect(harness.setActiveTools).toHaveBeenCalledWith(["read", "up_echo"]);

    // Exactly one stderr line, for the down server only, with no token material.
    const lines = stderrLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(`server "down" unavailable:`);
    expect(stderrLines().join(" ")).not.toContain(downToken);
    expect(stderrLines().join(" ")).not.toContain(upToken);
    expect(stderrLines().join(" ")).not.toMatch(/Bearer\s+\S/);

    // The failed transport was closed; the up server's transport stays open for tool calls.
    const downTransport = h.transports.find((t) => t.url === "http://127.0.0.1:9/down");
    const upTransport = h.transports.find((t) => t.url === "http://127.0.0.1:10/up");
    expect(downTransport?.closed).toBe(true);
    expect(upTransport?.closed).toBe(false);

    // session_shutdown closes the remaining live streams so pi -p can exit.
    await harness.fire("session_shutdown");
    expect(upTransport?.closed).toBe(true);
  });

  it("registers and activates through the factory after the async load", async () => {
    h.scripts.set("http://127.0.0.1:9/down", { connectError: "connect ECONNREFUSED 127.0.0.1:9" });
    h.scripts.set("http://127.0.0.1:10/up", { tools: UP_TOOLS });
    process.env[CONFIG_ENV_VAR] = writeConfig([downServer("sk-down-token"), upServer("sk-up-token")]);

    const harness = makePi();
    await expect(paperclipMcpBridge(harness.pi)).resolves.toBeUndefined();
    await harness.fire("session_start");

    expect(harness.registered.map((tool) => tool.name)).toEqual(["up_echo"]);
    expect(harness.setActiveTools).toHaveBeenCalledWith(["read", "up_echo"]);
    expect(stderrLines()).toHaveLength(1);
  });
});

describe("bridged tool execute", () => {
  async function registerUpTool(token = "sk-up-token"): Promise<RegisteredTool> {
    h.scripts.set("http://127.0.0.1:10/up", { tools: UP_TOOLS });
    const harness = makePi();
    await activateBridge(harness.pi, [upServer(token)]);
    expect(harness.registered).toHaveLength(1);
    return harness.registered[0];
  }

  it("returns the gateway text content verbatim", async () => {
    const tool = await registerUpTool();
    h.callToolImpl = async (request) => {
      expect(request).toEqual({ name: "echo", arguments: { text: "hello" } });
      return { content: [{ type: "text", text: "ECHO:hello" }] };
    };
    await expect(tool.execute("call-1", { text: "hello" })).resolves.toEqual({
      content: [{ type: "text", text: "ECHO:hello" }],
    });
  });

  it("reports an isError gateway result as a redacted error", async () => {
    // The server's configured gateway token is the secret that must never leak,
    // even when the gateway echoes it back in an error message.
    const tool = await registerUpTool("test-token-123");
    h.callToolImpl = async () => ({
      content: [{ type: "text", text: "boom: Bearer test-token-123 (token=test-token-123)" }],
      isError: true,
    });
    const error = await tool.execute("call-2", { text: "hello" }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(message).toContain("boom:");
    expect(message).not.toContain("test-token-123");
    expect(message).not.toMatch(/Bearer\s+\S/);
  });

  it("reports a thrown gateway error redacted", async () => {
    const tool = await registerUpTool("test-token-123");
    h.callToolImpl = async () => {
      throw new Error("gateway said Bearer test-token-123 nope");
    };
    const error = await tool.execute("call-3", { text: "hello" }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(message).toContain("gateway said");
    expect(message).toContain("[redacted]");
    expect(message).not.toContain("test-token-123");
  });
});
