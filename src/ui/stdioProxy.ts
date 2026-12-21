// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import readline from "node:readline";
import { PassThrough } from "node:stream";
import { StringDecoder } from "node:string_decoder";

import { matchesQuery, type TerminalQuery } from "../isterm/terminalQueries.js";
import * as ansi from "../utils/ansi.js";
import type { KeyPressEvent } from "./suggestionManager.js";

const ESCAPE_CODE_TIMEOUT = 50;
export const RESPONSE_TIMEOUT = 1_000;
const escape = "\x1b";
const pasteStart = "\x1b[200~";
const pasteEnd = "\x1b[201~";

type InputWriter = (data: string) => void;
type Request = { selector: TerminalQuery; expires: number };
type Prefix = { text: string; since: number; requests: Set<Request> };
type PendingInput = Prefix & { until: number; interrupted?: Prefix };

const prefixDeadline = ({ text, since }: Prefix) => since + (text.length <= 2 ? ESCAPE_CODE_TIMEOUT : RESPONSE_TIMEOUT);

// eslint-disable-next-line no-control-regex
const report = /\x1b(?:\[(?:\?\d+;\d+(?:;\d+)?|\d+;\d+)R|\]1[012];rgb:(?:[\da-fA-F]{1,4}\/){2}[\da-fA-F]{1,4}(?:\x07|\x1b\\))/g;
// eslint-disable-next-line no-control-regex
const partialReport = /\x1b(?:\[\??[\d;]{0,20}|\](?:1[012]?|1[012];(?:r|rg|rgb|rgb:[\da-fA-F/]{0,14}\x1b?)?)?)?$/;
// A terminal reply can arrive in the middle of a key or the bracketed-paste opener.
// eslint-disable-next-line no-control-regex
const partialKey = /\x1b{1,2}(?:\[[\d;]{0,20}|O\d?)?$/;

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
  writeToPty?: InputWriter;
  getRawInput?: () => InputWriter | undefined;
  onWin32InputMode?: (enabled: boolean) => void;
};

export class StdioProxy {
  readonly #keypressListeners: ((...event: KeyPressEvent) => void)[] = [];
  #pendingKeypressInput = "";
  #keypressInput = this.#createKeypressInput();
  readonly #decoder = new StringDecoder("utf8");
  readonly #writeToPty: InputWriter;
  readonly #getRawInput: () => InputWriter | undefined;
  readonly #onWin32InputMode: (enabled: boolean) => void;
  readonly #requests = new Set<Request>();
  readonly #waiters = new Set<() => void>();
  #partial?: PendingInput;
  #timer?: NodeJS.Timeout;
  #pasting = false;
  #pasteTail = "";
  #rawEscapeUntil = 0;
  #colorReplyUntil = 0;
  #pendingOutput = "";

  constructor({ writeToPty = () => {}, getRawInput = () => undefined, onWin32InputMode = () => {} }: StdioProxyOptions = {}) {
    this.#writeToPty = writeToPty;
    this.#getRawInput = getRawInput;
    this.#onWin32InputMode = onWin32InputMode;
  }

  onKeypress(listener: (...event: KeyPressEvent) => void): void {
    this.#keypressListeners.push(listener);
  }

  expectResponse(selector: TerminalQuery): void {
    const now = performance.now();
    if (selector !== 6 && selector !== "?6") this.#colorReplyUntil = now + 2 * RESPONSE_TIMEOUT;
    this.#expireRequests(now);
    this.#requests.add({ selector, expires: now + RESPONSE_TIMEOUT });
  }

