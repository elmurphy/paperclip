import { readFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
// "typebox" is provided to Pi extensions at runtime by the extension loader (jiti alias,
// see the Pi docs section "Available Imports"). It is not a workspace dependency, so the
// module specifier cannot be resolved by TypeScript inside this repo.
// @ts-expect-error runtime-provided module (aliased by the Pi extension loader)
import { Type } from "typebox";
import { bridgeToolName } from "./tool-names.js";

/** Env var holding the absolute path of the bridge config JSON file (contract with the adapter). */
export const CONFIG_ENV_VAR = "PAPERCLIP_MCP_BRIDGE_CONFIG";

/** Prefix used for every stderr line written by this extension. */
export const LOG_PREFIX = "[paperclip-mcp-bridge]";

/** One gateway MCP server from the bridge config (same fields as `AdapterRuntimeMcpServer`). */
export interface BridgeServerConfig {
  name: string;
  url: string;
  token: string;
  connectionId: string;
}

/** Shape of the config file: `{"version":1,"servers":[...]}`. */
export interface BridgeConfig {
  version: number;
  servers: BridgeServerConfig[];
}

/** Tool entry as returned by the gateway's `tools/list`. */
interface GatewayTool {
  name: string;
  description?: string;
  inputSchema?: unknown;
}

/** Content item of a gateway tool result, passed through verbatim. */
type GatewayContentItem = Record<string, unknown>;

/** Minimal structural view of the Pi `ExtensionAPI` surface this extension uses. */
export interface ExtensionAPI {
  registerTool(definition: PiToolDefinition): unknown;
  getActiveTools(): string[];
  setActiveTools(names: string[]): void;
  on(event: string, handler: (event: unknown, ctx: unknown) => unknown | Promise<unknown>): unknown;
}

/** Tool definition accepted by `pi.registerTool`. */
export interface PiToolDefinition {
  name: string;
  description: string;
  parameters: unknown;
  execute(toolCallId: string, args: unknown): Promise<{ content: GatewayContentItem[] }>;
}

/** Result of {@link loadBridgeConfig}. */
export type BridgeConfigResult =
  | { ok: true; config: BridgeConfig }
  | { ok: false; reason: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Replace every `Bearer <value>` sequence and every raw occurrence of each given
 * secret with `[redacted]`. Used on every error text before it reaches stderr,
 * a tool result or a tool description, so the gateway token never leaks.
 */
export function redactSecrets(text: string, secrets: readonly string[]): string {
  let out = text.replace(/Bearer\s+\S+/gi, "[redacted]");
  for (const secret of secrets) {
    if (typeof secret === "string" && secret !== "") out = out.split(secret).join("[redacted]");
  }
  return out;
}

function warn(message: string): void {
  process.stderr.write(`${LOG_PREFIX} ${message}\n`);
}

/**
 * Read and validate the bridge config file at `configPath`.
 *
 * Missing path, unreadable file, invalid JSON, `version !== 1`, missing/empty
 * `servers` or an invalid server entry all return `{ ok: false, reason }`; the
 * reason text never contains file content, so it cannot carry a token.
 */
export function loadBridgeConfig(configPath: string | undefined): BridgeConfigResult {
  if (typeof configPath !== "string" || configPath.trim() === "") {
    return { ok: false, reason: `${CONFIG_ENV_VAR} is not set` };
  }
  let raw: string;
  try {
    raw = readFileSync(configPath, "utf8");
  } catch {
    return { ok: false, reason: `config file not readable: ${configPath}` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, reason: "config file is not valid JSON" };
  }
  if (!isRecord(parsed)) {
    return { ok: false, reason: "config file must contain a JSON object" };
  }
  if (parsed.version !== 1) {
    return { ok: false, reason: `unsupported config version: ${String(parsed.version)} (expected 1)` };
  }
  if (!Array.isArray(parsed.servers) || parsed.servers.length === 0) {
    return { ok: false, reason: "config servers must be a non-empty array" };
  }
  const servers: BridgeServerConfig[] = [];
  for (const [index, entry] of parsed.servers.entries()) {
    if (
      !isRecord(entry) ||
      typeof entry.name !== "string" ||
      typeof entry.url !== "string" ||
      typeof entry.token !== "string" ||
      typeof entry.connectionId !== "string"
    ) {
      return { ok: false, reason: `server entry ${index} must have string name, url, token, connectionId` };
    }
    servers.push({ name: entry.name, url: entry.url, token: entry.token, connectionId: entry.connectionId });
  }
  return { ok: true, config: { version: 1, servers } };
}

/** Close a transport/client best-effort; never let cleanup shadow the original error. */
async function closeQuietly(target: { close?: () => unknown }): Promise<void> {
  try {
    await Promise.resolve(target.close?.()).catch(() => {});
  } catch {
    // ignore
  }
}

/** Extract a human-readable text from a gateway tool result (for error messages). */
function resultText(result: unknown): string {
  if (isRecord(result) && Array.isArray(result.content)) {
    const text = result.content
      .filter(isRecord)
      .map((item) => (typeof item.text === "string" ? item.text : ""))
      .join("\n")
      .trim();
    if (text !== "") return text;
  }
  return JSON.stringify(result) ?? "";
}

/** Extract the content array of a gateway tool result, or wrap it as text content. */
function resultContent(result: unknown): GatewayContentItem[] {
  if (isRecord(result) && Array.isArray(result.content)) {
    return result.content.filter(isRecord) as GatewayContentItem[];
  }
  return [{ type: "text", text: resultText(result) }];
}

/**
 * Connect to one gateway MCP server, register each listed tool with Pi.
 * On connect/list failure the server is skipped with one redacted stderr line
 * (never any other URL, no retry with other credentials). On success the live
 * transport/client pair is pushed onto `connections` so the extension can close
 * the streams on session shutdown (otherwise `pi -p` never exits).
 */
async function connectServerTools(
  pi: ExtensionAPI,
  server: BridgeServerConfig,
  taken: Set<string>,
  connections: Array<{ close?: () => unknown }>,
): Promise<string[]> {
  const secrets = [server.token];
  let cleanup: Array<{ close?: () => unknown }> = [];
  try {
    const transport = new StreamableHTTPClientTransport(new URL(server.url), {
      requestInit: { headers: { Authorization: `Bearer ${server.token}` } },
    });
    cleanup.push(transport);
    const client = new Client({ name: "paperclip-mcp-bridge", version: "1.0.0" });
    cleanup.push(client);
    await client.connect(transport);
    const listed = await client.listTools();
    const tools: GatewayTool[] = Array.isArray(listed?.tools)
      ? (listed.tools.filter(isRecord) as GatewayTool[])
      : [];
    const names: string[] = [];
    for (const gatewayTool of tools) {
      if (typeof gatewayTool.name !== "string" || gatewayTool.name === "") continue;
      names.push(registerGatewayTool(pi, server, gatewayTool, client, taken));
    }
    // Success: keep transport + client alive; the registered tool execute closures call them.
    cleanup = [];
    connections.push(transport, client);
    return names;
  } catch (error) {
    for (const target of cleanup) await closeQuietly(target);
    warn(`server ${JSON.stringify(server.name)} unavailable: ${redactSecrets(errorMessage(error), secrets)}`);
    return [];
  }
}

/** Register one gateway tool as a Pi tool with a collision-free bridged name. */
function registerGatewayTool(
  pi: ExtensionAPI,
  server: BridgeServerConfig,
  gatewayTool: GatewayTool,
  client: Client,
  taken: Set<string>,
): string {
  const name = bridgeToolName(server.name, gatewayTool.name, taken);
  const description =
    typeof gatewayTool.description === "string" && gatewayTool.description.trim() !== ""
      ? gatewayTool.description
      : `Tool "${gatewayTool.name}" from Paperclip MCP server "${server.name}".`;
  const inputSchema: unknown = isRecord(gatewayTool.inputSchema)
    ? gatewayTool.inputSchema
    : { type: "object", properties: {}, additionalProperties: true };
  const secrets = [server.token];
  pi.registerTool({
    name,
    description,
    // The gateway speaks plain JSON Schema; wrap it into a TypeBox schema (Type.Unsafe).
    parameters: Type.Unsafe(inputSchema),
    async execute(_toolCallId: string, args: unknown) {
      try {
        const result: unknown = await client.callTool({
          name: gatewayTool.name,
          arguments: isRecord(args) ? args : {},
        });
        if (isRecord(result) && result.isError === true) {
          throw new Error(redactSecrets(resultText(result), secrets));
        }
        return { content: resultContent(result) };
      } catch (error) {
        // Pi turns a thrown error into an error tool result reported to the LLM.
        throw new Error(redactSecrets(errorMessage(error), secrets));
      }
    },
  });
  taken.add(name);
  return name;
}

/**
 * Connect to every configured server in order and register all bridged tools.
 * Returns the registered tool names. A failed server is skipped; it never blocks
 * the others. Activation (setActiveTools) is deliberately NOT done here: during
 * extension load the Pi runtime is not bound yet, so activation happens in the
 * `session_start` handler ({@link activateBridgedTools}).
 */
export async function activateBridge(
  pi: ExtensionAPI,
  servers: readonly BridgeServerConfig[],
  connections: Array<{ close?: () => unknown }> = [],
): Promise<string[]> {
  const taken = new Set<string>();
  const registeredNames: string[] = [];
  for (const server of servers) {
    registeredNames.push(...(await connectServerTools(pi, server, taken, connections)));
  }
  return registeredNames;
}

/**
 * Extend the active tool set with the bridged tools so they are callable even
 * under a `--tools` allowlist (which only activates matching names from the
 * registry). Must run after the Pi runtime is bound, i.e. from `session_start`.
 */
export function activateBridgedTools(pi: ExtensionAPI, names: readonly string[]): void {
  if (names.length > 0) {
    pi.setActiveTools([...pi.getActiveTools(), ...names]);
  }
}

/**
 * Pi extension factory: turns Paperclip gateway MCP servers into Pi tools.
 *
 * Reads `PAPERCLIP_MCP_BRIDGE_CONFIG` once at load. Missing env var, unreadable
 * file, bad JSON, wrong version or empty `servers` -> registers nothing, writes
 * ONE stderr line and returns. Never throws (or rejects) out of the factory;
 * never falls back to any other URL (fail-closed).
 *
 * The factory is async and awaited by the Pi loader (`await factory(api)`), so
 * tools are registered before the session starts. Bridged tools are activated
 * in `session_start` (the runtime is only bound then) so they are callable in
 * the first turn even under a `--tools` allowlist; streams are closed in
 * `session_shutdown` so non-interactive runs (`pi -p`) can exit.
 */
export default async function paperclipMcpBridge(pi: ExtensionAPI): Promise<void> {
  const loaded = loadBridgeConfig(process.env[CONFIG_ENV_VAR]);
  if (!loaded.ok) {
    warn(loaded.reason);
    return;
  }
  const secrets = loaded.config.servers.map((server) => server.token);
  try {
    const connections: Array<{ close?: () => unknown }> = [];
    pi.on("session_shutdown", async () => {
      for (const target of connections.splice(0)) await closeQuietly(target);
    });
    const names = await activateBridge(pi, loaded.config.servers, connections);
    pi.on("session_start", async () => {
      try {
        activateBridgedTools(pi, names);
      } catch (error) {
        warn(redactSecrets(errorMessage(error), secrets));
      }
    });
  } catch (error) {
    warn(redactSecrets(errorMessage(error), secrets));
  }
}
