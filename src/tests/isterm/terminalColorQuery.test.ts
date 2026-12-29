// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { getTerminalColorQuerySelectors, PendingTerminalColorQueries, trueColorSequence } from "../../isterm/pty.js";
import { StdioProxy } from "../../ui/stdioProxy.js";

test.each([
  [38, 0xfbf1c7, "\u001B[38;2;251;241;199m"],
  [48, 0xd65d0e, "\u001B[48;2;214;93;14m"],
] as const)("preserves 24-bit color for SGR layer %i", (layer, color, expected) => {
  expect(trueColorSequence(layer, color)).toBe(expected);
});

test("tracks successive terminal color queries", () => {
  expect(getTerminalColorQuerySelectors(10, "?;?;?")).toEqual([10, 11, 12]);
});

test("tracks only queried terminal color parameters", () => {
  expect(getTerminalColorQuerySelectors(10, "?;rgb:0000/0000/0000;?")).toEqual([10, 12]);
});

test("does not track selectors beyond the supported terminal colors", () => {
  expect(getTerminalColorQuerySelectors(11, "?;?;?")).toEqual([11, 12]);
});

test("matches only outstanding color queries of the requested selector", () => {
  const queries = new PendingTerminalColorQueries();
  expect(queries.hasPending(0)).toBe(false);
  queries.record(10, 0);
  queries.record(10, 0);
  queries.record(12, 0);
  expect(queries.hasPending(1)).toBe(true);
  expect(queries.consume(11, 1)).toBe(false);
  expect(queries.consume(10, 1)).toBe(true);
  expect(queries.consume(10, 1)).toBe(true);
  expect(queries.consume(10, 1)).toBe(false);
  expect(queries.consume(12, 1)).toBe(true);
  expect(queries.hasPending(1)).toBe(false);
});

test("expires unanswered color queries independently without consuming newer requests", () => {
  const queries = new PendingTerminalColorQueries();
  queries.record(11, 0);
  queries.record(11, 4_000);
  expect(queries.hasPending(5_001)).toBe(true);
  expect(queries.consume(11, 5_001)).toBe(true);
  expect(queries.consume(11, 5_001)).toBe(false);
  queries.record(10, 5_001);
  expect(queries.hasPending(10_001)).toBe(false);
  expect(queries.consume(10, 10_002)).toBe(false);
});

test("bounds outstanding color requests per selector", () => {
  const queries = new PendingTerminalColorQueries();
  for (let i = 0; i < 100; i++) queries.record(10, 0);
  let count = 0;
  while (queries.consume(10, 1)) count++;
  expect(count).toBe(64);
  expect(queries.hasPending(1)).toBe(false);
});

test("routes only matching complete color replies to the child", () => {
  const queries = new PendingTerminalColorQueries();
  const received: string[] = [];
  const keypresses: string[] = [];
  const proxy = new StdioProxy({
    hasPendingTerminalColorQuery: () => queries.hasPending(1),
    onTerminalColorReport: (selector, data) => {
      if (queries.consume(selector, 1)) received.push(data);
    },
  });
  proxy.onKeypress((_value, key) => keypresses.push(key.sequence));
  try {
    queries.record(11, 0);
    const wanted = "\u001B]11;rgb:0/1/2\u0007";
    proxy.handleInput("\u001B]10;rgb:0/1/2\u0007");
    proxy.handleInput(wanted.slice(0, 1));
    proxy.handleInput(wanted.slice(1));
    proxy.handleInput(wanted);
    proxy.handleInput("a");
    expect(received).toEqual([wanted]);
    expect(keypresses).toEqual(["a"]);
  } finally {
    proxy.dispose();
  }
});