  #expireRequests(now: number): void {
    for (const request of this.#requests) {
      if (request.expires > now) break;
      this.#requests.delete(request);
    }
  }

  waitForResponses(limit: number, unparsed: boolean): Promise<void> {
    const unparsedUntil = unparsed ? performance.now() + RESPONSE_TIMEOUT : 0;
    return new Promise((resolve) => {
      let timer: NodeJS.Timeout;
      const check = () => {
        clearTimeout(timer);
        let until = unparsedUntil;
        for (const request of this.#requests) until = Math.max(until, request.expires);
        if (this.#partial?.requests.size) until = Math.max(until, this.#partial.until);
        const left = Math.min(limit, until) - performance.now();
        if (left > 0) timer = setTimeout(check, left);
        else {
          this.#waiters.delete(check);
          resolve();
        }
      };
      this.#waiters.add(check);
      check();
    });
  }

  handleInput(data: Buffer | string): void {
    const decoded = typeof data === "string" ? this.#decoder.end() + data : this.#decoder.write(data);
    if (!decoded) return;
    if (!this.#partial && !decoded.includes(escape)) return this.#keyboard(decoded);
    const now = performance.now();
    this.#expireRequests(now);
    this.#releaseDue(now);
    const held = this.#partial;
    this.#partial = undefined;
    clearTimeout(this.#timer);
    const input = (held?.text ?? "") + decoded;
    let key = held?.interrupted?.text ?? "";
    let start = 0;
    for (const match of input.matchAll(report)) {
      key = this.#flushBeforeReport(key + input.slice(start, match.index));
      start = match.index! + match[0].length;
      if (this.#pasting) {
        this.#keyboard(key + match[0]);
        key = "";
      } else {
        this.#handleReport(match, held);
      }
    }
    this.#finishInput(key + input.slice(start), now, start === 0 || key ? held : undefined);
    this.#waiters.forEach((check) => check());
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
    clearTimeout(this.#timer);
    this.#partial = undefined;
    this.#requests.clear();
    this.#waiters.forEach((check) => check());
    this.#keypressInput.removeAllListeners("keypress");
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

  #flushBeforeReport(input: string): string {
    const key = input.match(partialKey)?.[0] ?? "";
    this.#keyboard(input.slice(0, input.length - key.length));
    return key;
  }

  #handleReport(match: RegExpMatchArray, held?: PendingInput): void {
    // A split reply can only answer requests that existed at its first byte.
    const candidates = match.index === 0 && held ? held.requests : this.#requests;
    for (const request of candidates) {
      if (!matchesQuery(request.selector, match[0])) continue;
      this.#requests.delete(request);
      held?.requests.delete(request);
      held?.interrupted?.requests.delete(request);
      this.#writeToPty(match[0]);
      return;
    }
  }

  #keyboard(input: string): void {
    // Paste bytes, including report-looking text, bypass readline and suggestion bindings.
    while (input) {
      const marker = this.#pasting ? pasteEnd : pasteStart;
      const raw = this.#getRawInput();
      const rawEscape = raw && performance.now() < this.#rawEscapeUntil;
      const tail = this.#pasting || rawEscape ? this.#pasteTail : this.#pendingKeypressInput;
      const combined = tail + input;
      const pos = combined.indexOf(marker);
      this.#pasteTail = "";
      if (pos < 0) {
        const esc = combined.lastIndexOf(escape);
        if (esc >= 0 && marker.startsWith(combined.slice(esc))) this.#pasteTail = combined.slice(esc);
        return this.#writeInput(input, this.#pasting ? this.#writeToPty : raw);
      }
      const end = pos + marker.length - tail.length;
      const before = this.#pasting ? 0 : Math.max(0, pos - tail.length);
      if (before) this.#release(input.slice(0, before));
      this.#writeInput(input.slice(before, end), this.#writeToPty);
      this.#pasting = !this.#pasting;
      input = input.slice(end);
    }
  }

  #prefix(text: string, now: number, previous?: Prefix): Prefix {
    const continued = previous && text.startsWith(previous.text);
    const requests = continued ? previous.requests : new Set(this.#requests);
    for (const request of requests) {
      if (!matchesQuery(request.selector, text)) requests.delete(request);
    }
    return { text, since: continued ? previous.since : now, requests };
  }

  #finishInput(input: string, now: number, held?: PendingInput): void {
    const suffix = input.match(partialReport)?.[0];
    if (!suffix) return this.#keyboard(input);
    const keys = input.slice(0, -suffix.length);
    const key = this.#flushBeforeReport(keys);
    if (this.#pasting) return this.#keyboard(key + suffix);

    // An interrupted key resumes with its original deadline and eligible requests.
    const previousKey = held?.interrupted ?? held;
    const previous = keys ? (keys === held?.interrupted?.text ? held : undefined) : previousKey;
    const prefix = this.#prefix(suffix, now, previous);
    if (suffix === escape && this.#getRawInput() && !prefix.requests.size && !key && !previous) {
      this.#rawEscapeUntil = now + ESCAPE_CODE_TIMEOUT;
      return this.#keyboard(suffix);
    }

    const interrupted = key ? this.#prefix(key, now, keys === key ? previousKey : undefined) : undefined;
    const altBracket = suffix === "\x1b]1" && prefix.since >= this.#colorReplyUntil;
    const until = altBracket ? prefix.since + ESCAPE_CODE_TIMEOUT : prefixDeadline(prefix);
    this.#partial = { ...prefix, until, interrupted };
    this.#schedule(this.#partial);
  }

  #schedule({ interrupted, text, until }: PendingInput): void {
    // A split reply must not extend the Escape window of a key it interrupted.
    const next = interrupted && text !== escape ? Math.min(prefixDeadline(interrupted), until) : until;
    this.#timer = setTimeout(() => this.#releaseDue(next), Math.max(0, next - performance.now()));
  }

  #releaseDue(now: number): void {
    if (!this.#partial) return;
    const { text, interrupted, until } = this.#partial;
    if (until <= now) {
      this.#partial = undefined;
      const incompleteColor = text.startsWith("\x1b]") && text.includes(";");
      this.#release((interrupted?.text ?? "") + (incompleteColor ? "" : text));
      this.#waiters.forEach((check) => check());
    } else if (interrupted && text !== escape && prefixDeadline(interrupted) <= now) {
      this.#partial.interrupted = undefined;
      this.#release(interrupted.text);
      this.#schedule(this.#partial);
    }
  }

  #release(text: string): void {
    const forward = this.#getRawInput();
    if (!forward && !this.#pendingKeypressInput && (text === escape || text === escape + escape)) {
      this.#keypressListeners.forEach((listener) => listener(undefined, { sequence: text, name: "escape", ctrl: false, meta: true, shift: false }));
    } else this.#writeInput(text, forward);
  }

  #writeInput(keypressInput: string, forwardInput?: InputWriter): void {
    if (!keypressInput) return;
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
