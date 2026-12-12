// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import readline from "node:readline";
import { PassThrough } from "node:stream";
import { StringDecoder } from "node:string_decoder";

import * as ansi from "../utils/ansi.js";
import type { KeyPressEvent } from "./suggestionManager.js";

const ESCAPE_CODE_TIMEOUT = 50;
const RESPONSE_TIMEOUT = 1_000;

// eslint-disable-next-line no-control-regex
const terminalReport = /\x1b(?:\[\??\d+;\d+R|\](1[012]);rgb:[\da-fA-F]{1,4}\/[\da-fA-F]{1,4}\/[\da-fA-F]{1,4}(?:\x07|\x1b\\))/g;
// A possible trailing report, including a split ESC \ terminator. Never buffer arbitrary OSC payloads.
// eslint-disable-next-line no-control-regex
const partialReport = /\x1b(?:\[\??[\d;]{0,20}|\](?:1|1[012](?:;[\da-fgr:/]{0,18}\x1b?)?)?)?$/i;
// blocks win32 input mode, the kitty keyboard protocol and xterm modifyOtherKeys from upgrading input & breaking node's readline
// eslint-disable-next-line no-control-regex
const keyEncodingUpgrade = new RegExp("\\u001B\\[(?:\\?9001([hl])|\\?u|[=><][\\d;]*u|>[\\d;]*m)", "g");
// a trailing portion of a key encoding upgrade
// eslint-disable-next-line no-control-regex
const partialKeyEncodingUpgrade = new RegExp("^\\u001B(?:\\[(?:\\?(?:9(?:0(?:0(?:1)?)?)?)?|[=><][\\d;]*)?)?$");
const carriageReturn = "\r".charCodeAt(0);

const getPartialKeyEncodingUpgrade = (input: string): string => {
  const sequenceStart = input.lastIndexOf("\u001B");
  if (sequenceStart === -1) return "";
  const suffix = input.slice(sequenceStart);
  return partialKeyEncodingUpgrade.test(suffix) ? suffix : "";
};

const replaceBareLineFeeds = (output: string): string => {
  let feed = output.indexOf("\n");
  if (feed === -1) return output;

  let replaced = "";
  let copiedTo = 0;
  for (; feed !== -1; feed = output.indexOf("\n", feed + 1)) {
    if (output.charCodeAt(feed - 1) === carriageReturn) continue;
    replaced += output.slice(copiedTo, feed);
    replaced += ansi.index;
    copiedTo = feed + 1;
  }
  return replaced + output.slice(copiedTo);
};

type StdioProxyOptions = {
  onTerminalResponse?: (data: string) => void;
  onWin32InputMode?: (enabled: boolean) => void;
};

type InputRoute = () => ((data: string) => void) | undefined;
type Fragment = { text: string; since: number; replyUntil: number; timer: NodeJS.Timeout };

export class StdioProxy {
  readonly #keypressListeners: ((...event: KeyPressEvent) => void)[] = [];
  #pendingKeypressInput = "";
  #keypressInput = this.#createKeypressInput();
  #decoder = new StringDecoder("utf8");
  readonly #onTerminalResponse: (data: string) => void;
  readonly #onWin32InputMode: (enabled: boolean) => void;
  readonly #queries = new Map<number, number[]>();
  readonly #drainWaiters = new Set<() => void>();
  #fragment?: Fragment;
  #pendingOutput = "";

  constructor({ onTerminalResponse = () => {}, onWin32InputMode = () => {} }: StdioProxyOptions = {}) {
    this.#onTerminalResponse = onTerminalResponse;
    this.#onWin32InputMode = onWin32InputMode;
  }

  onKeypress(listener: (...event: KeyPressEvent) => void): void {
    this.#keypressListeners.push(listener);
  }

  expectResponse(selector: number): void {
    const now = performance.now();
    const deadlines = this.#pending(selector, this.#fragment?.since ?? now) ?? [];
    deadlines.push(now + RESPONSE_TIMEOUT);
    this.#queries.set(selector, deadlines);
  }

