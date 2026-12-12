// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { jest } from "@jest/globals";
import pty, { type IPty } from "node-pty";
import xterm from "@xterm/headless";
import { ISTerm } from "../../isterm/pty.js";
import { Shell } from "../../utils/shell.js";
import { StdioProxy } from "../../ui/stdioProxy.js";

afterEach(() => jest.restoreAllMocks());

const createTerm = (onTerminalQuery: ConstructorParameters<typeof ISTerm>[0]["onTerminalQuery"]) => {
  let write!: (data: string) => void;
  jest.spyOn(pty, "spawn").mockReturnValue({ cols: 80, rows: 24, onData: (handler: typeof write) => (write = handler) } as unknown as IPty);
  const term = new ISTerm({ shellTarget: "bash", shell: Shell.Bash, cols: 80, rows: 24, login: false, underTest: true, onTerminalQuery });
  return { term, write };
};

test("a private query starts its lifetime when the buffered PTY frame is delivered", async () => {
  const replies: string[] = [];
  const proxy = new StdioProxy({ writeToPty: (data) => replies.push(data) });
  const { term, write } = createTerm((query) => proxy.expectResponse(query));
  write("\x1b[?6n");
  await term.flushOutput(performance.now() + 1000);
  proxy.handleInput("\x1b[?2;7R");
  expect(replies).toEqual([]);
  const delivered: string[] = [];
  term.onData((data) => delivered.push(data));
  proxy.handleInput("\x1b[2;7R\x1b[?2;7R");
  expect(delivered).toEqual(["\x1b[?6n"]);
  expect(replies).toEqual(["\x1b[?2;7R"]);
  proxy.dispose();
});

test("a stalled screen model releases all final frames once without extending the shutdown budget", async () => {
  const callbacks: (() => void)[] = [];
  jest.spyOn(xterm.Terminal.prototype, "write").mockImplementation((_data, callback) => {
    if (callback) callbacks.push(callback);
  });
  const { term, write } = createTerm(() => {});
  const output: string[] = [];
  term.onData((data) => output.push(data));
  write("final text");
  write("\x1b]11;?\x07");
  expect(output).toEqual([]);
  expect(await term.flushOutput(performance.now())).toBe(true);
  expect(output).toEqual(["final text", "\x1b]11;?\x07"]);
  callbacks.forEach((callback) => callback());
  expect(output).toEqual(["final text", "\x1b]11;?\x07"]);
});
