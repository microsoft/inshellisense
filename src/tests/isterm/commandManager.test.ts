// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import xterm from "@xterm/headless";

import { CommandManager } from "../../isterm/commandManager.js";
import { Shell } from "../../utils/shell.js";

const write = async (terminal: xterm.Terminal, data: string) => {
  await new Promise<void>((resolve) => terminal.write(data, resolve));
};

test("clears the public command snapshot as soon as a new prompt starts", async () => {
  const terminal = new xterm.Terminal({ allowProposedApi: true, rows: 10, cols: 80 });
  const manager = new CommandManager(terminal, Shell.Bash);

  await write(terminal, "\x1b]133;A;aid=shell\x07> \x1b]133;B;aid=shell\x1b\\abc");
  manager.termSync();
  expect(manager.getState()).toMatchObject({ promptText: "> ", commandText: "abc" });
  const commandVersion = manager.getStateVersion();

  await write(terminal, "\r\n\x1b]133;A\x07");

  expect(manager.getState().commandText).toBeUndefined();
  expect(manager.getStateVersion()).toBeGreaterThan(commandVersion);
});

test.each([133, 633])("tracks Nushell's native OSC %i prompt through redraw and execution", async (osc) => {
  const terminal = new xterm.Terminal({ allowProposedApi: true, rows: 10, cols: 40 });
  const manager = new CommandManager(terminal, Shell.Nushell);
  const mark = (data: string) => `\x1b]${osc};${data}\x1b\\`;
  const prompt = "left    prompt> ";
  const rightPrompt = `\x1b7\x1b[36G${mark("P;k=r")}RIGHT\x1b8`;
  const draw = (start: string) => `${mark(start)}${prompt}${rightPrompt}${mark("B")}`;

  await write(terminal, draw("A;k=i;click_events=1") + "git st");
  manager.termSync();
  expect(manager.getState()).toMatchObject({ promptText: prompt, commandText: "git st" });

  await write(terminal, "\r" + draw("P;k=i") + "git stash");
  manager.termSync();
  expect(manager.getState().commandText).toBe("git stash");

  manager.clearActiveCommand();
  await write(terminal, "\r" + draw("A;k=i") + "git stash\r\n" + mark("C") + "output\r\n" + mark("D;0"));
  manager.termSync();
  expect(manager.getState().commandText).toBeUndefined();

  await write(terminal, draw("A;k=i") + "ls");
  manager.termSync();
  expect(manager.getState().commandText).toBe("ls");
});

test("keeps the original input boundary when Nushell paints a continuation prompt", async () => {
  const terminal = new xterm.Terminal({ allowProposedApi: true, rows: 10, cols: 40 });
  const manager = new CommandManager(terminal, Shell.Nushell);
  await write(terminal, "\x1b]133;A;k=i\x07> \x1b]133;B\x07echo [\r\n\x1b]133;A;k=s\x07::: \x1b]133;B\x0742");
  manager.termSync();
  expect(manager.getState()).toMatchObject({ promptText: "> ", commandText: expect.stringMatching(/^echo \[.*42$/) });
});

test("does not track commands in the alternate buffer", async () => {
  const terminal = new xterm.Terminal({ allowProposedApi: true, rows: 10, cols: 80 });
  const manager = new CommandManager(terminal, Shell.Bash);

  manager.handlePromptStart();
  await write(terminal, "> ");
  manager.handlePromptEnd();
  await write(terminal, "abc");
  manager.termSync();
  expect(manager.getState().commandText).toBe("abc");
  const normalBufferVersion = manager.getStateVersion();

  await write(terminal, "\u001B[?1049h");
  await write(terminal, "alternate command");
  manager.handlePromptStart();
  manager.handlePromptEnd();
  manager.termSync();

  expect(terminal.buffer.active.type).toBe("alternate");
  expect(manager.getState()).toEqual({});
  expect(manager.getStateVersion()).toBeGreaterThan(normalBufferVersion);
  const alternateBufferVersion = manager.getStateVersion();

  manager.clearActiveCommand();

  await write(terminal, "\u001B[?1049l");
  manager.termSync();

  expect(manager.getState().commandText).toBe("abc");
  expect(manager.getStateVersion()).toBeGreaterThan(alternateBufferVersion);
});
