import type { TranscriptEntry } from "@paperclipai/adapter-utils";

function safeJsonParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function extractTextContent(content: string | Array<{ type: string; text?: string; thinking?: string }>): { text: string; thinking: string } {
  if (typeof content === "string") return { text: content, thinking: "" };
  if (!Array.isArray(content)) return { text: "", thinking: "" };

  let text = "";
  let thinking = "";

  for (const c of content) {
    if (c.type === "text" && c.text) {
      text += c.text;
    }
    if (c.type === "thinking" && c.thinking) {
      thinking += c.thinking;
    }
  }

  return { text, thinking };
}

/**
 * Per-transcript state for the stateful pi stdout parser.
 *
 * Pi emits the same assistant content through several events per message
 * (`message_update` deltas, `message_end`, `turn_end`, `agent_end`), so the
 * parser tracks which message content has already been emitted to keep each
 * piece of content exactly once in the transcript.
 */
interface PiStdoutParserState {
  /** Tool calls awaiting their tool_result, for toolUseId/toolName matching. */
  pendingToolCalls: Map<string, { toolName: string; args: unknown }>;
  /** thinking_delta was seen for the current message (content streams live). */
  sawThinkingDelta: boolean;
  /** The current message's thinking was emitted in full (delta or one-shot). */
  emittedThinking: boolean;
  /** The current message's assistant text was emitted (once, at message_end). */
  emittedText: boolean;
  /** Tool call ids whose tool_result was already emitted. Pi reports each
   * tool result at tool_execution_end AND again in turn_end.toolResults;
   * the first emission wins and the second is skipped. */
  emittedToolResultIds: Set<string>;
}

function createPiStdoutParserState(): PiStdoutParserState {
  return {
    pendingToolCalls: new Map(),
    sawThinkingDelta: false,
    emittedThinking: false,
    emittedText: false,
    emittedToolResultIds: new Set(),
  };
}

function resetMessageFlags(state: PiStdoutParserState): void {
  state.sawThinkingDelta = false;
  state.emittedThinking = false;
  state.emittedText = false;
}

function buildToolResultEntries(
  toolResults: Array<Record<string, unknown>>,
  ts: string,
  state: PiStdoutParserState | null,
): TranscriptEntry[] {
  const entries: TranscriptEntry[] = [];
  for (const tr of toolResults) {
    const toolCallId = asString(tr.toolCallId, `tool-${Date.now()}`);

    // MUR-1557: skip ids whose tool_result was already emitted (typically
    // by tool_execution_end). Only with per-transcript state; the stateless
    // fallback (state === null) keeps its behavior unchanged.
    if (state) {
      if (state.emittedToolResultIds.has(toolCallId)) {
        state.pendingToolCalls.delete(toolCallId);
        continue;
      }
      state.emittedToolResultIds.add(toolCallId);
    }

    const content = tr.content;
    const isError = tr.isError === true;

    // Extract text from Pi's content array format
    let contentStr: string;
    if (typeof content === "string") {
      contentStr = content;
    } else if (Array.isArray(content)) {
      const extracted = extractTextContent(content as Array<{ type: string; text?: string }>);
      contentStr = extracted.text || JSON.stringify(content);
    } else {
      contentStr = JSON.stringify(content);
    }

    // Get tool name from pending calls if available
    const pendingCall = state?.pendingToolCalls.get(toolCallId);
    const toolName = asString(tr.toolName, pendingCall?.toolName || "tool");

    entries.push({
      kind: "tool_result",
      ts,
      toolUseId: toolCallId,
      toolName,
      content: contentStr,
      isError,
    });

    // Clean up pending call
    state?.pendingToolCalls.delete(toolCallId);
  }
  return entries;
}

