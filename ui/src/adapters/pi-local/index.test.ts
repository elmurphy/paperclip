import { describe, expect, it } from "vitest";
import { buildTranscript, type RunLogChunk } from "../transcript";
import { transcriptToTaskChatItems } from "../../components/task-chat/transcript-adapter";
import { piLocalUIAdapter } from "./index";

const ts = "2026-11-03T12:00:00.000Z";

function piEventChunks(events: unknown[]): RunLogChunk[] {
  return events.map((event) => ({ ts, stream: "stdout" as const, chunk: `${JSON.stringify(event)}\n` }));
}

describe("pi-local transcript replay through the stateful factory", () => {
  it("replays a full run: streamed tool turn then a final answer marked final", () => {
    const entries = buildTranscript(
      piEventChunks([
        { type: "agent_start" },
        { type: "turn_start" },
        { type: "message_start", message: { role: "assistant", content: [] } },
        { type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "Thinking hard " } },
        { type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "about the file." } },
        { type: "message_update", assistantMessageEvent: { type: "thinking_end", content: "Thinking hard about the file." } },
        { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "Reading the file." } },
        {
          type: "message_end",
          message: {
            role: "assistant",
            stopReason: "toolUse",
            content: [
              { type: "thinking", thinking: "Thinking hard about the file." },
              { type: "text", text: "Reading the file." },
            ],
          },
        },
        { type: "tool_execution_start", toolCallId: "c1", toolName: "read", args: { path: "/tmp/a" } },
        {
          type: "turn_end",
          message: { role: "assistant", stopReason: "toolUse" },
          toolResults: [{ toolCallId: "c1", content: [{ type: "text", text: "file contents" }], isError: false }],
        },
        { type: "tool_execution_end", toolCallId: "c1", toolName: "read", result: "file contents", isError: false },
        { type: "message_start", message: { role: "assistant", content: [] } },
        {
          type: "message_end",
          message: {
            role: "assistant",
            stopReason: "stop",
            content: [{ type: "text", text: "The file has 3 lines." }],
          },
        },
        {
          type: "turn_end",
          message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "The file has 3 lines." }] },
          toolResults: [],
        },
      ]),
      piLocalUIAdapter,
    );

    // Thinking streamed as one coalesced delta block; never repeated in full.
    const thinking = entries.filter((e) => e.kind === "thinking");
    expect(thinking).toEqual([{ kind: "thinking", ts, text: "Thinking hard about the file.", delta: true }]);

    // Tool turn text: no channel. Final turn text: channel final, once.
    const assistant = entries.filter((e) => e.kind === "assistant");
    expect(assistant).toEqual([
      { kind: "assistant", ts, text: "Reading the file." },
      { kind: "assistant", ts, text: "The file has 3 lines.", channel: "final" },
    ]);

    // Task-chat projection: the final message is NOT interstitial.
    const items = transcriptToTaskChatItems(entries, { runId: "run-pi", agentName: "Pi", running: false });
    const messages = items.filter((i) => i.kind === "message");
    expect(messages.map((m) => ({ text: m.kind === "message" ? m.text : "", channel: m.kind === "message" ? m.channel : undefined, interstitial: m.kind === "message" ? m.interstitial : undefined }))).toEqual([
      { text: "Reading the file.", channel: undefined, interstitial: true },
      { text: "The file has 3 lines.", channel: "final", interstitial: false },
    ]);
  });
});
