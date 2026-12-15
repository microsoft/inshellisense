// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import readline from "node:readline";
import { PassThrough } from "node:stream";
import { StringDecoder } from "node:string_decoder";

import * as ansi from "../utils/ansi.js";
import type { KeyPressEvent } from "./suggestionManager.js";
import { matchesQuery, type TerminalQuery } from "../isterm/terminalQueries.js";

const ESCAPE_CODE_TIMEOUT = 50;
export const responseTimeout = 1_000;
const escape = "\x1b";
const pasteStart = "\x1b[200~";
const pasteEnd = "\x1b[201~";
type InputRoute = () => ((data: string) => void) | undefined;
type Request = { selector: TerminalQuery; expires: number };
type PendingInput = { text: string; since: number; until: number; requests: Request[]; key: string; keySince: number };

// Only a bare Escape or introducer uses the short keyboard window. Once a CSI
// parameter has arrived, keep the same deadline even if a reply interrupts it.
const prefixDeadline = (text: string, since: number) => since + (text.length <= 2 ? ESCAPE_CODE_TIMEOUT : responseTimeout);

// eslint-disable-next-line no-control-regex
const report = /\x1b(?:\[(?:(\?)\d+;\d+(?:;\d+)?|\d+;\d+)R|\](1[012]);rgb:[\da-fA-F]{1,4}\/[\da-fA-F]{1,4}\/[\da-fA-F]{1,4}(?:\x07|\x1b\\))/g;
// eslint-disable-next-line no-control-regex
const partialReport = /\x1b(?:\[\??[\d;]{0,20}|\](?:1|1[012](?:;[\da-fgr:/]{0,18}\x1b?)?)?)?$/i;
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
  writeToPty?: (data: string) => void;
  onWin32InputMode?: (enabled: boolean) => void;
};

export class StdioProxy {
  readonly #keypressListeners: ((...event: KeyPressEvent) => void)[] = [];
  #pendingKeypressInput = "";
  #keypressInput = this.#createKeypressInput();
  readonly #decoder = new StringDecoder("utf8");
  readonly #writeToPty: (data: string) => void;
  readonly #onWin32InputMode: (enabled: boolean) => void;
  readonly #requests = new Set<Request>();
  readonly #waiters = new Set<() => void>();
  #partial?: PendingInput;
  #timer?: NodeJS.Timeout;
  #pasting = false;
  #pasteTail = "";
  #rawEscapeUntil = 0;
  #lastColorQuery = -Infinity;
  #pendingOutput = "";

  constructor({ writeToPty = () => {}, onWin32InputMode = () => {} }: StdioProxyOptions = {}) {
    this.#writeToPty = writeToPty;
    this.#onWin32InputMode = onWin32InputMode;
  }

  onKeypress(listener: (...event: KeyPressEvent) => void): void {
    this.#keypressListeners.push(listener);
  }

  expectResponse(selector: TerminalQuery): void {
    const now = performance.now();
    if (typeof selector === "number" && selector >= 10) this.#lastColorQuery = now;
    this.#expireRequests(now);
    this.#requests.add({ selector, expires: now + responseTimeout });
  }

