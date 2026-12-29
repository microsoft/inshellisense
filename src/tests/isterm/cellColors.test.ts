// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import xterm from "@xterm/headless";
import { getAnsiColors } from "../../isterm/pty.js";

const readCell = async (sequence: string) => {
  const terminal = new xterm.Terminal({ allowProposedApi: true, cols: 10, rows: 2 });
  await new Promise<void>((resolve) => terminal.write(sequence + "x", resolve));
  return { terminal, cell: terminal.buffer.active.getLine(0)?.getCell(0) };
};

test.each([
  ["\x1b[38;2;251;241;199;48;2;214;93;14m", "\x1b[48;2;214;93;14m\x1b[38;2;251;241;199m"],
  ["\x1b[38;2;0;1;2;48;2;0;0;0m", "\x1b[48;2;0;0;0m\x1b[38;2;0;1;2m"],
  ["\x1b[38;5;42;48;5;17m", "\x1b[48;5;17m\x1b[38;5;42m"],
  ["\x1b[39;49m", "\x1b[49m\x1b[39m"],
])("reconstructs cell colors without changing color mode or value", async (input, expected) => {
  const { terminal, cell } = await readCell(input);
  try {
    expect(cell).toBeDefined();
    const redraw = getAnsiColors(cell);
    expect(redraw).toBe(expected);
    const replay = await readCell(redraw);
    try {
      expect(replay.cell?.getBgColorMode()).toBe(cell?.getBgColorMode());
      expect(replay.cell?.getBgColor()).toBe(cell?.getBgColor());
      expect(replay.cell?.getFgColorMode()).toBe(cell?.getFgColorMode());
      expect(replay.cell?.getFgColor()).toBe(cell?.getFgColor());
    } finally {
      replay.terminal.dispose();
    }
  } finally {
    terminal.dispose();
  }
});
