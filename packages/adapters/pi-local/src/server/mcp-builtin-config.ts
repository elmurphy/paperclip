import fs from "node:fs/promises";
import path from "node:path";
import type { AdapterRuntimeMcpServer } from "@paperclipai/adapter-utils";

/** Env prefix of the per-server bearer tokens handed to the Pi child process. */
export const PI_MCP_TOKEN_ENV_PREFIX = "PAPERCLIP_MCP_TOKEN_";

/** Env for the Pi 1.6.0 child: no catalog refresh, no pi.dev version check, no telemetry. */
export const PI_OFFLINE_ENV: Readonly<Record<string, string>> = {
  PI_OFFLINE: "1",
  PI_SKIP_VERSION_CHECK: "1",
  PI_TELEMETRY: "0",
};

/**
 * Host agent files that are symlinked into the run-scoped agent dir. Anything
 * else that may live in the host dir (`skills`, `sessions`, `trust.json`, …)
 * is intentionally NOT linked: run-scoped state must stay run-scoped.
 */
const HOST_AGENT_LINK_FILES = ["auth.json", "models.json", "settings.json"] as const;

export interface PrepareBuiltinMcpInput {
  /** Paperclip gateway servers reported by `ctx.runtimeMcp.getServers()`. */
  servers: AdapterRuntimeMcpServer[];
  /** Root for the run-scoped agent dir (`PAPERCLIP_RUN_SCRATCH_DIR` or `os.tmpdir()`). */
  tmpRoot: string;
  /** Dir holding auth.json / models.json / settings.json (default `~/.pi/agent`). */
  hostAgentDir: string;
  /** `preparePiRuntimeConfig().agentConfigDir`; non-null = reuse it instead of a new dir. */
  managedAgentDir: string | null;
}

/** Handle for the run-scoped built-in MCP config. `cleanup` never throws. */
export interface PreparedBuiltinMcp {
  /** Value for env `PI_CODING_AGENT_DIR`. */
  agentDir: string;
  /** `PI_CODING_AGENT_DIR` + `PAPERCLIP_MCP_TOKEN_<n>` (holds tokens) + `PI_OFFLINE_ENV`. */
  env: Record<string, string>;
  /** Same keys WITHOUT the `PAPERCLIP_MCP_TOKEN_<n>` entries (safe for logs). */
  loggedEnv: Record<string, string>;
  /** Sanitized Pi server names, same order as the input servers. */
  serverNames: string[];
  /** Removes the run artefacts; idempotent, never rejects. */
  cleanup: () => Promise<void>;
}

/**
 * Sanitize a server name for Pi and keep it unique. Pi treats names that
 * differ only in `-` vs `_` as the same server, so the collision key
 * normalizes `-` to `_`; a colliding candidate gets `_<inputIndex>` appended
 * until its key is unique. A name that sanitizes to nothing becomes
 * `server_<inputIndex>`.
 */
function assignServerName(name: string, index: number, seenKeys: Set<string>): string {
  let candidate = name.replace(/[^A-Za-z0-9_-]/g, "_");
  if (candidate.length === 0) candidate = `server_${index}`;
  let key = candidate.replace(/-/g, "_");
  while (seenKeys.has(key)) {
    candidate = `${candidate}_${index}`;
    key = candidate.replace(/-/g, "_");
  }
  seenKeys.add(key);
  return candidate;
}

/**
 * Symlink the present host agent files into the run-scoped agent dir. Missing
 * host files are skipped (Pi falls back to its own defaults). Only the three
 * files in `HOST_AGENT_LINK_FILES` are ever linked.
 */
async function linkHostAgentFiles(hostAgentDir: string, agentDir: string): Promise<void> {
  for (const fileName of HOST_AGENT_LINK_FILES) {
    const hostPath = path.resolve(hostAgentDir, fileName);
    try {
      await fs.stat(hostPath);
    } catch {
      continue; // missing host file: skip, Pi uses its own default
    }
    await fs.symlink(hostPath, path.join(agentDir, fileName));
  }
}

