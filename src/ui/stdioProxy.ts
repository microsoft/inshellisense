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

export class StdioProxy {
  readonly #keypressListeners: ((...event: KeyPressEvent) => void)[] = [];
  #pendingKeypressInput = "";
  #keypressInput = this.#createKeypressInput();
  #decoder = new StringDecoder("utf8");
  readonly #onTerminalResponse: (data: string) => void;
  readonly #onWin32InputMode: (enabled: boolean) => void;
  readonly #queries = new Map<number, { count: number; timer: NodeJS.Timeout }>();
  #onDrained?: () => void;
  #inputTimer?: NodeJS.Timeout;
  #pendingInput = "";
  #pendingOutput = "";

  constructor({ onTerminalResponse = () => {}, onWin32InputMode = () => {} }: StdioProxyOptions = {}) {
    this.#onTerminalResponse = onTerminalResponse;
    this.#onWin32InputMode = onWin32InputMode;
  }

  onKeypress(listener: (...event: KeyPressEvent) => void): void {
    this.#keypressListeners.push(listener);
  }

  expectResponse(selector: number): void {
    const pending = this.#queries.get(selector);
    if (pending) {
      pending.count++;
      pending.timer.refresh();
    } else {
      this.#queries.set(selector, { count: 1, timer: setTimeout(() => this.#forgetQuery(selector), RESPONSE_TIMEOUT) });
    }
  }

  waitForResponses(): Promise<void> {
    return this.#queries.size === 0 ? Promise.resolve() : new Promise((resolve) => (this.#onDrained = resolve));
  }

  #forgetQuery(selector: number): void {
    clearTimeout(this.#queries.get(selector)?.timer);
    this.#queries.delete(selector);
    if (this.#queries.size === 0) this.#onDrained?.();
  }

  handleInput(data: Buffer | string, forwardInput?: (data: string) => void): void {
    const decoded = Buffer.isBuffer(data) ? this.#decoder.write(data) : this.#decoder.end() + data;
    if (!Buffer.isBuffer(data)) this.#decoder = new StringDecoder("utf8");
    this.#routeInput(this.#pendingInput + decoded, forwardInput);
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
    clearTimeout(this.#inputTimer);
    for (const selector of this.#queries.keys()) this.#forgetQuery(selector);
    const remaining = this.#pendingInput + this.#decoder.end();
    this.#pendingInput = "";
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

  #routeInput(input: string, forwardInput?: (data: string) => void): void {
    clearTimeout(this.#inputTimer);
    this.#pendingInput = "";
    if (!input.includes("\x1b")) return this.#writeInput(input, forwardInput);
    let start = 0;
    for (const match of input.matchAll(terminalReport)) {
      this.#writeInput(input.slice(start, match.index), forwardInput);
      const selector = match[1] ? Number(match[1]) : 6;
      const pending = this.#queries.get(selector);
      if (pending) {
        this.#onTerminalResponse(match[0]);
        if (--pending.count === 0) this.#forgetQuery(selector);
      }
      start = match.index! + match[0].length;
    }
    const rest = input.slice(start);
    const partial = rest.match(partialReport)?.[0];
    const color = partial?.startsWith("\x1b]") && partial.includes(";");
    const expected =
      partial &&
      [...this.#queries.keys()].some((selector) => {
        const prefix = selector === 6 ? "\x1b[" : `\x1b]${selector};`;
        return prefix.startsWith(partial) || partial.startsWith(prefix);
      });
    if (partial && (expected || color)) {
      this.#pendingInput = partial;
      this.#inputTimer = setTimeout(
        () => {
          this.#pendingInput = "";
          if (!color) this.#writeInput(partial, forwardInput);
        },
        color ? RESPONSE_TIMEOUT : ESCAPE_CODE_TIMEOUT,
      );
      this.#writeInput(rest.slice(0, -partial.length), forwardInput);
    } else {
      this.#writeInput(rest, forwardInput);
    }
  }

  #writeInput(keypressInput: string, forwardInput?: (data: string) => void): void {
    if (forwardInput != null) {
      const pending = this.#pendingKeypressInput;
      if (pending.length !== 0) {
        // Forward incomplete keys in order, without leaving readline's Escape timer active on this route.
        this.#keypressInput.removeAllListeners("keypress");
        this.#keypressInput.destroy();
        this.#pendingKeypressInput = "";
        this.#keypressInput = this.#createKeypressInput();
      }
      if (pending.length + keypressInput.length !== 0) forwardInput(pending + keypressInput);
    } else if (keypressInput.length !== 0) {
      this.#pendingKeypressInput += keypressInput;
      this.#keypressInput.write(keypressInput);
    }
  }
}
