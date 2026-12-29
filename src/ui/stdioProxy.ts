// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import readline from "node:readline";
import { PassThrough } from "node:stream";
import { StringDecoder } from "node:string_decoder";

import * as ansi from "../utils/ansi.js";
import type { KeyPressEvent } from "./suggestionManager.js";

const ESCAPE_CODE_TIMEOUT = 50;
const REPORT_PREFIX_TIMEOUT = ESCAPE_CODE_TIMEOUT;
const MAX_COLOR_REPORT_LENGTH = 25;

// eslint-disable-next-line no-control-regex
const cursorPositionReport = new RegExp("\\u001B\\[\\??\\d+;\\d+R", "g");
// eslint-disable-next-line no-control-regex
const partialCursorPositionReport = new RegExp("\\u001B\\[\\??\\d*(?:;\\d*)?$");
// eslint-disable-next-line no-control-regex
const terminalColorReport = new RegExp("\\u001B\\](1[012]);rgb:[0-9a-fA-F]{1,4}/[0-9a-fA-F]{1,4}/[0-9a-fA-F]{1,4}(?:\\u0007|\\u001B\\\\)");
// eslint-disable-next-line no-control-regex
const terminalReport = new RegExp(`${cursorPositionReport.source}|${terminalColorReport.source}`, "g");
// blocks win32 input mode, the kitty keyboard protocol and xterm modifyOtherKeys from upgrading input & breaking node's readline
// eslint-disable-next-line no-control-regex
const keyEncodingUpgrade = new RegExp("\\u001B\\[(?:\\?9001([hl])|\\?u|[=><][\\d;]*u|>[\\d;]*m)", "g");
// a trailing portion of a key encoding upgrade
// eslint-disable-next-line no-control-regex
const partialKeyEncodingUpgrade = new RegExp("^\\u001B(?:\\[(?:\\?(?:9(?:0(?:0(?:1)?)?)?)?|[=><][\\d;]*)?)?$");
const carriageReturn = "\r".charCodeAt(0);

const isHexChannel = (channel: string, minLength: number): boolean => channel.length >= minLength && channel.length <= 4 && !/[^0-9a-f]/i.test(channel);

// A partial OSC 10/11/12 reply must be a prefix of a valid rgb report. In
// particular, ordinary input following a malformed OSC cannot grow this buffer.
const isPartialColorReport = (suffix: string): boolean => {
  if (suffix.length > MAX_COLOR_REPORT_LENGTH || !suffix.startsWith("\u001B]")) return false;
  const body = suffix.slice(2);
  for (const selector of [10, 11, 12]) {
    const prefix = `${selector};rgb:`;
    if (prefix.startsWith(body)) return true;
    if (!body.startsWith(prefix)) continue;

    const channels = body.slice(prefix.length).split("/");
    if (channels.length > 3 || !channels.slice(0, -1).every((channel) => isHexChannel(channel, 1))) return false;
    const last = channels[channels.length - 1];
    // The ESC of the two-byte ST may itself be the end of this chunk.
    return isHexChannel(last, 0) || (channels.length === 3 && last.endsWith("\u001B") && isHexChannel(last.slice(0, -1), 1));
  }
  return false;
};

const getPartialTerminalReport = (input: string, hasPendingColorQuery: boolean): string => {
  const oscStart = input.lastIndexOf("\u001B]");
  if (oscStart !== -1 && input.length - oscStart <= MAX_COLOR_REPORT_LENGTH) {
    const suffix = input.slice(oscStart);
    // ESC ] alone also represents Alt+]. Keep it only while expecting a color reply.
    if ((hasPendingColorQuery || suffix.length > 2) && isPartialColorReport(suffix)) return suffix;
  }

  const cursorReport = input.match(partialCursorPositionReport)?.[0];
  if (cursorReport != null && input.endsWith(cursorReport)) return cursorReport;
  // Do not delay a normal standalone Escape (especially in raw TUI mode)
  // unless an outstanding query makes it ambiguous with the start of a reply.
  return hasPendingColorQuery && input.endsWith("\u001B") ? "\u001B" : "";
};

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
  onCursorPositionReport?: (data: string) => void;
  onTerminalColorReport?: (selector: number, data: string) => void;
  hasPendingTerminalColorQuery?: () => boolean;
  onWin32InputMode?: (enabled: boolean) => void;
};

