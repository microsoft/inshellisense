// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import readline from "node:readline";
import { PassThrough } from "node:stream";
import type { KeyPressEvent } from "./suggestionManager.js";

export type InputRoute = () => ((data: string) => void) | undefined;
export const escapeTimeout = 50;
const escape = "\x1b";

export class KeyboardInput {
  readonly #listeners: ((...event: KeyPressEvent) => void)[] = [];
  #pending = "";
  #stream = this.#createStream();
  #escape?: { until: number; timer: NodeJS.Timeout };

  onKeypress(listener: (...event: KeyPressEvent) => void): void {
    this.#listeners.push(listener);
  }

  #createStream(): PassThrough {
    const stream = new PassThrough();
    readline.emitKeypressEvents(stream, { escapeCodeTimeout: escapeTimeout } as unknown as readline.Interface);
    stream.on("keypress", (...event: KeyPressEvent) => {
      this.#pending = this.#pending.slice(event[1].sequence.length);
      this.#listeners.forEach((listener) => listener(...event));
    });
    return stream;
  }

  #readline(data: string): void {
    if (!data) return;
    this.#pending += data;
    this.#stream.write(data);
  }

  #forward(data: string, forward: (text: string) => void): void {
    if (this.#pending) {
      data = this.#pending + data;
      this.#stream.removeAllListeners("keypress");
      this.#stream.destroy();
      this.#pending = "";
      this.#stream = this.#createStream();
    }
    forward(data);
  }

  #finishEscape(route: InputRoute): void {
    clearTimeout(this.#escape?.timer);
    this.#escape = undefined;
    const forward = route();
    if (forward) this.#forward(escape, forward);
    else if (this.#pending) this.#readline(escape);
    else this.#listeners.forEach((listener) => listener(undefined, { sequence: escape, name: "escape", ctrl: false, meta: true, shift: false }));
  }

  // A report may come between Escape and its keyboard suffix. It must not restart the key's clock.
  holdEscape(since: number, route: InputRoute): void {
    if (this.#escape || this.#pending) {
      this.write(escape, route);
      return;
    }
    const until = since + escapeTimeout;
    const left = until - performance.now();
    if (left <= 0) this.#finishEscape(route);
    else this.#escape = { until, timer: setTimeout(() => this.#finishEscape(route), left) };
  }

  write(data: string, route: InputRoute): void {
    if (!data) return;
    if (this.#escape) {
      if (performance.now() >= this.#escape.until) this.#finishEscape(route);
      else {
        clearTimeout(this.#escape.timer);
        this.#escape = undefined;
        data = escape + data;
      }
    }
    const forward = route();
    if (forward) return this.#forward(data, forward);
    if (!data.endsWith(escape)) return this.#readline(data);
    this.#readline(data.slice(0, -1));
    if (this.#pending) this.#readline(escape);
    else this.holdEscape(performance.now(), route);
  }

  dispose(): void {
    clearTimeout(this.#escape?.timer);
    this.#escape = undefined;
    this.#stream.removeAllListeners("keypress");
    this.#stream.destroy();
    this.#pending = "";
  }
}