function parsePiLineInternal(line: string, ts: string, state: PiStdoutParserState | null): TranscriptEntry[] {
  const parsed = asRecord(safeJsonParse(line));
  if (!parsed) {
    // Non-JSON line, treat as raw stdout
    const trimmed = line.trim();
    if (!trimmed) return [];
    return [{ kind: "stdout", ts, text: trimmed }];
  }

  const type = asString(parsed.type);

  // RPC protocol messages - filter these out (internal implementation detail)
  if (type === "response" || type === "extension_ui_request" || type === "extension_ui_response" || type === "extension_error") {
    return [];
  }

  // Agent lifecycle
  if (type === "agent_start") {
    return [{ kind: "system", ts, text: "🚀 Pi agent started" }];
  }

  if (type === "agent_end") {
    const entries: TranscriptEntry[] = [];

    // Extract usage from the last message if available
    const messages = parsed.messages as Array<Record<string, unknown>> | undefined;
    const lastMessage = messages && messages.length > 0 ? messages[messages.length - 1] : undefined;
    if (lastMessage?.role === "assistant") {
      // Safety net: old/odd logs may lack the message_end for the final
      // message — emit its content once here instead of losing it.
      if (state) {
        const content = lastMessage.content as string | Array<{ type: string; text?: string; thinking?: string }>;
        const { text, thinking } = extractTextContent(content);
        if (thinking && !state.emittedThinking) {
          entries.push({ kind: "thinking", ts, text: thinking });
          state.emittedThinking = true;
        }
        if (text && !state.emittedText) {
          entries.push({ kind: "assistant", ts, text });
          state.emittedText = true;
        }
      }

      const usage = asRecord(lastMessage.usage);
      if (usage) {
        const inputTokens = (usage.inputTokens ?? usage.input ?? 0) as number;
        const outputTokens = (usage.outputTokens ?? usage.output ?? 0) as number;
        const cachedTokens = (usage.cacheRead ?? usage.cachedInputTokens ?? 0) as number;
        const costRecord = asRecord(usage.cost);
        const costUsd = (costRecord?.total ?? usage.costUsd ?? 0) as number;

        if (inputTokens > 0 || outputTokens > 0) {
          entries.push({
            kind: "result",
            ts,
            text: "Run completed",
            inputTokens,
            outputTokens,
            cachedTokens,
            costUsd,
            subtype: "end",
            isError: false,
            errors: [],
          });
        }
      }
    }

    if (entries.length === 0) {
      entries.push({ kind: "system", ts, text: "✅ Pi agent finished" });
    }

    return entries;
  }

  // Turn lifecycle
  if (type === "turn_start") {
    return []; // Skip noisy lifecycle events
  }

  if (type === "turn_end") {
    const message = asRecord(parsed.message);
    const toolResults = parsed.toolResults as Array<Record<string, unknown>> | undefined;

    const entries: TranscriptEntry[] = [];

    // Safety net: if the message content was never emitted at message_end
    // (old/odd logs without message_end, or message_end without content),
    // emit it once here so no text is lost.
    if (state && message && asString(message.role, "assistant") === "assistant") {
      const content = message.content as string | Array<{ type: string; text?: string; thinking?: string }>;
      const { text, thinking } = extractTextContent(content);
      if (thinking && !state.emittedThinking) {
        entries.push({ kind: "thinking", ts, text: thinking });
        state.emittedThinking = true;
      }
      if (text && !state.emittedText) {
        const isFinal = asString(message.stopReason) === "stop";
        entries.push(isFinal
          ? { kind: "assistant", ts, text, channel: "final" }
          : { kind: "assistant", ts, text });
        state.emittedText = true;
      }
    }

    // Process tool results - match with pending tool calls
    if (toolResults) {
      entries.push(...buildToolResultEntries(toolResults, ts, state));
    }

    return entries;
  }

  // Message streaming
  if (type === "message_start") {
    // Only an ASSISTANT message_start begins new emittable content. Pi fires
    // message_start/message_end for toolResult (and user) messages BETWEEN the
    // assistant message_end and its turn_end, so resetting on those would
    // make the turn_end safety net re-emit content that was already emitted.
    const startMessage = asRecord(parsed.message);
    const role = asString(startMessage?.role, "assistant");
    if (state && role === "assistant") {
      resetMessageFlags(state);
    }
    return [];
  }

  if (type === "message_update") {
    const assistantEvent = asRecord(parsed.assistantMessageEvent);
    if (assistantEvent) {
      const msgType = asString(assistantEvent.type);

      // Live thinking stream. The message_end handler suppresses the full
      // thinking re-emission when these deltas were seen.
      if (msgType === "thinking_delta") {
        const delta = asString(assistantEvent.delta);
        if (delta) {
          if (state) {
            state.sawThinkingDelta = true;
          }
          return [{ kind: "thinking", ts, text: delta, delta: true }];
        }
      }

      // text_delta / text_end / thinking_end are intentionally NOT emitted:
      // the joined text is emitted once at message_end (with channel "final"
      // when the run's final answer lands), which keeps each piece of content
      // exactly once in the transcript.
    }
    return [];
  }

  if (type === "message_end") {
    const message = asRecord(parsed.message);
    if (!message) {
      return [];
    }

    // message_end also fires for user / toolResult messages; their content is
    // not assistant output, so nothing is emitted for them.
    const role = asString(message.role, "assistant");
    if (role !== "assistant") {
      return [];
    }

    const content = message.content as string | Array<{ type: string; text?: string; thinking?: string }>;
    const { text, thinking } = extractTextContent(content);
    const stopReason = asString(message.stopReason);

    const entries: TranscriptEntry[] = [];

    if (thinking) {
      // Non-streaming providers never send thinking deltas; emit the full
      // thinking block once as a fallback. When deltas were seen, the content
      // already streamed live and must not be repeated.
      if (!state || !state.sawThinkingDelta) {
        entries.push({ kind: "thinking", ts, text: thinking });
      }
      if (state) {
        state.emittedThinking = true;
      }
    }

    if (text) {
      const isFinal = stopReason === "stop";
      entries.push(isFinal
        ? { kind: "assistant", ts, text, channel: "final" }
        : { kind: "assistant", ts, text });
      if (state) {
        state.emittedText = true;
      }
    }

    return entries;
  }

  // Tool execution
  if (type === "tool_execution_start") {
    const toolCallId = asString(parsed.toolCallId, `tool-${Date.now()}`);
    const toolName = asString(parsed.toolName, "tool");
    const args = parsed.args;

    // Track this tool call for later matching
    if (state) {
      state.pendingToolCalls.set(toolCallId, { toolName, args });
    }

    return [{
      kind: "tool_call",
      ts,
      name: toolName,
      input: args,
      toolUseId: toolCallId,
    }];
  }

  if (type === "tool_execution_update") {
    return [];
  }

  if (type === "tool_execution_end") {
    const toolCallId = asString(parsed.toolCallId, `tool-${Date.now()}`);
    const toolName = asString(parsed.toolName, "tool");
    const result = parsed.result;
    const isError = parsed.isError === true;

    // Extract text from Pi's content array format
    let contentStr: string;
    if (typeof result === "string") {
      contentStr = result;
    } else if (Array.isArray(result)) {
      const extracted = extractTextContent(result as Array<{ type: string; text?: string }>);
      contentStr = extracted.text || JSON.stringify(result);
    } else if (result && typeof result === "object") {
      const resultObj = result as Record<string, unknown>;
      if (Array.isArray(resultObj.content)) {
        const extracted = extractTextContent(resultObj.content as Array<{ type: string; text?: string }>);
        contentStr = extracted.text || JSON.stringify(result);
      } else {
        contentStr = JSON.stringify(result);
      }
    } else {
      contentStr = String(result);
    }

    // Clean up pending call; MUR-1557: skip when this id's tool_result was
    // already emitted (turn_end.toolResults can precede this event in odd
    // logs — the first emission wins either way).
    if (state) {
      state.pendingToolCalls.delete(toolCallId);
      if (state.emittedToolResultIds.has(toolCallId)) {
        return [];
      }
      state.emittedToolResultIds.add(toolCallId);
    }

    return [{
      kind: "tool_result",
      ts,
      toolUseId: toolCallId,
      toolName,
      content: contentStr,
      isError,
    }];
  }

  // Fallback for unknown event types
  return [{ kind: "stdout", ts, text: line }];
}

export function createPiStdoutParser() {
  let state = createPiStdoutParserState();
  return {
    parseLine(line: string, ts: string): TranscriptEntry[] {
      return parsePiLineInternal(line, ts, state);
    },
    reset() {
      state = createPiStdoutParserState();
    },
  };
}

// Stateless fallback for callers that haven't migrated to the stateful factory.
// Runs each line with NO cross-line state, so tool-call/tool-result name
// matching across lines, the streaming-thinking suppression and the
// turn_end/agent_end content safety net are unavailable (they would need
// per-transcript state); prefer createPiStdoutParser for transcripts.
export function parsePiStdoutLine(line: string, ts: string): TranscriptEntry[] {
  return parsePiLineInternal(line, ts, null);
}
