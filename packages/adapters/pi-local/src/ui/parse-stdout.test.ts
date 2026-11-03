import { describe, expect, it } from "vitest";
import { createPiStdoutParser, parsePiStdoutLine } from "./parse-stdout.js";
import type { TranscriptEntry } from "@paperclipai/adapter-utils";

const ts = "2026-11-03T12:00:00.000Z";

function feed(parser: { parseLine: (line: string, ts: string) => TranscriptEntry[] }, events: unknown[]): TranscriptEntry[] {
  const entries: TranscriptEntry[] = [];
  for (const event of events) {
    entries.push(...parser.parseLine(JSON.stringify(event), ts));
  }
  return entries;
}

/** All content-bearing strings the parser emitted (text + tool content). */
function emittedStrings(entries: TranscriptEntry[]): string[] {
  return entries.flatMap((e) => {
    if (e.kind === "thinking" || e.kind === "assistant" || e.kind === "stderr" || e.kind === "system" || e.kind === "stdout") {
      return [e.text];
    }
    if (e.kind === "tool_result") return [e.content];
    return [];
  });
}

function countOccurrences(entries: TranscriptEntry[], needle: string): number {
  return emittedStrings(entries).filter((s) => s.includes(needle)).length;
}

function byKind<T extends TranscriptEntry["kind"]>(entries: TranscriptEntry[], kind: T): Extract<TranscriptEntry, { kind: T }>[] {
  return entries.filter((e): e is Extract<TranscriptEntry, { kind: T }> => e.kind === kind);
}

