import fs from "node:fs/promises";
import path from "node:path";
import type { AdapterRuntimeMcpServer } from "@paperclipai/adapter-utils";

/** Handle for the run-scoped bridge config file. `cleanup` never throws. */
export interface PreparedMcpBridge {
  /** Absolute path of the 0600 `servers.json` inside a 0700 temp dir. */
  configPath: string;
  /** Removes the temp dir; safe to call more than once, never rejects. */
  cleanup: () => Promise<void>;
}

export interface PreparePiMcpBridgeInput {
  /** Paperclip gateway servers reported by `ctx.runtimeMcp.getServers()`. */
  servers: AdapterRuntimeMcpServer[];
  /** Remote targets never get the bridge; the caller logs one stderr line. */
  isRemote: boolean;
  /** Root for the run-scoped config dir (`PAPERCLIP_RUN_SCRATCH_DIR` or `os.tmpdir()`). */
  tmpRoot: string;
  /** Absolute path of the bridge extension entry (`resolveBridgeExtensionPath`). */
  extensionPath: string;
  onLog: (stream: "stdout" | "stderr", chunk: string) => Promise<void>;
}

/**
 * Entry path of the Paperclip MCP bridge extension, handed to Pi via `-e`.
 * Resolves next to this adapter's compiled output:
 * `<pkg>/(src|dist)/pi-extensions/paperclip-mcp-bridge/index.ts`.
 */
export function resolveBridgeExtensionPath(moduleDir: string): string {
  return path.resolve(moduleDir, "../pi-extensions/paperclip-mcp-bridge/index.ts");
}

/**
 * Write the Paperclip MCP gateway servers into a run-scoped config file for the
 * Pi MCP bridge extension. Returns `null` when there are no servers, so a run
 * without governed connectors behaves exactly like before (no file, no env,
 * no extra args). The directory is created 0700 and the file 0600 (explicit
 * `chmod` after write so the mode holds regardless of umask); server tokens
 * exist only inside this file and never in argv, env values or logs.
 */
export async function prepareMcpBridge(
  servers: AdapterRuntimeMcpServer[],
  options: { tmpRoot: string },
): Promise<PreparedMcpBridge | null> {
  if (servers.length === 0) return null;
  // fs.promises.mkdtemp takes no `mode` option (type-level); the chmod below
  // enforces 0700 before the token file is written.
  const bridgeDir = await fs.mkdtemp(path.join(options.tmpRoot, "paperclip-pi-mcp-"));
  try {
    await fs.chmod(bridgeDir, 0o700);
    const configPath = path.join(bridgeDir, "servers.json");
    const payload = JSON.stringify({
      version: 1,
      servers: servers.map((server) => ({
        name: server.name,
        url: server.url,
        token: server.token,
        connectionId: server.connectionId,
      })),
    });
    await fs.writeFile(configPath, payload, { mode: 0o600 });
    await fs.chmod(configPath, 0o600);
    return {
      configPath,
      cleanup: async (): Promise<void> => {
        await fs.rm(bridgeDir, { recursive: true, force: true }).catch(() => undefined);
      },
    };
  } catch (error) {
    await fs.rm(bridgeDir, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

/**
 * Decide whether and how this run gets the MCP bridge. A run without servers
 * is a silent no-op (byte-identical behaviour to the pre-bridge adapter); a
 * remote target or a missing extension logs exactly one stderr line and never
 * fails the run; otherwise the run-scoped config file is prepared.
 */
export async function preparePiMcpBridge(input: PreparePiMcpBridgeInput): Promise<PreparedMcpBridge | null> {
  if (input.servers.length === 0) return null;
  if (input.isRemote) {
    await input.onLog("stderr", "[paperclip] MCP bridge skipped for remote execution; connectors disabled\n");
    return null;
  }
  try {
    await fs.access(input.extensionPath);
  } catch {
    await input.onLog("stderr", "[paperclip] MCP bridge extension missing; connectors disabled\n");
    return null;
  }
  return prepareMcpBridge(input.servers, { tmpRoot: input.tmpRoot });
}

/** Result of the MUR-3791 (slice D2) `--tools` policy. */
export interface PiToolAllowlistPolicy {
  /** Args after the policy: the first `--tools <value>` pair removed iff `bridgeActive`. */
  args: string[];
  /** Exact value for env `PAPERCLIP_PI_BUILTIN_TOOLS`; `null` when it must not be set. */
  builtinTools: string | null;
}

/**
 * MUR-3791 (slice D2) tool policy. Pi's `--tools <list>` flag is an allowlist
 * across built-in AND extension tools, so with the MCP bridge active it would
 * hide every bridged tool (`mcp_<server>_<tool>`, names unknown before the
 * run). Contract with slice D1: when the bridge is active, the first
 * `--tools <value>` pair is removed from argv and the exact same value is
 * returned for env `PAPERCLIP_PI_BUILTIN_TOOLS` so the bridge extension can
 * re-activate the built-in tools. When the bridge is NOT active the args are
 * returned untouched and the env value is `null`, keeping argv and env
 * byte-identical to the pre-bridge adapter. A `--tools` flag without a value
 * (or absent entirely) is left alone and sets no env. Pure: never mutates the
 * caller's array.
 */
export function applyMcpBridgeToolPolicy(args: readonly string[], bridgeActive: boolean): PiToolAllowlistPolicy {
  const copy = [...args];
  if (!bridgeActive) return { args: copy, builtinTools: null };
  const index = copy.indexOf("--tools");
  if (index === -1 || index + 1 >= copy.length) return { args: copy, builtinTools: null };
  const value = copy[index + 1];
  copy.splice(index, 2);
  return { args: copy, builtinTools: value };
}

/**
 * Replace every server token, and any `Bearer <token>` occurrence, with
 * `[redacted]`. Applied to child stdout/stderr forwarded to the run log so a
 * bridge token can never reach the transcript. With no servers this is the
 * identity function.
 */
export function redactBridgeSecrets(text: string, servers: AdapterRuntimeMcpServer[]): string {
  let redacted = text;
  for (const server of servers) {
    if (!server.token) continue;
    const bearerPattern = new RegExp(`Bearer\\s+${escapeRegExp(server.token)}`, "g");
    redacted = redacted.replace(bearerPattern, "[redacted]");
    redacted = redacted.split(server.token).join("[redacted]");
  }
  return redacted;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
