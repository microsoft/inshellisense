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
  #prefix?: { text: string; until: number; timer?: NodeJS.Timeout };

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

  #finishPrefix(text: string, route: InputRoute): void {
    clearTimeout(this.#prefix?.timer);
    this.#prefix = undefined;
    const forward = route();
    if (forward) this.#forward(text, forward);
    else if ((text !== escape && text !== escape + escape) || this.#pending) this.#readline(text);
    else this.#listeners.forEach((listener) => listener(undefined, { sequence: text, name: "escape", ctrl: false, meta: true, shift: false }));
  }

  get pendingText(): string {
    return this.#pending + (this.#prefix?.text ?? "");
  }

  pasteStart(data: string, continued: boolean, route: InputRoute, forward: (text: string) => void): void {
    if (!continued && this.#prefix) this.#finishPrefix(this.#prefix.text, route);
    if (this.#prefix) {
      clearTimeout(this.#prefix.timer);
      data = this.#prefix.text + data;
      this.#prefix = undefined;
    }
    this.#forward(data, forward);
  }

  // The next Escape can be either a second keyboard byte or the start of an out-of-band report.
  awaitEscape(since: number): void {
    if (this.#prefix && (this.#prefix.text === escape || this.#prefix.text === escape + escape) && since < this.#prefix.until) {
      clearTimeout(this.#prefix.timer);
      this.#prefix.timer = undefined;
    }
  }

  resume(route: InputRoute): void {
    const prefix = this.#prefix;
    if (prefix && !prefix.timer) {
      this.#prefix = undefined;
      this.holdPrefix(prefix.text, prefix.until - escapeTimeout, route);
    }
  }

  // A report may come between Escape and its keyboard suffix. It must not restart the key's clock.
  holdPrefix(text: string, since: number, route: InputRoute, until = since + escapeTimeout): void {
    if (this.#prefix) {
      if (this.#prefix.timer && since >= this.#prefix.until) this.#finishPrefix(this.#prefix.text, route);
      else {
        clearTimeout(this.#prefix.timer);
        text = this.#prefix.text + text;
        this.#prefix = undefined;
      }
    }
    const left = until - performance.now();
    if (left <= 0) this.#finishPrefix(text, route);
    else this.#prefix = { text, until, timer: setTimeout(() => this.#finishPrefix(text, route), left) };
  }

  write(data: string, route: InputRoute): void {
    if (!data) return;
    if (this.#prefix) {
      if (this.#prefix.timer && performance.now() >= this.#prefix.until) this.#finishPrefix(this.#prefix.text, route);
      else {
        clearTimeout(this.#prefix.timer);
        data = this.#prefix.text + data;
        this.#prefix = undefined;
      }
    }
    const forward = route();
    if (forward) return this.#forward(data, forward);
    if (!data.endsWith(escape)) return this.#readline(data);
    this.#readline(data.slice(0, -1));
    if (this.#pending) this.#readline(escape);
    else this.holdPrefix(escape, performance.now(), route);
  }

  dispose(): void {
    clearTimeout(this.#prefix?.timer);
    this.#prefix = undefined;
    this.#stream.removeAllListeners("keypress");
    this.#stream.destroy();
    this.#pending = "";
  }
}