describe("createPiStdoutParser", () => {
  it("(a) tool turn with streamed thinking + text: deltas stream, text emits once, no channel", () => {
    const parser = createPiStdoutParser();
    const entries = feed(parser, [
      { type: "message_start", message: { role: "assistant", content: [] } },
      { type: "message_update", assistantMessageEvent: { type: "thinking_start" } },
      { type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "Think " } },
      { type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "more" } },
      { type: "message_update", assistantMessageEvent: { type: "thinking_end", content: "Think more" } },
      { type: "message_update", assistantMessageEvent: { type: "text_start" } },
      { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "I will " } },
      { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "call a tool." } },
      { type: "message_update", assistantMessageEvent: { type: "text_end", content: "I will call a tool." } },
      {
        type: "message_end",
        message: {
          role: "assistant",
          stopReason: "toolUse",
          content: [
            { type: "thinking", thinking: "Think more" },
            { type: "text", text: "I will call a tool." },
            { type: "toolCall", toolCallId: "call-1", toolName: "read", arguments: { path: "/tmp/x" } },
          ],
        },
      },
      { type: "tool_execution_start", toolCallId: "call-1", toolName: "read", args: { path: "/tmp/x" } },
      {
        type: "turn_end",
        message: {
          role: "assistant",
          stopReason: "toolUse",
          content: [
            { type: "thinking", thinking: "Think more" },
            { type: "text", text: "I will call a tool." },
          ],
        },
        toolResults: [{ toolCallId: "call-1", content: [{ type: "text", text: "file body" }], isError: false }],
      },
    ]);

    // Thinking streams as deltas only; the full block never repeats.
    const thinkingDeltas = byKind(entries, "thinking").filter((e) => e.delta);
    expect(thinkingDeltas.map((e) => e.text)).toEqual(["Think ", "more"]);
    expect(byKind(entries, "thinking").filter((e) => !e.delta)).toHaveLength(0);

    // Assistant text appears exactly once (from message_end), without channel.
    const assistant = byKind(entries, "assistant");
    expect(assistant).toEqual([{ kind: "assistant", ts, text: "I will call a tool." }]);

    // Tool call/result pairing intact.
    expect(byKind(entries, "tool_call")).toEqual([
      { kind: "tool_call", ts, name: "read", input: { path: "/tmp/x" }, toolUseId: "call-1" },
    ]);
    const toolResults = byKind(entries, "tool_result");
    expect(toolResults.map((r) => ({ id: r.toolUseId, name: r.toolName }))).toEqual([{ id: "call-1", name: "read" }]);

    expect(countOccurrences(entries, "I will call a tool.")).toBe(1);
    expect(countOccurrences(entries, "Think more")).toBe(0); // streamed as deltas only
  });

  it("(b) final turn (stopReason stop): text once with channel final", () => {
    const parser = createPiStdoutParser();
    const entries = feed(parser, [
      { type: "message_start", message: { role: "assistant", content: [] } },
      { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "Final " } },
      { type: "message_update", assistantMessageEvent: { type: "text_end", content: "Final answer." } },
      {
        type: "message_end",
        message: {
          role: "assistant",
          stopReason: "stop",
          content: [{ type: "text", text: "Final answer." }],
        },
      },
      {
        type: "turn_end",
        message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Final answer." }] },
        toolResults: [],
      },
    ]);

    expect(byKind(entries, "assistant")).toEqual([
      { kind: "assistant", ts, text: "Final answer.", channel: "final" },
    ]);
    expect(countOccurrences(entries, "Final answer.")).toBe(1);
  });

  it("(c) non-streaming fallback (no deltas): thinking + text emitted once each", () => {
    const parser = createPiStdoutParser();
    const entries = feed(parser, [
      { type: "message_start", message: { role: "assistant", content: [] } },
      {
        type: "message_end",
        message: {
          role: "assistant",
          stopReason: "stop",
          content: [
            { type: "thinking", thinking: "Silent reasoning" },
            { type: "text", text: "Done." },
          ],
        },
      },
      {
        type: "turn_end",
        message: {
          role: "assistant",
          stopReason: "stop",
          content: [
            { type: "thinking", thinking: "Silent reasoning" },
            { type: "text", text: "Done." },
          ],
        },
        toolResults: [],
      },
    ]);

    expect(byKind(entries, "thinking")).toEqual([
      { kind: "thinking", ts, text: "Silent reasoning" },
    ]);
    expect(byKind(entries, "assistant")).toEqual([
      { kind: "assistant", ts, text: "Done.", channel: "final" },
    ]);
    expect(countOccurrences(entries, "Silent reasoning")).toBe(1);
    expect(countOccurrences(entries, "Done.")).toBe(1);
  });

  it("(d) message_end for user and toolResult roles emits nothing", () => {
    const parser = createPiStdoutParser();
    const entries = feed(parser, [
      {
        type: "message_end",
        message: { role: "user", content: [{ type: "text", text: "user prompt text" }] },
      },
      {
        type: "message_end",
        message: { role: "toolResult", content: [{ type: "text", text: "tool output text" }] },
      },
    ]);
    expect(entries).toEqual([]);
  });

  it("(e) turn_end emits only tool results when message_end already emitted the message", () => {
    const parser = createPiStdoutParser();
    // Real pi order: assistant message_end fires BEFORE the toolResult message
    // (message_start/message_end toolResult) which itself precedes turn_end.
    const entries = feed(parser, [
      { type: "message_start", message: { role: "assistant", content: [] } },
      {
        type: "message_end",
        message: { role: "assistant", stopReason: "toolUse", content: [{ type: "text", text: "Calling." }] },
      },
      { type: "tool_execution_start", toolCallId: "t-9", toolName: "bash", args: { cmd: "ls" } },
      { type: "tool_execution_end", toolCallId: "t-9", toolName: "bash", result: "ok", isError: false },
      {
        type: "message_start",
        message: { role: "toolResult", toolCallId: "t-9", content: [{ type: "text", text: "ok" }] },
      },
      {
        type: "message_end",
        message: { role: "toolResult", content: [{ type: "text", text: "ok" }] },
      },
      {
        type: "turn_end",
        message: { role: "assistant", stopReason: "toolUse", content: [{ type: "text", text: "Calling." }] },
        toolResults: [{ toolCallId: "t-9", toolName: "bash", content: "ok", isError: false }],
      },
    ]);

    expect(byKind(entries, "assistant").map((e) => e.text)).toEqual(["Calling."]);
    const toolResults = byKind(entries, "tool_result");
    expect(toolResults).toHaveLength(1); // MUR-1557: turn_end.toolResults skips the id tool_execution_end already emitted
    expect(toolResults[0]).toMatchObject({ toolUseId: "t-9", toolName: "bash", content: "ok" });
  });

  it("MUR-1557: tool_execution_end + turn_end.toolResults with the same toolCallId yield exactly 1 tool_result", () => {
    const parser = createPiStdoutParser();
    const entries = feed(parser, [
      { type: "message_start", message: { role: "assistant", content: [] } },
      {
        type: "message_end",
        message: { role: "assistant", stopReason: "toolUse", content: [{ type: "text", text: "Run it." }] },
      },
      { type: "tool_execution_start", toolCallId: "dup-1", toolName: "bash", args: { cmd: "echo hi" } },
      { type: "tool_execution_end", toolCallId: "dup-1", toolName: "bash", result: "hi", isError: false },
      {
        type: "turn_end",
        message: { role: "assistant", stopReason: "toolUse", content: [{ type: "text", text: "Run it." }] },
        toolResults: [
          { toolCallId: "dup-1", toolName: "bash", content: "hi", isError: false },
          { toolCallId: "solo-2", content: [{ type: "text", text: "only in turn_end" }], isError: false },
        ],
      },
    ]);

    // dup-1 was emitted at tool_execution_end; turn_end.toolResults must not repeat it.
    const toolResults = byKind(entries, "tool_result");
    expect(toolResults.map((r) => r.toolUseId).sort()).toEqual(["dup-1", "solo-2"]);
    expect(toolResults.filter((r) => r.toolUseId === "dup-1")).toHaveLength(1);
    // The surviving dup-1 entry is the tool_execution_end emission (name + content intact).
    expect(toolResults.find((r) => r.toolUseId === "dup-1")).toMatchObject({
      toolName: "bash",
      content: "hi",
      isError: false,
    });
    // solo-2 never had a tool_execution_end, so turn_end.toolResults still emits it once.
    expect(countOccurrences(entries, "only in turn_end")).toBe(1);
    expect(countOccurrences(entries, "hi")).toBe(1);
  });

  it("(e-fallback) turn_end without message_end emits the message content once (safety net)", () => {
    const parser = createPiStdoutParser();
    const entries = feed(parser, [
      { type: "turn_start" },
      {
        type: "turn_end",
        message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Recovered text." }] },
        toolResults: [{ toolCallId: "t-1", content: "out", isError: false }],
      },
    ]);

    expect(byKind(entries, "assistant")).toEqual([
      { kind: "assistant", ts, text: "Recovered text.", channel: "final" },
    ]);
    expect(byKind(entries, "tool_result")).toHaveLength(1);
    expect(countOccurrences(entries, "Recovered text.")).toBe(1);
  });

  it("(f) agent_end after a streamed final turn emits only the usage result entry", () => {
    const parser = createPiStdoutParser();
    const entries = feed(parser, [
      { type: "agent_start" },
      { type: "turn_start" },
      { type: "message_start", message: { role: "assistant", content: [] } },
      { type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "reason" } },
      {
        type: "message_end",
        message: {
          role: "assistant",
          stopReason: "stop",
          content: [
            { type: "thinking", thinking: "reason" },
            { type: "text", text: "All done." },
          ],
        },
      },
      { type: "turn_end", message: { role: "assistant", stopReason: "stop" }, toolResults: [] },
      {
        type: "agent_end",
        messages: [
          {
            role: "assistant",
            content: [
              { type: "thinking", thinking: "reason" },
              { type: "text", text: "All done." },
            ],
            usage: { inputTokens: 12, outputTokens: 34, cacheRead: 5, cost: { total: 0.5 } },
          },
        ],
      },
    ]);

    // agent_end must not repeat text/thinking; only the result entry appears.
    const afterAgentEnd = entries.slice(entries.findIndex((e) => e.kind === "result"));
    expect(afterAgentEnd).toEqual([
      {
        kind: "result",
        ts,
        text: "Run completed",
        inputTokens: 12,
        outputTokens: 34,
        cachedTokens: 5,
        costUsd: 0.5,
        subtype: "end",
        isError: false,
        errors: [],
      },
    ]);
    expect(countOccurrences(entries, "All done.")).toBe(1);
    expect(countOccurrences(entries, "reason")).toBe(1); // delta only
  });

  it("(f-fallback) agent_end without message_end emits the last message content once", () => {
    const parser = createPiStdoutParser();
    const entries = feed(parser, [
      {
        type: "agent_end",
        messages: [
          {
            role: "assistant",
            content: [{ type: "text", text: "Final words." }],
            usage: { inputTokens: 1, outputTokens: 2 },
          },
        ],
      },
    ]);

    expect(entries.map((e) => e.kind)).toEqual(["assistant", "result"]);
    expect(countOccurrences(entries, "Final words.")).toBe(1);
  });

  it("(g) tool_call/tool_result matching is unchanged", () => {
    const parser = createPiStdoutParser();
    const entries = feed(parser, [
      { type: "tool_execution_start", toolCallId: "tc-1", toolName: "bash", args: { cmd: "ls" } },
      { type: "tool_execution_update", toolCallId: "tc-1" },
      { type: "tool_execution_end", toolCallId: "tc-1", toolName: "bash", result: "file list", isError: false },
      // turn_end tool result without its own toolName resolves via pending call map
      { type: "tool_execution_start", toolCallId: "tc-2", toolName: "read", args: { path: "a" } },
      {
        type: "turn_end",
        message: { role: "assistant", stopReason: "toolUse" },
        toolResults: [{ toolCallId: "tc-2", content: [{ type: "text", text: "contents" }], isError: false }],
      },
    ]);

    expect(entries.filter((e) => e.kind === "tool_call")).toEqual([
      { kind: "tool_call", ts, name: "bash", input: { cmd: "ls" }, toolUseId: "tc-1" },
      { kind: "tool_call", ts, name: "read", input: { path: "a" }, toolUseId: "tc-2" },
    ]);
    const toolResults = byKind(entries, "tool_result");
    expect(toolResults.map((r) => ({ id: r.toolUseId, name: r.toolName, content: r.content, isError: r.isError }))).toEqual([
      { id: "tc-1", name: "bash", content: "file list", isError: false },
      { id: "tc-2", name: "read", content: "contents", isError: false },
    ]);
  });

  it("system lifecycle, raw stdout and unknown events keep their behavior", () => {
    const parser = createPiStdoutParser();
    expect(parser.parseLine(JSON.stringify({ type: "agent_start" }), ts)).toEqual([
      { kind: "system", ts, text: "🚀 Pi agent started" },
    ]);
    expect(parser.parseLine("not json at all", ts)).toEqual([{ kind: "stdout", ts, text: "not json at all" }]);
    expect(parser.parseLine(JSON.stringify({ type: "response" }), ts)).toEqual([]);
    expect(parser.parseLine(JSON.stringify({ type: "mystery_event", data: 1 }), ts)).toEqual([
      { kind: "stdout", ts, text: JSON.stringify({ type: "mystery_event", data: 1 }) },
    ]);
    // agent_end with no usable entries still yields the finished system line
    expect(parser.parseLine(JSON.stringify({ type: "agent_end" }), ts)).toEqual([
      { kind: "system", ts, text: "✅ Pi agent finished" },
    ]);
  });

  it("reset clears per-transcript state", () => {
    const parser = createPiStdoutParser();
    feed(parser, [
      { type: "tool_execution_start", toolCallId: "tc-1", toolName: "bash", args: {} },
      { type: "message_start", message: { role: "assistant", content: [] } },
      {
        type: "message_end",
        message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "x" }] },
      },
    ]);
    parser.reset();
    // After reset, the same turn_end no longer knows the text was emitted...
    // but also no longer holds pending tool calls. Verify tool name degrades
    // and the message fallback re-emits (fresh transcript semantics).
    const entries = feed(parser, [
      {
        type: "turn_end",
        message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "x" }] },
        toolResults: [{ toolCallId: "tc-1", content: "out", isError: false }],
      },
    ]);
    const toolResult = entries.find((e): e is Extract<TranscriptEntry, { kind: "tool_result" }> => e.kind === "tool_result");
    expect(toolResult).toMatchObject({ toolUseId: "tc-1", toolName: "tool" });
  });
});

describe("parsePiStdoutLine (stateless fallback)", () => {
  it("still emits assistant text once at message_end with the final channel", () => {
    const entries = parsePiStdoutLine(
      JSON.stringify({
        type: "message_end",
        message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Answer." }] },
      }),
      ts,
    );
    expect(entries).toEqual([{ kind: "assistant", ts, text: "Answer.", channel: "final" }]);
  });

  it("keeps tool_result emission and drops duplicate text at turn_end (no state, no fallback)", () => {
    const entries = parsePiStdoutLine(
      JSON.stringify({
        type: "turn_end",
        message: { role: "assistant", stopReason: "toolUse", content: [{ type: "text", text: "x" }] },
        toolResults: [{ toolCallId: "t", toolName: "bash", content: "ok", isError: false }],
      }),
      ts,
    );
    expect(entries).toEqual([
      { kind: "tool_result", ts, toolUseId: "t", toolName: "bash", content: "ok", isError: false },
    ]);
  });
});
