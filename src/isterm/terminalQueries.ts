// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import type { IParser } from "@xterm/xterm";

export type TerminalQuery = number | "?6";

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
