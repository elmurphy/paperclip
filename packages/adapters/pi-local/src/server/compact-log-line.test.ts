import { describe, expect, it } from "vitest";
import { compactPiLogLine } from "./compact-log-line.js";
import { createPiStdoutParser } from "../ui/parse-stdout.js";
import { parsePiJsonl } from "./parse.js";
import type { TranscriptEntry } from "@paperclipai/adapter-utils";

const KB = 1024;

function deltaRow(eventType: string, delta: string, padSize: number): string {
  const pad = "x".repeat(padSize);
  return JSON.stringify({
    type: "message_update",
    message: { role: "assistant", content: [{ type: "thinking", thinking: pad }] },
    assistantMessageEvent: {
      type: eventType,
      contentIndex: 0,
      delta,
      partial: { role: "assistant", content: pad },
    },
  });
}

const passthroughLines: string[] = [
  JSON.stringify({
    type: "message_end",
    message: { role: "assistant", stopReason: "endTurn", content: [{ type: "text", text: "Full message kept." }] },
  }),
  JSON.stringify({
    type: "turn_end",
    message: { role: "assistant", stopReason: "endTurn", content: [{ type: "text", text: "Turn message kept." }] },
  }),
  JSON.stringify({ type: "agent_end", messages: [{ role: "assistant", stopReason: "endTurn" }] }),
  JSON.stringify({ type: "tool_execution_start", toolCallId: "call-1", toolName: "read", args: { path: "/tmp/x" } }),
];

describe("MUR-1670 compactPiLogLine", () => {
  it("drops message + assistantMessageEvent.partial from delta rows, keeps type/contentIndex/delta", () => {
    for (const eventType of ["thinking_delta", "toolcall_delta", "text_delta"]) {
      const input = deltaRow(eventType, "Think ", 10 * KB);
      expect(input.length).toBeGreaterThan(20 * KB);
      const output = compactPiLogLine(input);
      const parsed = JSON.parse(output) as Record<string, unknown>;
      expect(parsed.type).toBe("message_update");
      const event = parsed.assistantMessageEvent as Record<string, unknown>;
      expect(event.type).toBe(eventType);
      expect(event.contentIndex).toBe(0);
      expect(event.delta).toBe("Think ");
      expect(Object.prototype.hasOwnProperty.call(parsed, "message")).toBe(false);
      expect(Object.prototype.hasOwnProperty.call(event, "partial")).toBe(false);
      expect(output.length).toBeLessThan(400);
    }
  });

  it("a 70,000-char message_update row compacts to under 400 chars", () => {
    const input = deltaRow("thinking_delta", "t", 35 * KB);
    expect(input.length).toBeGreaterThan(70_000);
    const output = compactPiLogLine(input);
    expect(JSON.parse(output).assistantMessageEvent.delta).toBe("t");
    expect(output.length).toBeLessThan(400);
  });

  it("leaves message_end, turn_end, agent_end and tool_execution_start rows unchanged", () => {
    for (const line of passthroughLines) {
      expect(compactPiLogLine(line)).toBe(line);
    }
  });

  it("leaves non-JSON and truncated message_update lines unchanged", () => {
    expect(compactPiLogLine("not a json line")).toBe("not a json line");
    const truncated = '{"type":"message_update","message":{"role":"ass';
    expect(compactPiLogLine(truncated)).toBe(truncated);
  });

  it("round trip: createPiStdoutParser yields equal thinking entries for raw and compacted streams", () => {
    const rows = [
      deltaRow("thinking_delta", "Think one ", 10 * KB),
      deltaRow("thinking_delta", "Think two ", 10 * KB),
      deltaRow("thinking_delta", "Think three", 10 * KB),
      passthroughLines[0],
    ];
    const feed = (compact: boolean): Array<{ kind: string; text: string }> => {
      const parser = createPiStdoutParser();
      const entries: TranscriptEntry[] = [];
      for (const row of rows) {
        entries.push(...parser.parseLine(compact ? compactPiLogLine(row) : row, "2026-11-04T00:00:00.000Z"));
      }
      return entries.filter((e) => e.kind === "thinking").map((e) => ({ kind: e.kind, text: e.text }));
    };
    expect(feed(true)).toEqual(feed(false));
    expect(feed(true).length).toBeGreaterThan(0);
  });

  it("round trip: parsePiJsonl yields same messages and usage for raw and compacted streams", () => {
    const rows = [
      deltaRow("text_delta", "Hello ", 10 * KB),
      deltaRow("text_delta", "world", 10 * KB),
      passthroughLines[1],
    ];
    const raw = parsePiJsonl(rows.join("\n") + "\n");
    const compacted = parsePiJsonl(rows.map(compactPiLogLine).join("\n") + "\n");
    expect(compacted.messages).toEqual(raw.messages);
    expect(compacted.usage).toEqual(raw.usage);
  });
});