  #pending(selector: number, at: number): number[] | undefined {
    const deadlines = this.#queries.get(selector);
    if (deadlines?.length && deadlines[0] <= at) {
      const live = deadlines.findIndex((deadline) => deadline > at);
      deadlines.splice(0, live < 0 ? deadlines.length : live);
    }
    return deadlines;
  }

  async waitForResponses(): Promise<void> {
    // At most one request lifetime plus one in-flight fragment, even if stdin remains busy.
    const limit = performance.now() + 2 * RESPONSE_TIMEOUT;
    for (;;) {
      const deadlines = Array.from(this.#queries.values(), (queue) => queue.at(-1) ?? 0);
      const until = Math.min(limit, Math.max(this.#fragment?.replyUntil ?? 0, ...deadlines));
      const wait = until - performance.now();
      if (wait <= 0) return;
      await new Promise<void>((resolve) => {
        const wake = () => {
          clearTimeout(timer);
          this.#drainWaiters.delete(wake);
          resolve();
        };
        const timer = setTimeout(wake, wait);
        this.#drainWaiters.add(wake);
      });
    }
  }

  handleInput(data: Buffer | string, route: InputRoute = () => undefined): void {
    const decoded = Buffer.isBuffer(data) ? this.#decoder.write(data) : this.#decoder.end() + data;
    if (!Buffer.isBuffer(data)) this.#decoder = new StringDecoder("utf8");
    if (decoded.length === 0) return;
    this.#routeInput(decoded, route);
    this.#drainWaiters.forEach((wake) => wake());
  }

  handleOutput(data: string): string {
    const input = this.#pendingOutput + data;
    this.#pendingOutput = getPartialKeyEncodingUpgrade(input);
    const completeInput = this.#pendingOutput.length === 0 ? input : input.slice(0, -this.#pendingOutput.length);

    return replaceBareLineFeeds(
      completeInput.replace(keyEncodingUpgrade, (_sequence, win32Mode?: string) => {
        if (win32Mode != null) this.#onWin32InputMode(win32Mode === "h");
        return "";
      }),
    );
  }

  dispose(): string {
    clearTimeout(this.#fragment?.timer);
    this.#queries.clear();
    const remaining = (this.#fragment?.text ?? "") + this.#decoder.end();
    this.#fragment = undefined;
    this.#drainWaiters.forEach((wake) => wake());
    if (remaining.length !== 0) this.#keypressInput.write(remaining);
    this.#keypressInput.destroy();
    const pendingOutput = this.#pendingOutput;
    this.#pendingOutput = "";
    return pendingOutput;
  }

  #createKeypressInput(): PassThrough {
    const input = new PassThrough();
    readline.emitKeypressEvents(input, { escapeCodeTimeout: ESCAPE_CODE_TIMEOUT } as unknown as readline.Interface);
    input.on("keypress", (...event: KeyPressEvent) => {
      this.#pendingKeypressInput = this.#pendingKeypressInput.slice(event[1].sequence.length);
      this.#keypressListeners.forEach((listener) => listener(...event));
    });
    return input;
  }

  #routeInput(data: string, route: InputRoute): void {
    const held = this.#fragment;
    clearTimeout(held?.timer);
    this.#fragment = undefined;
    const input = (held?.text ?? "") + data;
    const forwardInput = route();
    if (!input.includes("\x1b")) return this.#writeInput(input, forwardInput);
    const now = performance.now();
    let start = 0;
    for (const match of input.matchAll(terminalReport)) {
      this.#writeInput(input.slice(start, match.index), forwardInput);
      const selector = match[1] ? Number(match[1]) : 6;
      // A split reply can finish after the request expires if its first bytes arrived in time.
      const pending = this.#pending(selector, match.index === 0 && held ? held.since : now);
      if (pending?.length) {
        pending.shift();
        this.#onTerminalResponse(match[0]);
      }
      start = match.index! + match[0].length;
    }
    const rest = input.slice(start);
    const partial = rest.match(partialReport)?.[0];
    if (!partial) return this.#writeInput(rest, forwardInput);
    const since = partial === input && held ? held.since : now;
    const expected = [...this.#queries.keys()].some((selector) => {
      const prefix = selector === 6 ? "\x1b[" : `\x1b]${selector};`;
      return (prefix.startsWith(partial) || partial.startsWith(prefix)) && this.#pending(selector, since)?.length;
    });
    if (!expected && !partial.startsWith("\x1b[") && !partial.startsWith("\x1b]1")) return this.#writeInput(rest, forwardInput);
    const color = partial.startsWith("\x1b]") && partial.includes(";");
    const until = since + (color ? RESPONSE_TIMEOUT : ESCAPE_CODE_TIMEOUT);
    const timer = setTimeout(() => {
      this.#fragment = undefined;
      const forward = route();
      if (!forward && partial === "\x1b") {
        // Readline would start a second Escape timer and fuse the next character into Alt+key.
        this.#keypressListeners.forEach((listener) => listener(undefined, { sequence: partial, name: "escape", ctrl: false, meta: true, shift: false }));
      } else if (!color) {
        this.#writeInput(partial, forward);
      }
      this.#drainWaiters.forEach((wake) => wake());
    }, until - now);
    this.#fragment = { text: partial, since, replyUntil: expected ? until : 0, timer };
    this.#writeInput(rest.slice(0, -partial.length), forwardInput);
  }

  #writeInput(keypressInput: string, forwardInput?: (data: string) => void): void {
    if (!keypressInput.length) return;
    if (forwardInput != null) {
      const pending = this.#pendingKeypressInput;
      if (pending.length !== 0) {
        // Forward incomplete keys in order, without leaving readline's Escape timer active on this route.
        this.#keypressInput.removeAllListeners("keypress");
        this.#keypressInput.destroy();
        this.#pendingKeypressInput = "";
        this.#keypressInput = this.#createKeypressInput();
      }
      forwardInput(pending + keypressInput);
    } else {
      this.#pendingKeypressInput += keypressInput;
      this.#keypressInput.write(keypressInput);
    }
  }
}