  #expireRequests(now: number): void {
    for (const request of this.#requests) {
      if (request.expires > now) break;
      this.#requests.delete(request);
    }
  }

  waitForResponses(limit = performance.now() + 2 * responseTimeout, unparsedUntil = 0): Promise<void> {
    return new Promise((resolve) => {
      let timer: NodeJS.Timeout;
      const check = () => {
        clearTimeout(timer);
        let until = unparsedUntil;
        for (const request of this.#requests) until = Math.max(until, request.expires);
        if (this.#partial?.requests.length) until = Math.max(until, this.#partial.until);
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

  handleInput(data: Buffer | string, route: InputRoute = () => undefined): void {
    const decoded = typeof data === "string" ? this.#decoder.end() + data : this.#decoder.write(data);
    if (!decoded) return;
    if (!this.#partial && !decoded.includes(escape)) return this.#keyboard(decoded, route);
    const now = performance.now();
    this.#expireRequests(now);
    this.#releaseDue(route, now);
    const held = this.#partial;
    this.#partial = undefined;
    clearTimeout(this.#timer);
    const input = (held?.text ?? "") + decoded;
    let keys = held?.key ?? "";
    let start = 0;
    for (const match of input.matchAll(report)) {
      const before = keys + input.slice(start, match.index);
      keys = before.match(partialKey)?.[0] ?? "";
      this.#keyboard(before.slice(0, before.length - keys.length), route);
      start = match.index! + match[0].length;
      if (this.#pasting) {
        this.#keyboard(keys + match[0], route);
        keys = "";
        continue;
      }
      const selector = match[2] ? Number(match[2]) : match[1] ? "?6" : 6;
      // Only requests which existed when this report began can own its reply.
      const candidates = match.index === 0 && held ? held.requests : this.#requests;
      for (const request of candidates) {
        if (request.selector !== selector) continue;
        this.#requests.delete(request);
        this.#writeToPty(match[0]);
        break;
      }
    }
    this.#finishInput(keys + input.slice(start), route, now, start === 0 || keys ? held : undefined);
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

  #keyboard(input: string, route: InputRoute): void {
    // Paste bytes, including report-looking text, bypass readline and suggestion bindings.
    while (input) {
      const marker = this.#pasting ? pasteEnd : pasteStart;
      const raw = route();
      const tail = this.#pasting || (raw && performance.now() < this.#rawEscapeUntil) ? this.#pasteTail : this.#pendingKeypressInput;
      const combined = tail + input;
      const pos = combined.indexOf(marker);
      this.#pasteTail = "";
      if (pos < 0) {
        const esc = combined.lastIndexOf(escape);
        if (esc >= 0 && marker.startsWith(combined.slice(esc))) this.#pasteTail = combined.slice(esc);
        return this.#writeInput(input, this.#pasting ? this.#writeToPty : raw);
      }
      const end = pos + marker.length - tail.length;
      const before = Math.max(0, pos - tail.length);
      if (!this.#pasting) this.#release(input.slice(0, before), route);
      this.#writeInput(input.slice(this.#pasting ? 0 : before, end), this.#writeToPty);
      this.#pasting = !this.#pasting;
      input = input.slice(end);
    }
  }

  #finishInput(input: string, route: InputRoute, now: number, held?: PendingInput): void {
    const suffix = input.match(partialReport)?.[0];
    if (!suffix) return this.#keyboard(input, route);
    const keys = input.slice(0, -suffix.length);
    const interrupted = keys.match(partialKey)?.[0] ?? "";
    this.#keyboard(keys.slice(0, keys.length - interrupted.length), route);
    if (this.#pasting) return this.#keyboard(interrupted + suffix, route);
    const continued = held && input === held.key + suffix && suffix.startsWith(held.text);
    const requests = (continued ? held.requests : [...this.#requests]).filter(({ selector }) => matchesQuery(selector, suffix));
    const raw = route();
    if (suffix === escape && raw && !requests.length && !interrupted && !continued) {
      this.#rawEscapeUntil = now + ESCAPE_CODE_TIMEOUT;
      return this.#keyboard(suffix, route);
    }
    if (suffix === "\x1b]" && !requests.length) return this.#writeInput(interrupted + suffix, raw);
    const since = continued ? held.since : held?.key === input ? held.keySince : now;
    const altBracket = suffix === "\x1b]1" && since - this.#lastColorQuery > 2 * responseTimeout;
    const until = altBracket ? since + ESCAPE_CODE_TIMEOUT : prefixDeadline(suffix, since);
    const keySince = held?.key ? held.keySince : held?.since ?? now;
    this.#partial = { text: suffix, key: interrupted, keySince, since, until, requests };
    this.#schedule(this.#partial, route);
  }

  #schedule({ key, keySince, text, until }: PendingInput, route: InputRoute): void {
    // A split reply must not extend the Escape window of a key it interrupted.
    const next = key && text !== escape ? Math.min(prefixDeadline(key, keySince), until) : until;
    this.#timer = setTimeout(() => this.#releaseDue(route, next), Math.max(0, next - performance.now()));
  }

  #releaseDue(route: InputRoute, now: number): void {
    if (!this.#partial) return;
    const { text, key, until, keySince } = this.#partial;
    if (until <= now) {
      this.#partial = undefined;
      this.#release(key + (text.startsWith("\x1b]") && text.includes(";") ? "" : text), route);
      this.#waiters.forEach((check) => check());
    } else if (key && text !== escape && prefixDeadline(key, keySince) <= now) {
      this.#partial.key = "";
      this.#release(key, route);
      this.#schedule(this.#partial, route);
    }
  }

  #release(text: string, route: InputRoute): void {
    const forward = route();
    if (!forward && !this.#pendingKeypressInput && (text === escape || text === escape + escape)) {
      this.#keypressListeners.forEach((listener) => listener(undefined, { sequence: text, name: "escape", ctrl: false, meta: true, shift: false }));
    } else this.#writeInput(text, forward);
  }

  #writeInput(keypressInput: string, forwardInput?: (data: string) => void): void {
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