/**
 * Prepare the run-scoped Pi 1.6.0 built-in MCP config. Pi 1.6.0 reads MCP
 * servers from `$PI_CODING_AGENT_DIR/mcp.json` (there is no config-path
 * flag), so this writes that file with the literal placeholder
 * `${PAPERCLIP_MCP_TOKEN_<i>}` in the `Authorization` header and puts the
 * real tokens into the child env only: the file on disk never contains a
 * token. `exposure: "direct"` is required because the default `codemode`
 * does not declare tools to the model.
 *
 * Returns `null` when there are no servers, so a run without governed
 * connectors behaves exactly like before (no dir, no file, no env).
 *
 * With `managedAgentDir === null` a fresh `paperclip-pi-agent-` temp dir under
 * `tmpRoot` is created (0700), the host agent files are symlinked in and
 * `cleanup` removes the whole dir. With a managed dir the `mcp.json` (0600)
 * is written inside it, no dir and no symlinks are created, and `cleanup`
 * removes only that file (the dir belongs to `preparePiRuntimeConfig`).
 * On any write error everything this call created is removed and the error is
 * rethrown. The file is written with mode 0600 and explicitly `chmod`ed so
 * the mode holds regardless of umask.
 */
export async function prepareBuiltinMcp(input: PrepareBuiltinMcpInput): Promise<PreparedBuiltinMcp | null> {
  if (input.servers.length === 0) return null;

  const seenKeys = new Set<string>();
  const serverNames = input.servers.map((server, index) => assignServerName(server.name, index, seenKeys));

  const mcpServers: Record<
    string,
    { url: string; headers: { Authorization: string }; exposure: "direct" }
  > = {};
  const tokenEnv: Record<string, string> = {};
  input.servers.forEach((server, index) => {
    const envName = `${PI_MCP_TOKEN_ENV_PREFIX}${index}`;
    mcpServers[serverNames[index]] = {
      url: server.url,
      headers: { Authorization: `Bearer \${${envName}}` },
      exposure: "direct",
    };
    tokenEnv[envName] = server.token;
  });

  // fs.promises.mkdtemp takes no `mode` option (type-level); the chmod below
  // enforces 0700 before any file lands inside.
  const agentDir =
    input.managedAgentDir ?? (await fs.mkdtemp(path.join(input.tmpRoot, "paperclip-pi-agent-")));
  const mcpJsonPath = path.join(agentDir, "mcp.json");
  const removeCreated = async (): Promise<void> => {
    if (input.managedAgentDir === null) {
      await fs.rm(agentDir, { recursive: true, force: true }).catch(() => undefined);
    } else {
      await fs.rm(mcpJsonPath, { force: true }).catch(() => undefined);
    }
  };

  try {
    if (input.managedAgentDir === null) {
      await fs.chmod(agentDir, 0o700);
      await linkHostAgentFiles(input.hostAgentDir, agentDir);
    }
    await fs.writeFile(mcpJsonPath, JSON.stringify({ mcpServers }), { mode: 0o600 });
    await fs.chmod(mcpJsonPath, 0o600);

    return {
      agentDir,
      env: { PI_CODING_AGENT_DIR: agentDir, ...PI_OFFLINE_ENV, ...tokenEnv },
      loggedEnv: { PI_CODING_AGENT_DIR: agentDir, ...PI_OFFLINE_ENV },
      serverNames,
      cleanup: async (): Promise<void> => {
        await removeCreated();
      },
    };
  } catch (error) {
    await removeCreated();
    throw error;
  }
}

/**
 * Slice-2 `--tools` policy for Pi 1.6.0 built-in MCP. Pi's `--tools <list>`
 * flag is an allowlist that hides MCP tools unless one comma-separated entry
 * starts with `mcp__` (proven by the MUR-3811 inventory run). When `active`
 * and the args hold `--tools <value>` whose value has no `mcp__` entry, the
 * value becomes `<value>,mcp__*`; otherwise the args are returned unchanged
 * (no `--tools`, a dangling `--tools` without a value, an existing `mcp__`
 * entry, or `active = false`). Pure: never mutates the caller's array and
 * always returns a copy.
 */
export function applyBuiltinMcpToolPolicy(args: readonly string[], active: boolean): string[] {
  const result = [...args];
  if (!active) return result;
  const index = result.indexOf("--tools");
  if (index === -1 || index + 1 >= result.length) return result;
  const value = result[index + 1];
  if (value.split(",").some((entry) => entry.startsWith("mcp__"))) return result;
  result[index + 1] = `${value},mcp__*`;
  return result;
}
