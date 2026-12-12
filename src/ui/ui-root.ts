// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import ansi from "ansi-escapes";
import { Command } from "commander";

import log from "../utils/log.js";
import { normalizeBackspace, Shell } from "../utils/shell.js";
import { resetToInitialState } from "../utils/ansi.js";
import { endTiming, incrementMetric, startTiming } from "../utils/performance.js";
import type { KeyPressEvent } from "./suggestionManager.js";
import { BatchScheduler } from "./batchScheduler.js";
import { SuggestionRenderer } from "./suggestionRenderer.js";
import { responseTimeout, StdioProxy } from "./stdioProxy.js";

const writeOutput = (data: string) => {
  if (data.length === 0) return;
  log.debug({ msg: "writing data", data });
  incrementMetric("ui.stdoutBytes", Buffer.byteLength(data));
  process.stdout.write(data);
};

export const render = async (program: Command, shell: Shell, underTest: boolean, login: boolean) => {
  const [isterm, { SuggestionManager }] = await Promise.all([import("../isterm/index.js"), import("./suggestionManager.js")]);
  let exited = false;
  const stdio = new StdioProxy({
    writeToPty: (data) => {
      if (!exited) term.write(data);
    },
  });
  const term = await isterm.default.spawn(program, {
    shell,
    rows: process.stdout.rows,
    cols: process.stdout.columns,
    underTest,
    login,
    onTerminalQuery: (selector) => stdio.expectResponse(selector),
  });
  const suggestions = new SuggestionManager(term, shell);
  const renderer = new SuggestionRenderer(term, suggestions, writeOutput);
  let commandStateVersion = term.getCommandStateVersion();
  let backspaceEchoPending = false;

  const stdinStartedInRawMode = process.stdin.isRaw;
  if (process.stdin.isTTY) process.stdin.setRawMode(true);
  const forwardInput = (data: string) => {
    if (!exited) term.write(normalizeBackspace(data, shell));
  };
  const inputRoute = () => (term.isAlternateBuffer() ? forwardInput : undefined);
  const handleInput = (data: Buffer | string) => stdio.handleInput(data, inputRoute);
  process.stdin.on("data", handleInput);
  writeOutput(ansi.clearTerminal);

  const suggestionScheduler = new BatchScheduler(
    async () => {
      if (exited) return;
      if ((await suggestions.exec()) && !exited) {
        renderer.renderSuggestionUpdate(backspaceEchoPending);
      }
    },
    (error) => log.debug({ msg: "suggestion update failed", error: error instanceof Error ? error.message : error }),
  );

  term.onBufferChange(async (bufferType) => {
    if (exited) return;
    await renderer.handleBufferChange(bufferType);
    backspaceEchoPending = false;
  });

  term.onData((data) => {
    const dataTiming = startTiming();
    try {
      const output = stdio.handleOutput(data);
      if (exited) return writeOutput(output);
      renderer.renderPtyData(output, backspaceEchoPending);

      if (term.isAlternateBuffer()) {
        commandStateVersion = term.getCommandStateVersion();
        backspaceEchoPending = false;
        return;
      }

      const nextCommandStateVersion = term.getCommandStateVersion();
      if (nextCommandStateVersion !== commandStateVersion) {
        commandStateVersion = nextCommandStateVersion;
        suggestions.invalidate();
        suggestionScheduler.request();
      }
      backspaceEchoPending = false;
    } finally {
      endTiming("ui.ptyData", dataTiming);
    }
  });

  stdio.onKeypress((...keyPress: KeyPressEvent) => {
    if (exited) return;
    const press = keyPress[1];
    if (term.isAlternateBuffer()) {
      forwardInput(press.sequence);
      return;
    }

    switch (suggestions.update(press, renderer.hasVisibleSuggestions)) {
      case "consume":
        return;
      case "redraw":
        term.noop();
        return;
      case "dismissAndForward":
        renderer.renderSuggestionUpdate(backspaceEchoPending);
        break;
    }
    if (press.name === "backspace") {
      backspaceEchoPending = true;
      forwardInput(press.sequence);
    } else {
      term.write(press.sequence);
    }
  });

  const handleResize = () => renderer.resize(process.stdout.columns, process.stdout.rows);
  process.stdout.on("resize", handleResize);
  term.onExit(async ({ exitCode }) => {
    exited = true;
    const deadline = performance.now() + 2 * responseTimeout;
    suggestions.invalidate();
    renderer.dispose();
    process.stdout.removeListener("resize", handleResize);
    // Let xterm register requests from the final PTY write before waiting for their replies.
    const unparsed = await term.flushOutput(deadline - responseTimeout);
    await stdio.waitForResponses(deadline, unparsed ? performance.now() + responseTimeout : 0);
    process.stdin.removeListener("data", handleInput);
    writeOutput(stdio.dispose());
    if (process.stdin.isTTY && !stdinStartedInRawMode) process.stdin.setRawMode(false);
    process.stdin.pause();
    process.stdout.write(resetToInitialState, () => process.exit(exitCode));
  });

  suggestions.initialize();
};
