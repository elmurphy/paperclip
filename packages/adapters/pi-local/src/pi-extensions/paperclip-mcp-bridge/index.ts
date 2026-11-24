/**
 * paperclip-mcp-bridge — thin loader around `pi-mcp-extension` (slice A of MUR-3791).
 *
 * Makes pi_local agents see Paperclip gateway MCP servers as Pi tools by REUSING the
 * npm package `pi-mcp-extension` (pinned 1.16.2): this file writes NO MCP client, tool-name
 * mapper or schema converter of its own. Names/schemas/results are whatever the package
 * produces (`<toolPrefix>_<server>_<tool>`, default prefix "mcp").
 *
 * Run-scoped config contract with slice B (fixed):
 *   env PAPERCLIP_MCP_BRIDGE_CONFIG = absolute path of a JSON file
 *   {"version":1,"servers":[{"name":string,"url":string,"token":string,"connectionId":string}]}
 * Missing env / unreadable file / bad JSON / version !== 1 / empty servers / invalid or
 * duplicate server entry → register NOTHING, write exactly ONE stderr line
 * `[paperclip-mcp-bridge] <reason>`, and never throw out of the factory.
 *
 * Built-in tool restoration (contract with slice D2, fixed): when the bridge is active,
 * slice D2 drops pi's `--tools` allowlist (with `--tools`, pi drops every extension tool
 * whose name is not on the list and an extension cannot bring it back) and sets
 *   env PAPERCLIP_PI_BUILTIN_TOOLS = comma-separated built-in tool names the agent had
 *     before (example `read,bash,edit,write,grep,find,ls`)
 * — but without an allowlist pi activates only its default built-ins (read, bash, edit,
 * write) plus new extension tools, leaving grep/find/ls inactive. This extension
 * therefore registers a `session_start` handler that re-activates the listed names on
 * top of the current active set: only names that exist as pi tools, never anything
 * outside the env list; unset/empty env does nothing; an error reports exactly ONE
 * stderr line and never throws out of the handler.
 *
 * Governance guards:
 * - G1 (only gateway servers connect): the package is initialized with `globalConfigPath`
 *   pointed at a pid-unique path that never exists, so `~/.pi/agent/mcp.json` (shared by
 *   every pi_local agent) is never read (its loader maps ENOENT to an empty config). For the
 *   project file `<cwd>/.pi/mcp.json`, the package gates on `ctx.isProjectTrusted()`; pi 0.74
 *   does not provide that method and the package then defaults to TRUSTED, so this loader
 *   supplies `isProjectTrusted: () => false` through the package's own supported seam
 *   (`LoadConfigOptions.includeProjectConfig`) whenever the host pi does not provide a real
 *   answer. If a future pi provides the method, its real decision is used unchanged.
 * - G2 (token only in the Authorization header): tokens appear in no log/stderr line; any
 *   failure text this loader emits is redacted (raw token + `Bearer|Basic <value>` patterns).
 * - G3 (failed server never blocks the others): the package starts eager servers
 *   independently; this loader maps its headless `ui.notify` failure notifications
 *   (`pi-mcp: Failed to start <name> — …` / `pi-mcp: Lost connection to <name> — …`) to the
 *   contract line `[paperclip-mcp-bridge] server "<name>" unavailable: <redacted reason>`.
 * - G4 (package extras): the package still registers its management tools (`mcp_status`,
 *   `mcp_connect`, `mcp_list_resources`, `mcp_read_resource`) and slash commands (`mcp`,
 *   `mcp:stop`, `mcp:start`, `mcp:auth`, `mcp:resources`); `mcp_connect` can only reconnect
 *   already-configured servers, it cannot add new URLs. Reported to the Tech Lead unchanged.
 *
 * Teardown: the package closes every transport on `session_shutdown`
 * (`SessionLifecycle.handleSessionShutdown` → `ConnectionCoordinator.teardown` →
 * `ServerManager.shutdownAll`), so `pi -p` exits; this loader adds none.
 */

import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** One gateway server as delivered by slice B. Same fields as AdapterRuntimeMcpServer. */
export interface PaperclipMcpBridgeServer {
  name: string;
  url: string;
  token: string;
  connectionId: string;
}

interface PaperclipMcpBridgeConfig {
  version: number;
  servers: PaperclipMcpBridgeServer[];
}

/**
 * Structural subset of pi's ExtensionAPI used here. pi 0.74 has no `getMcpServers`;
 * the proxy adds it (that is the hook `pi-mcp-extension` reads in session-lifecycle).
 */
interface BridgeExtensionAPI {
  on(event: string, handler: (event: unknown, ctx: unknown) => unknown): unknown;
  [key: string]: unknown;
}

/** Structural subset of pi's ExtensionContext (pi 0.74: no isProjectTrusted). */
interface BridgeContext {
  hasUI: boolean;
  cwd: string;
  ui: { notify(message: string, level?: string): void } & Record<string, unknown>;
  [key: string]: unknown;
}

