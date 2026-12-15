// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import type { IParser } from "@xterm/xterm";

export type TerminalQuery = number | "?6";

// Buffer only short, unfinished query candidates, not arbitrary terminal strings.
// eslint-disable-next-line no-control-regex
const partialHostQuery = /\x1b(?:\[\??6?|\](?:1|1[012](?:;[^\x00-\x1f\x7f-\x9f]{0,256}\x1b?)?)?)?$/;

export class HostQueryFramer {
  #partial = "";

  push(data: string): string {
    const input = this.#partial + data;
    this.#partial = input.match(partialHostQuery)?.[0] ?? "";
    return this.#partial ? input.slice(0, -this.#partial.length) : input;
  }
}

export const matchesQuery = (selector: TerminalQuery, partial: string): boolean => {
  if (selector === 6) return partial === "\x1b" || (partial.startsWith("\x1b[") && !partial.startsWith("\x1b[?"));
  const prefix = selector === "?6" ? "\x1b[?" : `\x1b]${selector};`;
  return prefix.startsWith(partial) || partial.startsWith(prefix);
};

export const observeTerminalQueries = (parser: IParser, onQuery: (selector: TerminalQuery) => void): void => {
  for (const prefix of ["", "?"]) {
    parser.registerCsiHandler({ prefix, final: "n" }, (params) => {
      if (params[0] === 6) onQuery(prefix === "?" ? "?6" : 6);
      return false;
    });
  }
  for (const color of [10, 11, 12]) {
    parser.registerOscHandler(color, (payload) => {
      // OSC 10;?;? requests both foreground (10) and background (11).
      payload.split(";", 13 - color).forEach((value, i) => {
        if (value === "?") onQuery(color + i);
      });
      return false;
    });
  }
};
