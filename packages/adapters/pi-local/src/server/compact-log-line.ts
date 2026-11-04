/**
 * Compact pi `message_update` log rows before they reach the run log (MUR-1670).
 *
 * Every streamed token produces a `message_update` row that embeds two full
 * message snapshots (top-level `message` and `assistantMessageEvent.partial`).
 * Rows grow to 20-60 KB and flood the UI's 2 MB live transcript buffer (and the
 * server's 65,535-char chunk cap), so thinking text disappears while it is
 * watched. The parsers only read `assistantMessageEvent.type`, `.contentIndex`
 * and `.delta`, so the snapshots are dropped here. Every other event type
 * (message_end, turn_end, agent_end, tool_execution_*) keeps its full content.
 */
export function compactPiLogLine(line: string): string {
  // Cheap pre-check: only message_update rows are compacted.
  if (!line.startsWith('{"type":"message_update"')) return line;

  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    // Truncated/invalid line: log it unchanged.
    return line;
  }

  if (
    typeof parsed !== "object" ||
    parsed === null ||
    Array.isArray(parsed) ||
    (parsed as Record<string, unknown>).type !== "message_update"
  ) {
    return line;
  }

  const record = parsed as Record<string, unknown>;
  delete record.message;
  const event = record.assistantMessageEvent;
  if (typeof event === "object" && event !== null && !Array.isArray(event)) {
    delete (event as Record<string, unknown>).partial;
  }
  return JSON.stringify(record);
}