type McpExtensionFactory = (
  pi: object,
  paths?: { globalConfigPath?: string },
) => Promise<void>;

const STDERR_PREFIX = "[paperclip-mcp-bridge]";

/** Package failure notifications this loader maps to contract stderr lines (headless only). */
const FAILURE_NOTIFY_RE = /^pi-mcp: (?:Failed to start|Lost connection to) (.+?) — /s;

/** Matches `Bearer|Basic <token-ish>` like the package's own redactor. */
const BEARER_PATTERN = /\b(bearer|basic)\s+[A-Za-z0-9\-._~+/=]{8,}/gi;

/** Env var (contract with slice D2): comma-separated built-in tool names to re-activate. */
const BUILTIN_TOOLS_ENV = "PAPERCLIP_PI_BUILTIN_TOOLS";

/** Minimal pi tool-registry surface the restore handler needs (pi 0.74 ExtensionAPI). */
interface BuiltinToolHost {
  getAllTools(): Array<{ name: string }>;
  getActiveTools(): string[];
  setActiveTools(toolNames: string[]): void;
}

class BridgeConfigError extends Error {}

/** Replace the raw tokens and any `Bearer|Basic <value>` with `***`. */
export function redactBridgeSecrets(text: string, tokens: string[]): string {
  let out = text;
  for (const token of tokens) {
    if (token) out = out.split(token).join("***");
  }
  return out.replace(BEARER_PATTERN, "$1 ***");
}

function report(reason: string): void {
  // Single console.error → one stderr line. Reasons quote field names, never values.
  console.error(`${STDERR_PREFIX} ${reason}`);
}

/**
 * Read and validate the run-scoped config. Throws BridgeConfigError with the
 * contract reason; the factory catches it and emits the single stderr line.
 */
