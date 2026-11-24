import { mkdir, mkdtemp, readFile, readlink, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { AdapterRuntimeMcpServer } from "@paperclipai/adapter-utils";
import { PI_MCP_TOKEN_ENV_PREFIX, PI_OFFLINE_ENV, applyBuiltinMcpToolPolicy, prepareBuiltinMcp } from "./mcp-builtin-config.js";

// MUR-3812 slice 1: the run-scoped Pi 1.6.0 built-in MCP config writer. The
// `mcp.json` on disk must hold ONLY the `${PAPERCLIP_MCP_TOKEN_<n>}`
// placeholders — the real tokens exist in the returned env and in no file.
const TOKEN_ONE = "dummy-token-one";
const TOKEN_TWO = "dummy-token-two";

const TWO_SERVERS: AdapterRuntimeMcpServer[] = [
  { name: "paperclip-board", url: "https://gateway.internal/mcp/board", token: TOKEN_ONE, connectionId: "conn-board" },
  { name: "paperclip-vault", url: "https://gateway.internal/mcp/vault", token: TOKEN_TWO, connectionId: "conn-vault" },
];

async function makeTmpRoot(): Promise<string> {
  return mkdtemp(path.join(os.tmpdir(), "paperclip-pi-builtin-mcp-test-"));
}

describe("prepareBuiltinMcp (MUR-3812)", () => {
  it("(a) returns null for zero servers (no dir, no file)", async () => {
    const tmpRoot = await makeTmpRoot();
    try {
      expect(await prepareBuiltinMcp({ servers: [], tmpRoot, hostAgentDir: "/nonexistent", managedAgentDir: null })).toBeNull();
    } finally {
      await rm(tmpRoot, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it("(b) writes the exact mcp.json shape with no token, 0600 file in a 0700 dir", async () => {
    const tmpRoot = await makeTmpRoot();
    try {
      const prepared = await prepareBuiltinMcp({ servers: TWO_SERVERS, tmpRoot, hostAgentDir: "/nonexistent", managedAgentDir: null });
      expect(prepared).not.toBeNull();
      expect(prepared!.agentDir.startsWith(path.join(tmpRoot, "paperclip-pi-agent-"))).toBe(true);
      expect((await stat(prepared!.agentDir)).mode & 0o777).toBe(0o700);

      const mcpJsonPath = path.join(prepared!.agentDir, "mcp.json");
      expect((await stat(mcpJsonPath)).mode & 0o777).toBe(0o600);

      // Exact byte shape: JSON.stringify output has no spaces, so raw compare works.
      const raw = await readFile(mcpJsonPath, "utf8");
      expect(raw).toBe(
        '{"mcpServers":{"paperclip-board":{"url":"https://gateway.internal/mcp/board","headers":{"Authorization":"Bearer ${PAPERCLIP_MCP_TOKEN_0}"},"exposure":"direct"},' +
          '"paperclip-vault":{"url":"https://gateway.internal/mcp/vault","headers":{"Authorization":"Bearer ${PAPERCLIP_MCP_TOKEN_1}"},"exposure":"direct"}}}',
      );
      expect(JSON.parse(raw)).toEqual({
        mcpServers: {
          "paperclip-board": { url: TWO_SERVERS[0].url, headers: { Authorization: "Bearer ${PAPERCLIP_MCP_TOKEN_0}" }, exposure: "direct" },
          "paperclip-vault": { url: TWO_SERVERS[1].url, headers: { Authorization: "Bearer ${PAPERCLIP_MCP_TOKEN_1}" }, exposure: "direct" },
        },
      });

      // The file never contains a token: raw `fs.readFile` + `includes`.
      expect(raw.includes(TOKEN_ONE)).toBe(false);
      expect(raw.includes(TOKEN_TWO)).toBe(false);
      expect(raw.includes("dummy-token")).toBe(false);

      await prepared!.cleanup();
    } finally {
      await rm(tmpRoot, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it("(c) symlinks present host agent files to their absolute host paths, skips missing files and never links skills", async () => {
    const tmpRoot = await makeTmpRoot();
    const hostAgentDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-pi-host-agent-"));
    try {
      const hostAuth = path.join(hostAgentDir, "auth.json");
      const hostSettings = path.join(hostAgentDir, "settings.json");
      await writeFile(hostAuth, "{}", { mode: 0o600 });
      await writeFile(hostSettings, "{}", { mode: 0o600 });
      await mkdir(path.join(hostAgentDir, "skills"));

      const prepared = await prepareBuiltinMcp({ servers: TWO_SERVERS, tmpRoot, hostAgentDir, managedAgentDir: null });
      expect(prepared).not.toBeNull();
      const agentDir = prepared!.agentDir;

      expect(await readlink(path.join(agentDir, "auth.json"))).toBe(hostAuth);
      expect(await readlink(path.join(agentDir, "settings.json"))).toBe(hostSettings);
      // models.json is missing in the host dir: skipped, not linked.
      await expect(stat(path.join(agentDir, "models.json"))).rejects.toThrow();
      // Run-scoped state stays run-scoped: skills is never linked.
      await expect(stat(path.join(agentDir, "skills"))).rejects.toThrow();

      await prepared!.cleanup();
    } finally {
      await rm(tmpRoot, { recursive: true, force: true }).catch(() => undefined);
      await rm(hostAgentDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it("(d) managed dir: mcp.json inside it, no symlinks, cleanup removes only mcp.json and keeps the dir", async () => {
    const tmpRoot = await makeTmpRoot();
    const managedAgentDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-pi-agent-config-"));
    try {
      const hostAgentDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-pi-host-agent-"));
      await writeFile(path.join(hostAgentDir, "auth.json"), "{}", { mode: 0o600 });

      const prepared = await prepareBuiltinMcp({ servers: TWO_SERVERS, tmpRoot, hostAgentDir, managedAgentDir });
      expect(prepared).not.toBeNull();
      expect(prepared!.agentDir).toBe(managedAgentDir);

      const mcpJsonPath = path.join(managedAgentDir, "mcp.json");
      expect((await stat(mcpJsonPath)).mode & 0o777).toBe(0o600);
      const raw = await readFile(mcpJsonPath, "utf8");
      expect(raw.includes(TOKEN_ONE)).toBe(false);
      expect(raw.includes(TOKEN_TWO)).toBe(false);
      // No symlinks are created in a managed dir.
      await assertAbsent(path.join(managedAgentDir, "auth.json"));

      await prepared!.cleanup();
      // Only the mcp.json is gone; the dir belongs to preparePiRuntimeConfig.
      await expect(stat(mcpJsonPath)).rejects.toThrow();
      expect((await stat(managedAgentDir)).isDirectory()).toBe(true);
    } finally {
      await rm(tmpRoot, { recursive: true, force: true }).catch(() => undefined);
      await rm(managedAgentDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it("(e) env carries PI_CODING_AGENT_DIR, the real tokens and PI_OFFLINE_ENV; loggedEnv has none of the token keys", async () => {
    const tmpRoot = await makeTmpRoot();
    try {
      const prepared = await prepareBuiltinMcp({ servers: TWO_SERVERS, tmpRoot, hostAgentDir: "/nonexistent", managedAgentDir: null });
      expect(prepared).not.toBeNull();

      expect(prepared!.env.PI_CODING_AGENT_DIR).toBe(prepared!.agentDir);
      expect(prepared!.env[`${PI_MCP_TOKEN_ENV_PREFIX}0`]).toBe(TOKEN_ONE);
      expect(prepared!.env[`${PI_MCP_TOKEN_ENV_PREFIX}1`]).toBe(TOKEN_TWO);
      for (const [key, value] of Object.entries(PI_OFFLINE_ENV)) {
        expect(prepared!.env[key]).toBe(value);
      }

      // loggedEnv: same non-token keys, no token VALUE and no PAPERCLIP_MCP_TOKEN_ key.
      expect(prepared!.loggedEnv).toEqual({ PI_CODING_AGENT_DIR: prepared!.agentDir, ...PI_OFFLINE_ENV });
      expect(JSON.stringify(prepared!.loggedEnv)).not.toContain(TOKEN_ONE);
      expect(JSON.stringify(prepared!.loggedEnv)).not.toContain(TOKEN_TWO);
      for (const key of Object.keys(prepared!.loggedEnv)) {
        expect(key.startsWith(PI_MCP_TOKEN_ENV_PREFIX)).toBe(false);
      }

      await prepared!.cleanup();
    } finally {
      await rm(tmpRoot, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it("(f) sanitizes names, falls back to server_<i> and appends _<i> on -/_ collisions, in input order", async () => {
    const tmpRoot = await makeTmpRoot();
    try {
      const servers: AdapterRuntimeMcpServer[] = [
        { name: "unity mcp", url: "u0", token: TOKEN_ONE, connectionId: "c0" },
        { name: "unity_mcp", url: "u1", token: TOKEN_ONE, connectionId: "c1" },
        { name: "", url: "u2", token: TOKEN_ONE, connectionId: "c2" },
        { name: "pi-2", url: "u3", token: TOKEN_ONE, connectionId: "c3" },
        { name: "pi_2", url: "u4", token: TOKEN_ONE, connectionId: "c4" },
        { name: "café-mcp", url: "u5", token: TOKEN_ONE, connectionId: "c5" },
      ];
      const prepared = await prepareBuiltinMcp({ servers, tmpRoot, hostAgentDir: "/nonexistent", managedAgentDir: null });
      expect(prepared!.serverNames).toEqual(["unity_mcp", "unity_mcp_1", "server_2", "pi-2", "pi_2_4", "caf_-mcp"]);
      // The collision suffix also lands in the written config, keyed by the sanitized name.
      const raw = await readFile(path.join(prepared!.agentDir, "mcp.json"), "utf8");
      expect(Object.keys(JSON.parse(raw).mcpServers)).toEqual(prepared!.serverNames);
      await prepared!.cleanup();
    } finally {
      await rm(tmpRoot, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it("rethrows write errors and leaves nothing behind (behaviour 6)", async () => {
    const tmpRoot = await makeTmpRoot();
    // Managed dir does not exist: the mcp.json write fails, nothing was created.
    const missingManagedDir = path.join(tmpRoot, "does-not-exist");
    await expect(
      prepareBuiltinMcp({ servers: TWO_SERVERS, tmpRoot, hostAgentDir: "/nonexistent", managedAgentDir: missingManagedDir }),
    ).rejects.toThrow();
    await expect(stat(missingManagedDir)).rejects.toThrow();

    // A caller-owned managed dir with a directory at mcp.json survives the error path.
    const ownedDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-pi-agent-config-"));
    try {
      await mkdir(path.join(ownedDir, "mcp.json"));
      await expect(
        prepareBuiltinMcp({ servers: TWO_SERVERS, tmpRoot, hostAgentDir: "/nonexistent", managedAgentDir: ownedDir }),
      ).rejects.toThrow();
      expect((await stat(ownedDir)).isDirectory()).toBe(true);
    } finally {
      await rm(ownedDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });
});

describe("applyBuiltinMcpToolPolicy (MUR-3812)", () => {
  const BASE_ARGS = ["--mode", "json", "-p", "--tools", "read,bash,edit,write,grep,find,ls", "--session", "<session>"];

  it("(g) active: appends ,mcp__* to the --tools value", () => {
    const result = applyBuiltinMcpToolPolicy(BASE_ARGS, true);
    expect(result).toEqual([...BASE_ARGS.slice(0, 4), "read,bash,edit,write,grep,find,ls,mcp__*", ...BASE_ARGS.slice(5)]);
  });

  it("(g) active: an existing mcp__ entry is left untouched", () => {
    const args = ["--tools", "read,mcp__custom,bash"];
    expect(applyBuiltinMcpToolPolicy(args, true)).toEqual(args);
  });

  it("(g) active: no --tools flag and a dangling --tools are left untouched", () => {
    const withoutTools = ["--mode", "json", "-p", "--session", "<session>"];
    expect(applyBuiltinMcpToolPolicy(withoutTools, true)).toEqual(withoutTools);
    const dangling = ["--mode", "json", "--tools"];
    expect(applyBuiltinMcpToolPolicy(dangling, true)).toEqual(dangling);
  });

  it("(g) inactive: args byte-identical even with a --tools value", () => {
    expect(applyBuiltinMcpToolPolicy(BASE_ARGS, false)).toEqual(BASE_ARGS);
  });

  it("(g) never mutates the caller's array and always returns a copy", () => {
    const original = [...BASE_ARGS];
    const result = applyBuiltinMcpToolPolicy(BASE_ARGS, true);
    expect(BASE_ARGS).toEqual(original);
    expect(result).not.toBe(BASE_ARGS);
    expect(applyBuiltinMcpToolPolicy(BASE_ARGS, false)).not.toBe(BASE_ARGS);
  });
});

describe("cleanup (MUR-3812)", () => {
  it("(h) is idempotent: twice, and after the target is already gone, it never rejects", async () => {
    const tmpRoot = await makeTmpRoot();
    try {
      // Unmanaged: whole dir, twice, then again after manual removal.
      const prepared = await prepareBuiltinMcp({ servers: TWO_SERVERS, tmpRoot, hostAgentDir: "/nonexistent", managedAgentDir: null });
      expect(prepared).not.toBeNull();
      await prepared!.cleanup();
      await expect(stat(prepared!.agentDir)).rejects.toThrow();
      await expect(prepared!.cleanup()).resolves.toBeUndefined();
      await rm(prepared!.agentDir, { recursive: true, force: true }).catch(() => undefined);
      await expect(prepared!.cleanup()).resolves.toBeUndefined();

      // Managed: only the mcp.json, twice.
      const managedAgentDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-pi-agent-config-"));
      try {
        const managed = await prepareBuiltinMcp({ servers: TWO_SERVERS, tmpRoot, hostAgentDir: "/nonexistent", managedAgentDir });
        expect(managed).not.toBeNull();
        await managed!.cleanup();
        await managed!.cleanup();
        await rm(managedAgentDir, { recursive: true, force: true }).catch(() => undefined);
        await expect(managed!.cleanup()).resolves.toBeUndefined();
      } finally {
        await rm(managedAgentDir, { recursive: true, force: true }).catch(() => undefined);
      }
    } finally {
      await rm(tmpRoot, { recursive: true, force: true }).catch(() => undefined);
    }
  });
});

/** `stat` that rejects when the entry does not exist, for "was NOT created" checks. */
async function assertAbsent(target: string): Promise<void> {
  try {
    await stat(target);
  } catch {
    return; // absent: good
  }
  throw new Error(`${target} unexpectedly exists`);
}
