// @vitest-environment jsdom

import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { TaskChatThinking } from "./TaskChatThinking";
import { ThemeProvider } from "@/context/ThemeContext";
import { MemoryRouter } from "@/lib/router";
import type { TaskChatThinkingItem } from "./task-chat-model";

describe("TaskChatThinking initial open state (MUR-1546)", () => {
  let container: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    flushSync(() => root?.unmount());
    root = null;
    container.remove();
  });

  function render(item: TaskChatThinkingItem, defaultOpen?: boolean) {
    flushSync(() =>
      root!.render(
        <MemoryRouter>
          <ThemeProvider>
            <TaskChatThinking item={item} defaultOpen={defaultOpen} />
          </ThemeProvider>
        </MemoryRouter>,
      ),
    );
  }

  const streaming = (
    overrides: Partial<TaskChatThinkingItem> = {},
  ): TaskChatThinkingItem => ({
    id: "th1",
    kind: "thinking",
    lines: ["Weighing the ipRateLimit bucket approach", "second line"],
    streaming: true,
    ...overrides,
  });

  it("starts open for retained reasoning (collapsed: false)", () => {
    render(streaming({ collapsed: false, retained: true }));
    // Open + streaming: the body renders below the shimmering header and the
    // one-line preview is replaced by the full text.
    expect(
      container.querySelector('[data-testid="task-chat-thinking-preview"]'),
    ).toBeNull();
    expect(container.querySelector(".task-chat-expanded-line-wrap")).not.toBeNull();
    expect(container.textContent).toContain("Weighing the ipRateLimit");
  });

  it("starts closed for a collapsed non-retained item (collapsed: true)", () => {
    render(streaming({ collapsed: true }));
    expect(
      container.querySelector('[data-testid="task-chat-thinking-preview"]'),
    ).not.toBeNull();
    // Closed: the one-line preview renders, the expanded body block does not.
    expect(container.querySelector(".task-chat-expanded-line-wrap")).toBeNull();
    expect(container.textContent).toContain("Weighing the ipRateLimit");
  });

  it("an explicit defaultOpen still wins over the item state", () => {
    render(streaming({ collapsed: true }), true);
    expect(
      container.querySelector('[data-testid="task-chat-thinking-preview"]'),
    ).toBeNull();
    expect(container.querySelector(".task-chat-expanded-line-wrap")).not.toBeNull();
  });

  it("MUR-1546: live non-retained streaming thinking starts closed even when collapsed is false (legacy adapters unchanged)", () => {
    render(streaming({ collapsed: false }));
    const button = container.querySelector("button[aria-expanded]");
    expect(button?.getAttribute("aria-expanded")).toBe("false");
    expect(
      container.querySelector('[data-testid="task-chat-thinking-preview"]'),
    ).not.toBeNull();
    expect(container.querySelector(".task-chat-expanded-line-wrap")).toBeNull();
  });

  it("MUR-1546: the same live item marked retained starts open with the body rendered", () => {
    render(streaming({ collapsed: false, retained: true }));
    const button = container.querySelector("button[aria-expanded]");
    expect(button?.getAttribute("aria-expanded")).toBe("true");
    expect(container.querySelector(".task-chat-expanded-line-wrap")).not.toBeNull();
    expect(container.textContent).toContain("Weighing the ipRateLimit");
  });

  it("renders settled reasoning text unconditionally (no fold)", () => {
    render(
      streaming({ streaming: false, collapsed: true }),
    );
    const settled = container.querySelector(
      '[data-testid="task-chat-thinking"]',
    );
    expect(settled?.getAttribute("data-state")).toBe("settled");
    expect(
      container.querySelector('[data-testid="task-chat-thinking-text"]')
        ?.textContent,
    ).toContain("second line");
  });
});
