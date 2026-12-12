// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { StringDecoder } from "node:string_decoder";

import * as ansi from "../utils/ansi.js";
import type { KeyPressEvent } from "./suggestionManager.js";
import { escapeTimeout, KeyboardInput, type InputRoute } from "./keyboardInput.js";
import type { TerminalQuery } from "../isterm/terminalQueries.js";

export const responseTimeout = 1_000;
const pasteStart = "\x1b[200~";
const pasteEnd = "\x1b[201~";
const markerSuffix = (data: string, marker: string): string => {
  const esc = data.lastIndexOf("\x1b");
  return esc >= 0 && esc >= data.length - marker.length && marker.startsWith(data.slice(esc)) ? data.slice(esc) : "";
};

// eslint-disable-next-line no-control-regex
const terminalReport = /\x1b(?:\[(?:(\?)\d+;\d+(?:;\d+)?|\d+;\d+)R|\](1[012]);rgb:[\da-fA-F]{1,4}\/[\da-fA-F]{1,4}\/[\da-fA-F]{1,4}(?:\x07|\x1b\\))/g;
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
  writeToPty?: (data: string) => void;
  onWin32InputMode?: (enabled: boolean) => void;
};

type Fragment = { text: string; since: number; eligible: TerminalQuery[]; until: number; timer: NodeJS.Timeout };

export class StdioProxy {
  readonly #keys = new KeyboardInput();
  #decoder = new StringDecoder("utf8");
  readonly #writeToPty: (data: string) => void;
  readonly #onWin32InputMode: (enabled: boolean) => void;
  readonly #queries = new Map<TerminalQuery, number[]>();
  #lastColorQuery = -Infinity;
  readonly #drainWaiters = new Set<() => void>();
  #fragment?: Fragment;
  #pasting = false;
  #markerTail = "";
  #rawMarkerUntil = 0;
  #pendingOutput = "";

  constructor({ writeToPty = () => {}, onWin32InputMode = () => {} }: StdioProxyOptions = {}) {
    this.#writeToPty = writeToPty;
    this.#onWin32InputMode = onWin32InputMode;
  }

  onKeypress(listener: (...event: KeyPressEvent) => void): void {
    this.#keys.onKeypress(listener);
  }

  expectResponse(selector: TerminalQuery): void {
    const now = performance.now();
    if (typeof selector === "number" && selector >= 10) this.#lastColorQuery = now;
    const requests = this.#requests(selector, this.#fragment?.since ?? now) ?? [];
    requests.push(now);
    this.#queries.set(selector, requests);
  }