export class StdioProxy {
  readonly #keypressListeners: ((...event: KeyPressEvent) => void)[] = [];
  #pendingKeypressInput = "";
  #keypressInput = this.#createKeypressInput();
  #decoder = new StringDecoder("utf8");
  readonly #onCursorPositionReport: (data: string) => void;
  readonly #onTerminalColorReport: (selector: number, data: string) => void;
  readonly #hasPendingTerminalColorQuery: () => boolean;
  readonly #onWin32InputMode: (enabled: boolean) => void;
  #pendingInput = "";
  #pendingInputTimer?: NodeJS.Timeout;
  #pendingOutput = "";

  constructor({
    onCursorPositionReport = () => {},
    onTerminalColorReport = () => {},
    hasPendingTerminalColorQuery = () => false,
    onWin32InputMode = () => {},
  }: StdioProxyOptions = {}) {
    this.#onCursorPositionReport = onCursorPositionReport;
    this.#onTerminalColorReport = onTerminalColorReport;
    this.#hasPendingTerminalColorQuery = hasPendingTerminalColorQuery;
    this.#onWin32InputMode = onWin32InputMode;
  }

  onKeypress(listener: (...event: KeyPressEvent) => void): void {
    this.#keypressListeners.push(listener);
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
    clearTimeout(this.#pendingInputTimer);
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
    clearTimeout(this.#pendingInputTimer);
    this.#pendingInput = "";

    let consumed = 0;
    for (const match of input.matchAll(terminalReport)) {
      const offset = match.index ?? 0;
      this.#forwardKeys(input.slice(consumed, offset), forwardInput);
      if (forwardInput == null) this.#finishStandaloneEscape();
      const [response, selector] = match;
      if (selector == null) {
        this.#onCursorPositionReport(response);
      } else {
        this.#onTerminalColorReport(Number(selector), response);
      }
      consumed = offset + response.length;
    }

    const tail = input.slice(consumed);
    this.#pendingInput = getPartialTerminalReport(tail, this.#hasPendingTerminalColorQuery());
    const completeTail = this.#pendingInput.length === 0 ? tail : tail.slice(0, -this.#pendingInput.length);
    this.#forwardKeys(completeTail, forwardInput);
    if (this.#pendingInput.length !== 0) {
      this.#pendingInputTimer = setTimeout(() => {
        const pending = this.#pendingInput;
        this.#pendingInput = "";
        this.#forwardKeys(pending, forwardInput);
        if (pending === "\u001B" && forwardInput == null) this.#finishStandaloneEscape();
      }, REPORT_PREFIX_TIMEOUT);
      this.#pendingInputTimer.unref();
    }
  }

  #takePendingKeypressInput(): string {
    const pending = this.#pendingKeypressInput;
    if (pending.length !== 0) {
      this.#keypressInput.removeAllListeners("keypress");
      this.#keypressInput.destroy();
      this.#pendingKeypressInput = "";
      this.#keypressInput = this.#createKeypressInput();
    }
    return pending;
  }

  #finishStandaloneEscape(): void {
    if (this.#pendingKeypressInput !== "\u001B") return;
    // A lone ESC before a complete reply is a separate key, and a lone ESC
    // expired by our own timer need not wait for readline's timer again.
    // Emit the same keypress readline would produce on its timeout.
    this.#takePendingKeypressInput();
    this.#keypressListeners.forEach((listener) => listener(undefined, { sequence: "\u001B", name: "escape", ctrl: false, meta: true, shift: false }));
  }

  #forwardKeys(keypressInput: string, forwardInput?: (data: string) => void): void {
    if (forwardInput != null) {
      // Forward incomplete keys in order, without leaving readline's Escape timer active on this route.
      const pending = this.#takePendingKeypressInput();
      if (pending.length + keypressInput.length !== 0) forwardInput(pending + keypressInput);
    } else if (keypressInput.length !== 0) {
      this.#pendingKeypressInput += keypressInput;
      this.#keypressInput.write(keypressInput);
    }
  }
}