export function loadBridgeConfig(env: NodeJS.ProcessEnv = process.env): PaperclipMcpBridgeServer[] {
  const path = env.PAPERCLIP_MCP_BRIDGE_CONFIG;
  if (!path) throw new BridgeConfigError("PAPERCLIP_MCP_BRIDGE_CONFIG is not set");

  let raw: string;
  try {
    raw = readFileSync(path, "utf-8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code ?? "error";
    throw new BridgeConfigError(`config file unreadable (${code})`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new BridgeConfigError("config file is not valid JSON");
  }

  const config = parsed as Partial<PaperclipMcpBridgeConfig> | null;
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    Array.isArray(parsed) ||
    config?.version !== 1
  ) {
    throw new BridgeConfigError("unsupported config version (expected 1)");
  }
  if (!Array.isArray(config.servers) || config.servers.length === 0) {
    throw new BridgeConfigError("config has no servers");
  }

  const seen = new Set<string>();
  config.servers.forEach((entry, index) => {
    const where = `invalid server entry at index ${index}`;
    if (typeof entry !== "object" || entry === null) {
      throw new BridgeConfigError(`${where}: not an object`);
    }
    for (const field of ["name", "url", "token", "connectionId"] as const) {
      if (typeof entry[field] !== "string" || entry[field].length === 0) {
        throw new BridgeConfigError(`${where}: "${field}" must be a non-empty string`);
      }
    }
    if (seen.has(entry.name)) {
      throw new BridgeConfigError(`${where}: duplicate server name "${entry.name}"`);
    }
    seen.add(entry.name);
  });
  return config.servers;
}

/** Registered-server entries in the exact shape `parseRegisteredServerConfig` consumes. */
export function toRegisteredServerEntries(
  servers: PaperclipMcpBridgeServer[],
): Array<Record<string, unknown>> {
  return servers.map((server) => ({
    name: server.name,
    extensionPath: fileURLToPath(import.meta.url),
    config: {
      transport: "streamable-http",
      url: server.url,
      headers: { Authorization: `Bearer ${server.token}` },
      lifecycle: "eager",
    },
  }));
}

function emitBridgeFailureLine(
  message: string,
  servers: PaperclipMcpBridgeServer[],
): void {
  const match = FAILURE_NOTIFY_RE.exec(message);
  if (!match) return;
  const name = match[1].trim();
  const reason = redactBridgeSecrets(message.slice(match[0].length), servers.map((s) => s.token));
  console.error(`${STDERR_PREFIX} server "${name}" unavailable: ${reason}`);
}

/**
 * Body of the slice-D1 `session_start` handler: re-activate the built-in pi tools named
 * in PAPERCLIP_PI_BUILTIN_TOOLS on top of the current active set. Unset/empty env (or no
 * usable name in it) is a no-op; only names that exist as pi tools are activated and
 * nothing outside the env list ever is; unknown names are silently dropped. Throws only
 * so the registering catch can emit the contract stderr line.
 */
export function restoreBuiltinTools(
  pi: BuiltinToolHost,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const wanted = (env[BUILTIN_TOOLS_ENV] ?? "")
    .split(",")
    .map((name) => name.trim())
    .filter((name) => name.length > 0);
  if (wanted.length === 0) return;
  const all = new Set(pi.getAllTools().map((tool) => tool.name));
  pi.setActiveTools([
    ...new Set([...pi.getActiveTools(), ...wanted.filter((name) => all.has(name))]),
  ]);
}

/**
 * Wrap an ExtensionContext for the package's handlers:
 * - answers the package's project-config trust gate with "untrusted" when the host pi does
 *   not provide `isProjectTrusted` itself (pi 0.74) — the package then skips
 *   `<cwd>/.pi/mcp.json` via its supported `includeProjectConfig: false` path;
 * - in headless runs, maps the package's failure notifications to the contract stderr line.
 */
export function wrapBridgeContext(
  ctx: BridgeContext,
  servers: PaperclipMcpBridgeServer[],
): BridgeContext {
  const headless = ctx.hasUI === false;
  return new Proxy(ctx, {
    get(target, prop) {
      if (prop === "isProjectTrusted" && typeof target.isProjectTrusted !== "function") {
        return () => false;
      }
      if (prop === "ui" && target.ui && typeof target.ui === "object") {
        return new Proxy(target.ui, {
          get(uiTarget, uiProp) {
            const value = Reflect.get(uiTarget, uiProp);
            if (uiProp !== "notify" || typeof value !== "function") {
              return typeof value === "function" ? value.bind(uiTarget) : value;
            }
            return (message: string, level?: string) => {
              if (headless) emitBridgeFailureLine(String(message), servers);
              return value.call(uiTarget, message, level);
            };
          },
        });
      }
      const value = Reflect.get(target, prop);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/**
 * The Proxy handed to `pi-mcp-extension`: adds `getMcpServers()` (the hook the package
 * reads, since pi 0.74 has no such API) and wraps event handlers so they receive a
 * governed ctx (see wrapBridgeContext).
 */
export function createBridgePi(
  pi: BridgeExtensionAPI,
  servers: PaperclipMcpBridgeServer[],
  entries: Array<Record<string, unknown>>,
): BridgeExtensionAPI {
  return new Proxy(pi, {
    get(target, prop) {
      if (prop === "getMcpServers") return () => entries;
      if (prop === "on" && typeof target.on === "function") {
        return (event: string, handler: (evt: unknown, ctx: BridgeContext) => unknown) =>
          target.on(event, (evt: unknown, ctx: unknown) =>
            handler(evt, wrapBridgeContext(ctx as BridgeContext, servers)),
          );
      }
      const value = Reflect.get(target, prop);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/**
 * Default export: the Pi extension factory slice B loads with `-e <this file>`.
 * Registers nothing and never throws when the run-scoped config is missing or invalid.
 */
export default async function paperclipMcpBridge(pi: BridgeExtensionAPI): Promise<void> {
  let servers: PaperclipMcpBridgeServer[];
  try {
    servers = loadBridgeConfig();
  } catch (err) {
    report(err instanceof Error ? err.message : String(err));
    return;
  }

  try {
    const entries = toRegisteredServerEntries(servers);
    const wrappedPi = createBridgePi(pi, servers, entries);

    // pi-mcp-extension ships TypeScript sources only (no main/exports/types entry point
    // metadata); pi's jiti resolves this subpath and transpiles it at runtime. The
    // non-literal specifier keeps tsc from following the package's sources into our program
    // (they typecheck against the package's own peers, not ours).
    const extensionSpecifier = "pi-mcp-extension/src/index.ts";
    const mod = (await import(extensionSpecifier)) as {
      default: McpExtensionFactory;
    };

    // globalConfigPath: pid-unique path that never exists → the package's loader maps the
    // ENOENT to an empty config, so the shared ~/.pi/agent/mcp.json is never read (G1).
    await mod.default(wrappedPi, {
      globalConfigPath: join(tmpdir(), `.paperclip-mcp-bridge-no-global-${process.pid}.json`),
    });

    // Slice D1: with the `--tools` allowlist dropped (slice D2), pi activates only its
    // default built-ins; re-add the PAPERCLIP_PI_BUILTIN_TOOLS names at session start.
    // The structural index signature hides pi's real tool-registry methods from tsc; pi
    // 0.74 provides them at runtime (ExtensionAPI.getActiveTools/getAllTools/
    // setActiveTools). Failure: ONE stderr line, never thrown out of the handler.
    wrappedPi.on("session_start", () => {
      try {
        restoreBuiltinTools(wrappedPi as unknown as BuiltinToolHost);
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        report(
          `could not restore built-in tools: ${redactBridgeSecrets(
            detail,
            servers.map((s) => s.token),
          )}`,
        );
      }
    });
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    report(`loader failed: ${redactBridgeSecrets(detail, servers.map((s) => s.token))}`);
  }
}
