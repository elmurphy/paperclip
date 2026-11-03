import { describe, expect, it } from "vitest";

import { getWorkerBootstrapSource } from "./sandboxed-parser-worker";

interface FakeWorkerScope {
  onmessage: ((e: { data: unknown }) => void) | null;
  postMessage: (msg: unknown) => void;
}

/** Evaluate the bootstrap source against a fake `self`, like a real worker. */
function bootWorkerScope(posted: unknown[]): FakeWorkerScope {
  const self: Record<string, unknown> = { postMessage: (msg: unknown) => posted.push(msg) };
  const factory = new Function("self", getWorkerBootstrapSource());
  factory(self);
  return self as unknown as FakeWorkerScope;
}

describe("sandboxed parser worker bootstrap", () => {
  it("disables child worker and object URL escape hatches", () => {
    const source = getWorkerBootstrapSource();

    expect(source).toContain("self.Worker = _undefined");
    expect(source).toContain("self.SharedWorker = _undefined");
    expect(source).toContain("self.Blob = _undefined");
    expect(source).toContain("self.RTCPeerConnection = _undefined");
    expect(source).toContain("self.RTCDataChannel = _undefined");
    expect(source).toContain('"createObjectURL"');
    expect(source).toContain('"revokeObjectURL"');
  });

  it("evaluates parser source in strict mode", () => {
    expect(getWorkerBootstrapSource()).toContain('\\"use strict\\";\\n{\\n" + msg.source');
  });

  it("does not include the unused parse_batch protocol branch", () => {
    expect(getWorkerBootstrapSource()).not.toContain("parse_batch");
  });

  it("prefers the stateful createStdoutParser over the stateless export when both exist", () => {
    const posted: unknown[] = [];
    const scope = bootWorkerScope(posted);

    scope.onmessage?.({
      data: {
        type: "init",
        source: `
exports.parseStdoutLine = () => [{ kind: "stdout", ts: "t", text: "stateless" }];
let count = 0;
exports.createStdoutParser = () => ({
  parseLine: (line, ts) => [{ kind: "stdout", ts, text: "stateful:" + (count++) + ":" + line }],
  reset: () => {},
});
`,
      },
    });
    expect(posted[0]).toEqual({ type: "ready" });

    scope.onmessage?.({ data: { type: "parse", id: 1, line: "a", ts: "t1" } });
    scope.onmessage?.({ data: { type: "parse", id: 2, line: "b", ts: "t2" } });

    expect(posted.slice(1)).toEqual([
      { type: "result", id: 1, entries: [{ kind: "stdout", ts: "t1", text: "stateful:0:a" }] },
      { type: "result", id: 2, entries: [{ kind: "stdout", ts: "t2", text: "stateful:1:b" }] },
    ]);
  });

  it("still falls back to parseStdoutLine when no factory is exported", () => {
    const posted: unknown[] = [];
    const scope = bootWorkerScope(posted);

    scope.onmessage?.({
      data: {
        type: "init",
        source: 'exports.parseStdoutLine = (line, ts) => [{ kind: "stdout", ts, text: "solo:" + line }];',
      },
    });
    expect(posted[0]).toEqual({ type: "ready" });

    scope.onmessage?.({ data: { type: "parse", id: 7, line: "z", ts: "t7" } });
    expect(posted[1]).toEqual({ type: "result", id: 7, entries: [{ kind: "stdout", ts: "t7", text: "solo:z" }] });
  });
});
