// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

const ESC = "\u001B";
const CSI = ESC + "[";
const OSC = "\u001B]";
const BEL = "\u0007";

export const shouldFallbackToDec = () => process.env.TERMINAL_EMULATOR === "JetBrains-JediTerm";

export const IsTermOscPs = 6973;
export const semanticPromptOsc = 133;
export enum SemanticPromptMarker {
  PromptStart = "A",
  PromptEnd = "B",
}

export const promptStart = `${OSC}${semanticPromptOsc};${SemanticPromptMarker.PromptStart}${BEL}`;
export const promptEnd = `${OSC}${semanticPromptOsc};${SemanticPromptMarker.PromptEnd}${BEL}`;
export const cursorHide = CSI + "?25l";
export const cursorShow = CSI + "?25h";
export const cursorNextLine = CSI + "E";
export const eraseLine = CSI + "2K";
export const eraseViewport = CSI + "2J";
export const resetColor = CSI + "0m";
export const resetLine = CSI + "2K";
export const enableWin32InputMode = CSI + "?9001h";
export const disableWin32InputMode = CSI + "?9001l";
export const resetToInitialState = ESC + "c"; // RIS - Reset to Initial State
export const index = ESC + "D"; // IND - move down a row keeping the column (avoids newline auto-return, windows terminal default)
export const cursorBackward = (count = 1) => CSI + count + "D";
export const cursorForward = (count = 1) => CSI + count + "C";
export const cursorTo = ({ x, y }: { x?: number; y?: number }) => {
  return CSI + (y ?? "") + ";" + (x ?? "") + "H";
};
export const deleteLinesBelow = (count = 1) => {
  return [...Array(count).keys()].map(() => CSI + "B" + CSI + "M").join("");
};
export const deleteLine = (count = 1) => CSI + count + "M";
export const scrollUp = (count = 1) => CSI + count + "S";
export const scrollDown = (count = 1) => CSI + count + "T";
export const eraseLinesBelow = (count = 1) => {
  return [...Array(count).keys()].map(() => cursorNextLine + eraseLine).join("");
};