  #requests(selector: TerminalQuery, at: number): number[] | undefined {
    const requests = this.#queries.get(selector);
    if (requests?.length && requests[0] + responseTimeout <= at) {
      const live = requests.findIndex((issued) => issued + responseTimeout > at);
      requests.splice(0, live < 0 ? requests.length : live);
    }
    return requests;
  }

  #eligible(selector: TerminalQuery, since: number): number[] | undefined {
    const requests = this.#requests(selector, since);
    return requests?.length && requests[0] <= since ? requests : undefined;
  }

  async waitForResponses(limit = performance.now() + 2 * responseTimeout, unparsedUntil = 0): Promise<void> {
    for (;;) {
      const deadlines = Array.from(this.#queries.values(), (queue) => (queue.length ? queue[queue.length - 1] + responseTimeout : 0));
      const replyUntil = this.#fragment?.eligible.length ? this.#fragment.until : 0;
      const until = Math.min(limit, Math.max(unparsedUntil, replyUntil, ...deadlines));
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

  // Only keyboard bytes enter this stream; an out-of-band reply cannot interrupt a paste delimiter.
  #writeInput(data: string, route: InputRoute): void {
    while (data) {
      const marker = this.#pasting ? pasteEnd : pasteStart;
      const raw = route();
      const tail = this.#pasting
        ? this.#markerTail
        : markerSuffix(this.#keys.pendingText, marker) || (raw && performance.now() < this.#rawMarkerUntil ? this.#markerTail : "");
      const combined = tail + data;
      const start = combined.indexOf(marker);
      const end = start < 0 ? data.length : start + marker.length - tail.length;
      const part = data.slice(0, end);
      if (this.#pasting) this.#writeToPty(part);
      else if (start < 0) this.#keys.write(part, route);
      else {
        const before = Math.max(0, start - tail.length);
        this.#keys.write(part.slice(0, before), route);
        this.#keys.pasteStart(part.slice(before), start < tail.length, route, this.#writeToPty);
      }
      if (start >= 0) {
        this.#pasting = !this.#pasting;
        this.#markerTail = "";
      } else {
        this.#markerTail = this.#pasting || raw ? markerSuffix(combined, marker) : "";
        this.#rawMarkerUntil = raw ? performance.now() + escapeTimeout : 0;
      }
      data = data.slice(end);
    }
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
    this.#decoder.end();
    this.#fragment = undefined;
    this.#drainWaiters.forEach((wake) => wake());
    this.#keys.dispose();
    const pendingOutput = this.#pendingOutput;
    this.#pendingOutput = "";
    return pendingOutput;
  }

  #routeInput(data: string, route: InputRoute): void {
    let held = this.#fragment;
    clearTimeout(held?.timer);
    this.#fragment = undefined;
    if (held && (held.text === "\x1b" || held.text.startsWith("\x1b[")) && data.startsWith("\x1b")) {
      this.#keys.holdPrefix(held.text, held.since, route, held.until);
      held = undefined;
    }
    const input = (held?.text ?? "") + data;
    if (!input.includes("\x1b")) return this.#writeInput(input, route);
    const now = performance.now();
    let start = 0;
    for (const match of input.matchAll(terminalReport)) {
      this.#writeInput(input.slice(start, match.index), route);
      start = match.index! + match[0].length;
      if (this.#pasting) {
        this.#writeInput(match[0], route);
        continue;
      }
      const selector = match[2] ? Number(match[2]) : match[1] ? "?6" : 6;
      // A split reply can finish after the request expires if its first bytes arrived in time.
      const continued = match.index === 0 && held;
      const pending = continued && !continued.eligible.includes(selector) ? undefined : this.#eligible(selector, continued ? continued.since : now);
      this.#keys.resume(route);
      if (pending?.length) {
        pending.shift();
        this.#writeToPty(match[0]);
      }
    }
    const rest = input.slice(start);
    const partial = rest.match(partialReport)?.[0];
    if (!partial) return this.#writeInput(rest, route);
    this.#writeInput(rest.slice(0, -partial.length), route);
    if (this.#pasting) return this.#writeInput(partial, route);
    const continued = partial === input && held;
    const since = continued ? continued.since : now;
    const eligible = (continued ? continued.eligible : [...this.#queries.keys()]).filter((selector) => {
      if (selector === 6 && partial.startsWith("\x1b[?")) return false;
      const prefix = selector === 6 ? "\x1b[" : selector === "?6" ? "\x1b[?" : `\x1b]${selector};`;
      return (prefix.startsWith(partial) || partial.startsWith(prefix)) && this.#eligible(selector, since);
    });
    if (!eligible.length && !partial.startsWith("\x1b[") && !partial.startsWith("\x1b]1") && (partial !== "\x1b" || route()))
      return this.#writeInput(partial, route);
    const color = partial.startsWith("\x1b]") && partial.includes(";");
    // Once parameters arrive it can be a split report, even if its query has already expired.
    const ambiguousAltBracket = partial === "\x1b]1" && since - this.#lastColorQuery > 2 * responseTimeout;
    const until = since + (partial.length > 2 && !ambiguousAltBracket ? responseTimeout : escapeTimeout);
    const timer = setTimeout(() => {
      this.#fragment = undefined;
      if (partial === "\x1b") this.#keys.holdPrefix(partial, since, route);
      else if (!color) this.#writeInput(partial, route);
      this.#drainWaiters.forEach((wake) => wake());
    }, until - now);
    this.#fragment = { text: partial, since, eligible, until, timer };
    if (partial === "\x1b") this.#keys.awaitEscape(since);
    else this.#keys.resume(route);
  }
}
