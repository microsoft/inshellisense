// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import type { IParser } from "@xterm/headless";

const colors = [10, 11, 12] as const;
export type TerminalQuery = 6 | "?6" | (typeof colors)[number];

// xterm ends OSC on ESC, but the host needs the following backslash before it can reply.
// eslint-disable-next-line no-control-regex
const partialColorQuery = /\x1b(?:\](?:1|1[012](?:;[^\x00-\x1f\x7f-\x9f]{0,256}\x1b?)?)?)?$/;

export class TerminalQueries {
  readonly #onQuery: (query: TerminalQuery) => void;
  readonly #pending: TerminalQuery[] = [];
  #partial = "";

  constructor(parser: IParser, onQuery: (query: TerminalQuery) => void) {
    this.#onQuery = onQuery;
    for (const prefix of ["", "?"]) {
      parser.registerCsiHandler({ prefix, final: "n" }, (params) => {
        if (params[0] !== 6) return false;
        this.#pending.push(prefix === "?" ? "?6" : 6);
        return true;
      });
    }
    colors.forEach((color, start) => {
      parser.registerOscHandler(color, (payload) => {
        // OSC 10;?;? requests both foreground (10) and background (11).
        const values = payload.split(";", colors.length - start);
        values.forEach((value, i) => {
          if (value === "?") this.#pending.push(colors[start + i]);
        });
        return values.every((value) => value === "?");
      });
    });
  }

  frame(data: string): string {
    const input = this.#partial + data;
    this.#partial = input.match(partialColorQuery)?.[0] ?? "";
    return this.#partial ? input.slice(0, -this.#partial.length) : input;
  }

  // Start reply deadlines only once the parsed output has reached the host.
  delivered(): void {
    this.#pending.forEach(this.#onQuery);
    this.#pending.length = 0;
  }
}

export const matchesQuery = (selector: TerminalQuery, reply: string): boolean => {
  if (selector === 6) return reply === "\x1b" || (reply.startsWith("\x1b[") && !reply.startsWith("\x1b[?"));
  const prefix = selector === "?6" ? "\x1b[?" : `\x1b]${selector};`;
  return prefix.startsWith(reply) || reply.startsWith(prefix);
};
