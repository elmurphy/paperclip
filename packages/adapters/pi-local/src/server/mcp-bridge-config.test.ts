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
import { prepareMcpBridge, preparePiMcpBridge, redactBridgeSecrets, resolveBridgeExtensionPath } from "./mcp-bridge-config.js";

// MUR-3791 Slice B: execute.ts wiring + run-scoped config for the Paperclip MCP
// bridge. Slice A ships the real extension; these tests stub its entry file
// (created only when absent, removed afterwards) so the wiring can be proven.
const BRIDGE_SERVERS: AdapterRuntimeMcpServer[] = [
  {
    name: "paperclip-board",
    url: "https://gateway.internal/mcp/board",
    token: "tok-BRIDGE-SECRET-ONE",
    connectionId: "conn-board",
  },
  {
    name: "paperclip-vault",
    url: "https://gateway.internal/mcp/vault",
    token: "tok-BRIDGE-SECRET-TWO",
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
    await writeFile(bridgeExtensionPath, "// MUR-3791-B test stub; slice A ships the real extension.\n");
    createdExtensionStub = true;
  }
});

afterAll(async () => {
  if (!createdExtensionStub) return;
  // Remove only what this test created: the file, then the dir while empty.
  await rm(bridgeExtensionPath, { force: true }).catch(() => undefined);
  await rm(path.dirname(bridgeExtensionPath), { force: true }).catch(() => undefined);
});

afterEach(async () => {
  vi.clearAllMocks();
});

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

type SpawnCall = [string, string, string[], { env: Record<string, string> }];

function spawnCall(index: number): SpawnCall {
  const calls = runChildProcess.mock.calls as unknown as SpawnCall[];
  expect(calls.length).toBeGreaterThan(index);
  return calls[index];
}

// The session file path embeds a fresh timestamp on every run; blank it out so
// two runs of the same input can be compared argv-for-argv.
function normalizeSessionArgv(argv: string[]): string[] {
  const copy = [...argv];
  const index = copy.indexOf("--session");
  if (index >= 0 && index + 1 < copy.length) copy[index + 1] = "<session>";
  return copy;
}

async function runLocalExecute(options: {
  runId: string;
  workspaceDir: string;
  servers?: AdapterRuntimeMcpServer[];
  onLog?: (stream: "stdout" | "stderr", chunk: string) => Promise<void>;
}): Promise<Array<Record<string, unknown>>> {
  const metas: Array<Record<string, unknown>> = [];
  await execute({
    runId: options.runId,
    agent: {
      id: "agent-1",
      companyId: "company-1",
      name: "Pi Builder",
      adapterType: "pi_local",
      adapterConfig: {},
    },
    runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
    config: { command: "pi", model: "openai/gpt-5.4-mini" },
    context: {
      paperclipWorkspace: { cwd: options.workspaceDir, source: "project_primary" },
      taskId: "issue-1",
    },
    runtimeMcp: options.servers ? { getServers: () => options.servers ?? [] } : undefined,
    onMeta: async (meta) => {
      metas.push(meta as unknown as Record<string, unknown>);
    },
    onLog: options.onLog ?? (async () => {}),
  });
  return metas;
}

