import { access, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { AdapterRuntimeMcpServer } from "@paperclipai/adapter-utils";

const {
  runChildProcess,
  ensureCommandResolvable,
  resolveCommandForLogs,
  prepareWorkspaceForSshExecution,
  restoreWorkspaceFromSshExecution,
  runSshCommand,
  syncDirectoryToSsh,
  startAdapterExecutionTargetPaperclipBridge,
} = vi.hoisted(() => ({
  runChildProcess: vi.fn(async () => ({
    exitCode: 0,
    signal: null,
    timedOut: false,
    stdout: JSON.stringify({
      type: "turn_end",
      message: {
        role: "assistant",
        content: "done",
        usage: { input: 10, output: 20, cacheRead: 0, cost: { total: 0.01 } },
      },
      toolResults: [],
    }),
    stderr: "",
    pid: 123,
    startedAt: new Date().toISOString(),
  })),
  ensureCommandResolvable: vi.fn(async () => undefined),
  resolveCommandForLogs: vi.fn(async () => "/usr/local/bin/pi"),
  prepareWorkspaceForSshExecution: vi.fn(async () => ({ gitBacked: false })),
  restoreWorkspaceFromSshExecution: vi.fn(async () => undefined),
  runSshCommand: vi.fn(async () => ({ stdout: "", stderr: "", exitCode: 0 })),
  syncDirectoryToSsh: vi.fn(async () => undefined),
  startAdapterExecutionTargetPaperclipBridge: vi.fn(async () => ({
    env: {
      PAPERCLIP_API_URL: "http://127.0.0.1:4310",
      PAPERCLIP_API_KEY: "bridge-token",
      PAPERCLIP_API_BRIDGE_MODE: "queue_v1",
    },
    stop: async () => {},
  })),
}));

vi.mock("@paperclipai/adapter-utils/server-utils", async () => {
  const actual = await vi.importActual<typeof import("@paperclipai/adapter-utils/server-utils")>(
    "@paperclipai/adapter-utils/server-utils",
  );
  return {
    ...actual,
    ensureCommandResolvable,
    resolveCommandForLogs,
    runChildProcess,
  };
});

vi.mock("@paperclipai/adapter-utils/ssh", async () => {
  const actual = await vi.importActual<typeof import("@paperclipai/adapter-utils/ssh")>(
    "@paperclipai/adapter-utils/ssh",
  );
  return {
    ...actual,
    prepareWorkspaceForSshExecution,
    restoreWorkspaceFromSshExecution,
    runSshCommand,
    syncDirectoryToSsh,
  };
});

vi.mock("@paperclipai/adapter-utils/execution-target", async () => {
  const actual = await vi.importActual<typeof import("@paperclipai/adapter-utils/execution-target")>(
    "@paperclipai/adapter-utils/execution-target",
  );
  return {
    ...actual,
    startAdapterExecutionTargetPaperclipBridge,
  };
});

vi.mock("./models.js", async () => {
  const actual = await vi.importActual<typeof import("./models.js")>("./models.js");
  return {
    ...actual,
    ensurePiModelConfiguredAndAvailable: vi.fn(async () => [
      { id: "openai/gpt-5.4-mini", label: "openai/gpt-5.4-mini" },
    ]),
  };
});

import { execute } from "./execute.js";
import { resolveBridgeExtensionPath } from "./mcp-bridge-config.js";

// MUR-3813: `execute.ts` wiring for the Pi 1.6.0 built-in MCP behind
// PAPERCLIP_PI_MCP_MODE=builtin (MUR-3811). Same fake-`pi` child pattern as
// `execute.stdin.test.ts` / the MUR-3791 bridge tests: the mocked
// `runChildProcess` IS the fake pi and reads the run artefacts at spawn time,
// before the adapter's cleanup removes them.
const BUILTIN_SERVERS: AdapterRuntimeMcpServer[] = [
  {
    name: "paperclip-board",
    url: "https://gateway.internal/mcp/board",
    token: "dummy-TOKEN-ONE-aaaa",
    connectionId: "conn-board",
  },
  {
    name: "paperclip-vault",
    url: "https://gateway.internal/mcp/vault",
    token: "dummy-TOKEN-TWO-bbbb",
    connectionId: "conn-vault",
  },
];

const bridgeExtensionPath = resolveBridgeExtensionPath(path.dirname(fileURLToPath(import.meta.url)));
let createdExtensionStub = false;

beforeAll(async () => {
  try {
    await access(bridgeExtensionPath);
  } catch {
    await mkdir(path.dirname(bridgeExtensionPath), { recursive: true });
    await writeFile(bridgeExtensionPath, "// MUR-3813 test stub; the real slice-A extension already ships.\n");
    createdExtensionStub = true;
  }
});

afterAll(async () => {
  if (!createdExtensionStub) return;
  // Remove only what this test created: the file, then the dir while empty.
  await rm(bridgeExtensionPath, { force: true }).catch(() => undefined);
  await rm(path.dirname(bridgeExtensionPath), { force: true }).catch(() => undefined);
});

// The adapter's runtime env inherits the parent process env, so a host that
// exports any of these keys would leak them into every spawned child env in
// these tests and break the "not set by the adapter" assertions (MUR-3801
// pattern). Strip the switch, the bridge keys and the offline keys from the
// TEST process env for the suite and restore them afterwards.
const STRIPPED_ENV_KEYS = [
  "PAPERCLIP_PI_MCP_MODE",
  "PAPERCLIP_MCP_BRIDGE_CONFIG",
  "PAPERCLIP_PI_BUILTIN_TOOLS",
  "PI_CODING_AGENT_DIR",
  "PI_OFFLINE",
  "PI_SKIP_VERSION_CHECK",
  "PI_TELEMETRY",
];
const savedEnv: Record<string, string | undefined> = {};

beforeAll(() => {
  for (const key of STRIPPED_ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
});

afterAll(() => {
  for (const key of STRIPPED_ENV_KEYS) {
    const saved = savedEnv[key];
    if (saved === undefined) delete process.env[key];
    else process.env[key] = saved;
  }
});

afterEach(async () => {
  vi.clearAllMocks();
});

type SpawnCall = [string, string, string[], { env: Record<string, string> }];

function spawnCall(index: number): SpawnCall {
  const calls = runChildProcess.mock.calls as unknown as SpawnCall[];
  expect(calls.length).toBeGreaterThan(index);
  return calls[index];
}

function successfulChildResult() {
  return {
    exitCode: 0,
    signal: null,
    timedOut: false,
    stdout: JSON.stringify({
      type: "turn_end",
      message: {
        role: "assistant",
        content: "done",
        usage: { input: 10, output: 20, cacheRead: 0, cost: { total: 0.01 } },
      },
      toolResults: [],
    }),
    stderr: "",
    pid: 123,
    startedAt: new Date().toISOString(),
  };
}

// The session file path embeds a fresh timestamp on every run; blank it out so
// two runs of the same input can be compared argv-for-argv.
function normalizeSessionArgv(argv: string[]): string[] {
  const copy = [...argv];
  const index = copy.indexOf("--session");
  if (index >= 0 && index + 1 < copy.length) copy[index + 1] = "<session>";
  return copy;
}

interface BuiltinSpawnSnapshot {
  agentDir: string | undefined;
  mcpJson: string | null;
}

// Fake-`pi` behaviour for builtin-mode runs: at spawn time, read the run-scoped
// agent dir and its mcp.json out of the child env, while the files still exist.
function installBuiltinSnapshotChild(snapshot: BuiltinSpawnSnapshot): void {
  (runChildProcess as ReturnType<typeof vi.fn>).mockImplementationOnce(
    async (
      _runId: string,
      _command: string,
      _args: string[],
      opts: { env: Record<string, string> },
    ) => {
      snapshot.agentDir = opts.env.PI_CODING_AGENT_DIR;
      try {
        snapshot.mcpJson = await readFile(path.join(opts.env.PI_CODING_AGENT_DIR ?? "", "mcp.json"), "utf8");
      } catch {
        snapshot.mcpJson = null;
      }
      return successfulChildResult();
    },
  );
}

async function runLocalExecute(options: {
  runId: string;
  workspaceDir: string;
  servers?: AdapterRuntimeMcpServer[];
  mode?: string;
  logs?: Array<{ stream: "stdout" | "stderr"; chunk: string }>;
  executionTransport?: Record<string, unknown>;
}): Promise<{ metas: Array<Record<string, unknown>>; result: Awaited<ReturnType<typeof execute>> }> {
  const metas: Array<Record<string, unknown>> = [];
  const result = await execute({
    runId: options.runId,
    agent: {
      id: "agent-1",
      companyId: "company-1",
      name: "Pi Builder",
      adapterType: "pi_local",
      adapterConfig: {},
    },
    runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
    config: {
      command: "pi",
      model: "openai/gpt-5.4-mini",
      ...(options.mode !== undefined ? { env: { PAPERCLIP_PI_MCP_MODE: options.mode } } : {}),
    },
    context: {
      paperclipWorkspace: { cwd: options.workspaceDir, source: "project_primary" },
      taskId: "issue-1",
    },
    runtimeMcp: options.servers ? { getServers: () => options.servers ?? [] } : undefined,
    ...(options.executionTransport ? { executionTransport: options.executionTransport } : {}),
    onMeta: async (meta) => {
      metas.push(meta as unknown as Record<string, unknown>);
    },
    onLog: options.logs
      ? async (stream, chunk) => {
          options.logs!.push({ stream, chunk });
        }
      : async () => {},
  });
  return { metas, result };
}

describe("pi_local builtin MCP wiring (MUR-3813)", () => {
  it("(a) mode unset + servers: bridge path unchanged (-e, config env), no builtin artefacts", async () => {
    const workspaceDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-pi-builtin-ws-"));
    try {
      const { metas } = await runLocalExecute({ runId: "run-unset", workspaceDir, servers: BUILTIN_SERVERS });

      const call = spawnCall(0);
      const argv = call[2];
      // Bridge path untouched: the extension still loads via -e and the child
      // env carries PAPERCLIP_MCP_BRIDGE_CONFIG.
      const extensionIndex = argv.indexOf("-e");
      expect(extensionIndex).toBeGreaterThanOrEqual(0);
      expect(argv[extensionIndex + 1]).toBe(bridgeExtensionPath);
      expect(call[3].env.PAPERCLIP_MCP_BRIDGE_CONFIG).toBeTypeOf("string");
      // No builtin artefacts: no offline keys, no token env, no builtin dir.
      expect(call[3].env.PI_CODING_AGENT_DIR).toBeUndefined();
      expect(Object.keys(call[3].env)).not.toContain("PI_OFFLINE");
      expect(Object.keys(call[3].env)).not.toContain("PI_SKIP_VERSION_CHECK");
      expect(Object.keys(call[3].env)).not.toContain("PI_TELEMETRY");
      expect(Object.keys(call[3].env)).not.toContain("PAPERCLIP_MCP_TOKEN_0");
      // The existing D2 bridge policy is unchanged: with the bridge active the
      // --tools pair still moves to env PAPERCLIP_PI_BUILTIN_TOOLS (no mcp__
      // wildcard anywhere — that is builtin-mode only).
      expect(argv).not.toContain("--tools");
      expect(call[3].env.PAPERCLIP_PI_BUILTIN_TOOLS).toBe("read,bash,edit,write,grep,find,ls");
      for (const value of Object.values(call[3].env)) expect(value).not.toContain("mcp__");
      // onMeta env neither.
      const loggedEnv = metas[0].env as Record<string, string>;
      expect(Object.keys(loggedEnv)).not.toContain("PI_OFFLINE");
      expect(Object.keys(loggedEnv)).not.toContain("PAPERCLIP_MCP_TOKEN_0");
    } finally {
      await rm(workspaceDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it("(b) mode builtin + servers: no -e, mcp__* allowlist, tokens only as child env, dir cleaned up", async () => {
    const workspaceDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-pi-builtin-ws-"));
    const logs: Array<{ stream: "stdout" | "stderr"; chunk: string }> = [];
    const snapshot: BuiltinSpawnSnapshot = { agentDir: undefined, mcpJson: null };
    installBuiltinSnapshotChild(snapshot);
    try {
      const { metas } = await runLocalExecute({
        runId: "run-builtin",
        workspaceDir,
        servers: BUILTIN_SERVERS,
        mode: "builtin",
        logs,
      });

      const call = spawnCall(0);
      const argv = call[2];
      // The bridge extension is NOT loaded in builtin mode.
      expect(argv).not.toContain("-e");
      expect(Object.keys(call[3].env)).not.toContain("PAPERCLIP_MCP_BRIDGE_CONFIG");
      // The --tools allowlist gains the mcp__* wildcard entry.
      const toolsIndex = argv.indexOf("--tools");
      expect(toolsIndex).toBeGreaterThanOrEqual(0);
      expect(argv[toolsIndex + 1].endsWith(",mcp__*")).toBe(true);

      // The fake pi read mcp.json at spawn time: ${PAPERCLIP_MCP_TOKEN_<n>}
      // placeholders, correct URLs, exposure direct, and NO token on disk.
      expect(snapshot.agentDir).toBeTruthy();
      expect(snapshot.agentDir).toContain("paperclip-pi-agent-");
      expect(snapshot.mcpJson).not.toBeNull();
      const parsed = JSON.parse(snapshot.mcpJson!) as {
        mcpServers: Record<string, { url: string; headers: { Authorization: string }; exposure: string }>;
      };
      const entries = Object.values(parsed.mcpServers);
      expect(entries).toHaveLength(2);
      expect(entries[0].url).toBe(BUILTIN_SERVERS[0].url);
      expect(entries[1].url).toBe(BUILTIN_SERVERS[1].url);
      expect(entries[0].headers.Authorization).toBe("Bearer ${PAPERCLIP_MCP_TOKEN_0}");
      expect(entries[1].headers.Authorization).toBe("Bearer ${PAPERCLIP_MCP_TOKEN_1}");
      expect(entries.every((entry) => entry.exposure === "direct")).toBe(true);
      expect(snapshot.mcpJson).not.toContain(BUILTIN_SERVERS[0].token);
      expect(snapshot.mcpJson).not.toContain(BUILTIN_SERVERS[1].token);

      // Child env: tokens + the 3 offline keys.
      expect(call[3].env.PAPERCLIP_MCP_TOKEN_0).toBe(BUILTIN_SERVERS[0].token);
      expect(call[3].env.PAPERCLIP_MCP_TOKEN_1).toBe(BUILTIN_SERVERS[1].token);
      expect(call[3].env.PI_OFFLINE).toBe("1");
      expect(call[3].env.PI_SKIP_VERSION_CHECK).toBe("1");
      expect(call[3].env.PI_TELEMETRY).toBe("0");

      // No token in any argv entry, onMeta env value, prompt or onLog line.
      for (const arg of argv) {
        for (const server of BUILTIN_SERVERS) expect(arg).not.toContain(server.token);
      }
      expect(metas).toHaveLength(1);
      const loggedEnv = metas[0].env as Record<string, string>;
      expect(Object.keys(loggedEnv)).not.toContain("PAPERCLIP_MCP_TOKEN_0");
      expect(Object.keys(loggedEnv)).not.toContain("PAPERCLIP_MCP_TOKEN_1");
      for (const value of Object.values(loggedEnv)) {
        for (const server of BUILTIN_SERVERS) expect(value).not.toContain(server.token);
      }
      expect(String(metas[0].prompt)).not.toContain("dummy-TOKEN");
      for (const entry of logs) {
        expect(entry.chunk).not.toContain("dummy-TOKEN");
      }

      // cleanup() ran on success: the run-scoped dir is gone again.
      await expect(stat(snapshot.agentDir!)).rejects.toThrow();
    } finally {
      await rm(workspaceDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it("(c) mode builtin + 0 servers: argv identical to mode unset, adapter adds only the 3 offline keys", async () => {
    const workspaceDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-pi-builtin-ws-"));
    try {
      await runLocalExecute({ runId: "run-c-unset", workspaceDir });
      await runLocalExecute({ runId: "run-c-builtin", workspaceDir, mode: "builtin", servers: [] });

      const unset = spawnCall(0);
      const builtinZero = spawnCall(1);
      expect(normalizeSessionArgv(unset[2])).toEqual(normalizeSessionArgv(builtinZero[2]));
      // The builtin run's env additionally echoes the agent-configured input
      // key PAPERCLIP_PI_MCP_MODE (it arrives via config env, not from the
      // adapter); exclude that input key so the assertion proves the ADAPTER
      // adds exactly the three offline keys and nothing else.
      const unsetEnv = { ...unset[3].env };
      delete unsetEnv.PAPERCLIP_PI_MCP_MODE;
      const builtinEnv = { ...builtinZero[3].env };
      delete builtinEnv.PAPERCLIP_PI_MCP_MODE;
      const unsetKeys = new Set(Object.keys(unsetEnv));
      const added = Object.keys(builtinEnv).filter((key) => !unsetKeys.has(key)).sort();
      expect(added).toEqual(["PI_OFFLINE", "PI_SKIP_VERSION_CHECK", "PI_TELEMETRY"]);
      // No connectors artefacts on the 0-server builtin path.
      expect(Object.keys(builtinEnv)).not.toContain("PAPERCLIP_MCP_TOKEN_0");
      expect(Object.keys(builtinEnv)).not.toContain("PAPERCLIP_MCP_BRIDGE_CONFIG");
      expect(builtinEnv.PI_CODING_AGENT_DIR).toBeUndefined();
    } finally {
      await rm(workspaceDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it("(d) mode builtin + remote target + servers: one stderr skip line, no builtin dir", async () => {
    const workspaceDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-pi-builtin-ws-"));
    const logs: Array<{ stream: "stdout" | "stderr"; chunk: string }> = [];
    const snapshot: BuiltinSpawnSnapshot = { agentDir: undefined, mcpJson: null };
    installBuiltinSnapshotChild(snapshot);
    try {
      await runLocalExecute({
        runId: "run-remote-builtin",
        workspaceDir,
        servers: BUILTIN_SERVERS,
        mode: "builtin",
        logs,
        executionTransport: {
          remoteExecution: {
            host: "127.0.0.1",
            port: 2222,
            username: "fixture",
            remoteWorkspacePath: "/remote/workspace",
            remoteCwd: "/remote/workspace",
            privateKey: "PRIVATE KEY",
            knownHosts: "[127.0.0.1]:2222 ssh-ed25519 AAAA",
            strictHostKeyChecking: true,
          },
        },
      });

      const skipLines = logs.filter(
        (entry) => entry.stream === "stderr" && entry.chunk.includes("built-in MCP skipped for remote execution"),
      );
      expect(skipLines).toHaveLength(1);
      const call = spawnCall(0);
      // No builtin dir was created and handed to the child.
      expect(snapshot.agentDir).toBeUndefined();
      expect(snapshot.mcpJson).toBeNull();
      // No connector artefacts anywhere on the remote builtin path.
      expect(call[2]).not.toContain("-e");
      for (const arg of call[2]) {
        for (const server of BUILTIN_SERVERS) expect(arg).not.toContain(server.token);
      }
      for (const value of Object.values(call[3].env)) {
        for (const server of BUILTIN_SERVERS) expect(value).not.toContain(server.token);
      }
    } finally {
      await rm(workspaceDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it("(e1) cleanup runs when the child exits non-zero", async () => {
    const workspaceDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-pi-builtin-ws-"));
    let capturedAgentDir: string | undefined;
    (runChildProcess as ReturnType<typeof vi.fn>).mockImplementationOnce(
      async (
        _runId: string,
        _command: string,
        _args: string[],
        opts: { env: Record<string, string> },
      ) => {
        capturedAgentDir = opts.env.PI_CODING_AGENT_DIR;
        return { ...successfulChildResult(), exitCode: 1, stderr: "MUR-3813 child failure" };
      },
    );
    try {
      const { result } = await runLocalExecute({
        runId: "run-e-fail",
        workspaceDir,
        servers: BUILTIN_SERVERS,
        mode: "builtin",
      });
      expect(result.exitCode).toBe(1);
      expect(capturedAgentDir).toBeTruthy();
      // cleanup() ran despite the failure: the run-scoped dir is gone.
      await expect(stat(capturedAgentDir!)).rejects.toThrow();
    } finally {
      await rm(workspaceDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it("(e2) cleanup runs when the child times out", async () => {
    const workspaceDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-pi-builtin-ws-"));
    let capturedAgentDir: string | undefined;
    (runChildProcess as ReturnType<typeof vi.fn>).mockImplementationOnce(
      async (
        _runId: string,
        _command: string,
        _args: string[],
        opts: { env: Record<string, string> },
      ) => {
        capturedAgentDir = opts.env.PI_CODING_AGENT_DIR;
        return {
          exitCode: null,
          signal: "SIGTERM",
          timedOut: true,
          stdout: "",
          stderr: "",
          pid: 7,
          startedAt: new Date().toISOString(),
        };
      },
    );
    try {
      const { result } = await runLocalExecute({
        runId: "run-e-timeout",
        workspaceDir,
        servers: BUILTIN_SERVERS,
        mode: "builtin",
      });
      expect(result.timedOut).toBe(true);
      expect(capturedAgentDir).toBeTruthy();
      // cleanup() ran despite the timeout: the run-scoped dir is gone.
      await expect(stat(capturedAgentDir!)).rejects.toThrow();
    } finally {
      await rm(workspaceDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });
});
