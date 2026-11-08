import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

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
  resolveCommandForLogs: vi.fn(async () => "ssh://fixture@127.0.0.1:2222/remote/workspace :: pi"),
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

// MUR-2425: `pi_local` passed the whole user prompt as the last argv entry.
// Linux caps a single argv entry at MAX_ARG_STRLEN (128 KiB), and a real
// MUR-703 comment history produced a 176 KB entry, so the spawn failed with
// E2BIG. The prompt must travel on stdin instead.
describe("pi prompt delivery", () => {
  const cleanupDirs: string[] = [];
  // Bigger than MAX_ARG_STRLEN, smaller than the 190,000-byte production proof.
  const hugeSection = "MUR-2425-ARGV-SENTINEL " + "z".repeat(200_000);

  afterEach(async () => {
    vi.clearAllMocks();
    while (cleanupDirs.length > 0) {
      const dir = cleanupDirs.pop();
      if (!dir) continue;
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it("sends a 200 KB prompt on stdin and keeps argv entries small", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-pi-stdin-"));
    cleanupDirs.push(rootDir);
    const workspaceDir = path.join(rootDir, "workspace");
    await mkdir(workspaceDir, { recursive: true });

    const metas: Array<Record<string, unknown>> = [];
    await execute({
      runId: "run-stdin",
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
        paperclipWorkspace: { cwd: workspaceDir, source: "project_primary" },
        paperclipTaskMarkdownAssignment: hugeSection,
        taskId: "issue-1",
      },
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
      onMeta: async (meta) => {
        metas.push(meta as unknown as Record<string, unknown>);
      },
      onLog: async () => {},
    });

    const call = runChildProcess.mock.calls[0] as unknown as
      | [string, string, string[], { stdin?: string }]
      | undefined;
    expect(call).toBeDefined();
    const argv = call?.[2] ?? [];
    const stdin = call?.[3]?.stdin;

    // The prompt itself is on stdin, intact and well past MAX_ARG_STRLEN.
    expect(typeof stdin).toBe("string");
    expect(Buffer.byteLength(stdin!, "utf8")).toBeGreaterThan(200_000);
    expect(stdin).toContain("MUR-2425-ARGV-SENTINEL");

    // No single argv entry may approach the Linux per-argument limit.
    for (const arg of argv) {
      expect(Buffer.byteLength(arg, "utf8")).toBeLessThan(100_000);
    }
    expect(argv).not.toContain("MUR-2425-ARGV-SENTINEL");
    expect(argv.some((arg) => arg.includes("MUR-2425-ARGV-SENTINEL"))).toBe(false);

    // onMeta still reports the prompt, and commandArgs no longer carries it.
    expect(metas).toHaveLength(1);
    const meta = metas[0];
    expect(String(meta.prompt)).toContain("MUR-2425-ARGV-SENTINEL");
    expect((meta.commandArgs as string[]).some((arg) => arg.includes("MUR-2425-ARGV-SENTINEL"))).toBe(false);
  });
});