describe("prepareMcpBridge (MUR-3791)", () => {
  it("returns null for zero servers", async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "paperclip-pi-mcp-test-"));
    try {
      expect(await prepareMcpBridge([], { tmpRoot })).toBeNull();
    } finally {
      await rm(tmpRoot, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it("writes a 0600 config in a 0700 dir, maps servers 1:1 and removes it on cleanup", async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "paperclip-pi-mcp-test-"));
    try {
      const prepared = await prepareMcpBridge(BRIDGE_SERVERS, { tmpRoot });
      expect(prepared).not.toBeNull();
      const configPath = prepared!.configPath;
      expect(path.dirname(configPath)).toContain(path.join(tmpRoot, "paperclip-pi-mcp-"));
      expect((await stat(path.dirname(configPath))).mode & 0o777).toBe(0o700);
      expect((await stat(configPath)).mode & 0o777).toBe(0o600);
      const content = JSON.parse(await readFile(configPath, "utf8"));
      expect(content).toEqual({
        version: 1,
        servers: BRIDGE_SERVERS.map((server) => ({
          name: server.name,
          url: server.url,
          token: server.token,
          connectionId: server.connectionId,
        })),
      });
      await prepared!.cleanup();
      await expect(stat(path.dirname(configPath))).rejects.toThrow();
    } finally {
      await rm(tmpRoot, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it("returns null and logs one stderr line when the extension file is missing", async () => {
    const logs: Array<{ stream: "stdout" | "stderr"; chunk: string }> = [];
    const prepared = await preparePiMcpBridge({
      servers: BRIDGE_SERVERS,
      isRemote: false,
      tmpRoot: os.tmpdir(),
      extensionPath: "/nonexistent/paperclip-pi-mcp-bridge/index.ts",
      onLog: async (stream, chunk) => {
        logs.push({ stream, chunk });
      },
    });
    expect(prepared).toBeNull();
    expect(logs).toHaveLength(1);
    expect(logs[0].stream).toBe("stderr");
    expect(logs[0].chunk).toContain("MCP bridge extension missing");
  });

  it("returns null and logs one stderr line for remote targets", async () => {
    const logs: Array<{ stream: "stdout" | "stderr"; chunk: string }> = [];
    const prepared = await preparePiMcpBridge({
      servers: BRIDGE_SERVERS,
      isRemote: true,
      tmpRoot: os.tmpdir(),
      extensionPath: bridgeExtensionPath,
      onLog: async (stream, chunk) => {
        logs.push({ stream, chunk });
      },
    });
    expect(prepared).toBeNull();
    expect(logs).toHaveLength(1);
    expect(logs[0].stream).toBe("stderr");
    expect(logs[0].chunk).toContain("MCP bridge skipped");
  });
});

describe("redactBridgeSecrets (MUR-3791)", () => {
  it("removes bare tokens and Bearer <token> occurrences", () => {
    const text = [
      "connecting to https://gateway.internal/mcp/board?token=tok-BRIDGE-SECRET-ONE",
      "Authorization: Bearer tok-BRIDGE-SECRET-TWO",
      "raw token tok-BRIDGE-SECRET-ONE in plain text",
    ].join("\n");
    const redacted = redactBridgeSecrets(text, BRIDGE_SERVERS);
    expect(redacted).not.toContain("tok-BRIDGE-SECRET-ONE");
    expect(redacted).not.toContain("tok-BRIDGE-SECRET-TWO");
    expect(redacted).toContain("Authorization: [redacted]");
    expect(redacted).toContain("raw token [redacted] in plain text");
    expect(redactBridgeSecrets("untouched", [])).toBe("untouched");
  });
});

describe("pi_local execute wiring (MUR-3791)", () => {
  it("keeps a zero-server run byte-identical to a baseline run without runtimeMcp", async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "paperclip-pi-mcp-test-"));
    const workspaceDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-pi-mcp-ws-"));
    try {
      await runLocalExecute({ runId: "run-baseline", workspaceDir });
      await runLocalExecute({ runId: "run-baseline", workspaceDir, servers: [] });

      const baseline = spawnCall(0);
      const zeroServers = spawnCall(1);
      // Identical argv (modulo the fresh session path) and identical env keys.
      expect(normalizeSessionArgv(baseline[2])).toEqual(normalizeSessionArgv(zeroServers[2]));
      expect(Object.keys(baseline[3].env).sort()).toEqual(Object.keys(zeroServers[3].env).sort());
      // No bridge artefacts on the baseline path.
      expect(baseline[2]).not.toContain("-e");
      expect(Object.keys(baseline[3].env)).not.toContain("PAPERCLIP_MCP_BRIDGE_CONFIG");
      expect(Object.keys(zeroServers[3].env)).not.toContain("PAPERCLIP_MCP_BRIDGE_CONFIG");
    } finally {
      await rm(tmpRoot, { recursive: true, force: true }).catch(() => undefined);
      await rm(workspaceDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it("passes -e <extension> and PAPERCLIP_MCP_BRIDGE_CONFIG without leaking tokens", async () => {
    const workspaceDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-pi-mcp-ws-"));
    let bridgeSnapshot: { configPath: string; dirMode: number; fileMode: number; content: string } | null = null;
    (runChildProcess as ReturnType<typeof vi.fn>).mockImplementationOnce(
      async (
        _runId: string,
        _command: string,
        _args: string[],
        opts: { env: Record<string, string> },
      ) => {
        const configPath = opts.env.PAPERCLIP_MCP_BRIDGE_CONFIG ?? "";
        const [dirStat, fileStat, content] = await Promise.all([
          stat(path.dirname(configPath)),
          stat(configPath),
          readFile(configPath, "utf8"),
        ]);
        bridgeSnapshot = {
          configPath,
          dirMode: dirStat.mode & 0o777,
          fileMode: fileStat.mode & 0o777,
          content,
        };
        return successfulChildResult();
      },
    );
    try {
      const metas = await runLocalExecute({ runId: "run-bridge", workspaceDir, servers: BRIDGE_SERVERS });

      // The snapshot was taken while the config file still existed (inside the child).
      expect(bridgeSnapshot).not.toBeNull();
      const configPath = bridgeSnapshot!.configPath;
      expect(bridgeSnapshot!.dirMode).toBe(0o700);
      expect(bridgeSnapshot!.fileMode).toBe(0o600);
      expect(JSON.parse(bridgeSnapshot!.content)).toEqual({
        version: 1,
        servers: BRIDGE_SERVERS.map((server) => ({
          name: server.name,
          url: server.url,
          token: server.token,
          connectionId: server.connectionId,
        })),
      });

      const call = spawnCall(0);
      const argv = call[2];
      const extensionIndex = argv.indexOf("-e");
      expect(extensionIndex).toBeGreaterThanOrEqual(0);
      expect(argv[extensionIndex + 1]).toBe(bridgeExtensionPath);
      for (const arg of argv) {
        for (const server of BRIDGE_SERVERS) expect(arg).not.toContain(server.token);
      }
      expect(call[3].env.PAPERCLIP_MCP_BRIDGE_CONFIG).toBe(configPath);
      for (const value of Object.values(call[3].env)) {
        for (const server of BRIDGE_SERVERS) expect(value).not.toContain(server.token);
      }

      // onMeta: commandArgs carry -e <path> but no tokens; env shows the path only.
      expect(metas).toHaveLength(1);
      const commandArgs = metas[0].commandArgs as string[];
      expect(commandArgs.indexOf("-e")).toBeGreaterThanOrEqual(0);
      for (const arg of commandArgs) {
        for (const server of BRIDGE_SERVERS) expect(arg).not.toContain(server.token);
      }
      const loggedEnv = metas[0].env as Record<string, string>;
      expect(loggedEnv.PAPERCLIP_MCP_BRIDGE_CONFIG).toBe(configPath);
      for (const value of Object.values(loggedEnv)) {
        for (const server of BRIDGE_SERVERS) expect(value).not.toContain(server.token);
      }

      // cleanup() ran on success: the whole run-scoped dir is gone again.
      await expect(stat(configPath)).rejects.toThrow();
      await expect(stat(path.dirname(configPath))).rejects.toThrow();
    } finally {
      await rm(workspaceDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it("removes the run-scoped config when the child process throws", async () => {
    const workspaceDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-pi-mcp-ws-"));
    let capturedConfigPath: string | null = null;
    (runChildProcess as ReturnType<typeof vi.fn>).mockImplementationOnce(
      async (
        _runId: string,
        _command: string,
        _args: string[],
        opts: { env: Record<string, string> },
      ) => {
        capturedConfigPath = opts.env.PAPERCLIP_MCP_BRIDGE_CONFIG ?? null;
        throw new Error("MUR-3791 spawn failure");
      },
    );
    try {
      await expect(
        runLocalExecute({ runId: "run-bridge-throws", workspaceDir, servers: BRIDGE_SERVERS }),
      ).rejects.toThrow("MUR-3791 spawn failure");
      expect(capturedConfigPath).not.toBeNull();
      // cleanup() ran despite the failure: dir and file are gone.
      await expect(stat(capturedConfigPath!)).rejects.toThrow();
      await expect(stat(path.dirname(capturedConfigPath!))).rejects.toThrow();
    } finally {
      await rm(workspaceDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it("skips the bridge on remote execution and logs one stderr line", async () => {
    const workspaceDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-pi-mcp-ws-"));
    const logs: Array<{ stream: "stdout" | "stderr"; chunk: string }> = [];
    try {
      await execute({
        runId: "run-remote-bridge",
        agent: {
          id: "agent-1",
          companyId: "company-1",
          name: "Pi Builder",
          adapterType: "pi_local",
          adapterConfig: {},
        },
        runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
        config: { command: "pi", model: "openai/gpt-5.4-mini" },
        context: { paperclipWorkspace: { cwd: workspaceDir, source: "project_primary" } },
        runtimeMcp: { getServers: () => BRIDGE_SERVERS },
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
        onLog: async (stream, chunk) => {
          logs.push({ stream, chunk });
        },
      });

      const call = spawnCall(0);
      expect(call[2]).not.toContain("-e");
      expect(Object.keys(call[3].env)).not.toContain("PAPERCLIP_MCP_BRIDGE_CONFIG");
      const skipLines = logs.filter(
        (entry) => entry.stream === "stderr" && entry.chunk.includes("MCP bridge skipped"),
      );
      expect(skipLines).toHaveLength(1);
      // No bridge artefacts anywhere on the remote path: no tokens in argv/env.
      for (const arg of call[2]) {
        for (const server of BRIDGE_SERVERS) expect(arg).not.toContain(server.token);
      }
      for (const value of Object.values(call[3].env)) {
        for (const server of BRIDGE_SERVERS) expect(value).not.toContain(server.token);
      }
    } finally {
      await rm(workspaceDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });
});
