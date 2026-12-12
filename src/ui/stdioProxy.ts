// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { StringDecoder } from "node:string_decoder";

import * as ansi from "../utils/ansi.js";
import type { KeyPressEvent } from "./suggestionManager.js";
import { escapeTimeout, KeyboardInput, type InputRoute } from "./keyboardInput.js";
import type { TerminalQuery } from "../isterm/terminalQueries.js";

const RESPONSE_TIMEOUT = 1_000;
const pasteStart = "\x1b[200~";
const pasteEnd = "\x1b[201~";

// eslint-disable-next-line no-control-regex
const terminalReport = /\x1b(?:\[(?:(\?)\d+;\d+(?:;\d+)?|\d+;\d+)R|\](1[012]);rgb:[\da-fA-F]{1,4}\/[\da-fA-F]{1,4}\/[\da-fA-F]{1,4}(?:\x07|\x1b\\))/g;
// A possible trailing report, including a split ESC \ terminator. Never buffer arbitrary OSC payloads.
// eslint-disable-next-line no-control-regex
const partialReport = /\x1b(?:\[\??[\d;]{0,20}|\](?:1|1[012](?:;[\da-fgr:/]{0,18}\x1b?)?)?)?$/i;
// Keep short, unfinished host queries together so a suggestion repaint cannot bisect them.
// eslint-disable-next-line no-control-regex
const partialHostQuery = /\x1b(?:\[\??6?|\](?:1|1[012](?:;[^\x00-\x1f\x7f]{0,256}\x1b?)?)?)$/;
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
    const requests = this.#requests(selector, this.#fragment?.since ?? now) ?? [];
    requests.push(now);
    this.#queries.set(selector, requests);
  }

  #requests(selector: TerminalQuery, at: number): number[] | undefined {
    const requests = this.#queries.get(selector);
    if (requests?.length && requests[0] + RESPONSE_TIMEOUT <= at) {
      const live = requests.findIndex((issued) => issued + RESPONSE_TIMEOUT > at);
      requests.splice(0, live < 0 ? requests.length : live);
    }
    return requests;
  }

  #eligible(selector: TerminalQuery, since: number): number[] | undefined {
    const requests = this.#requests(selector, since);
    return requests?.length && requests[0] <= since ? requests : undefined;
  }

  async waitForResponses(): Promise<void> {
    // At most one request lifetime plus one in-flight fragment, even if stdin remains busy.
    const limit = performance.now() + 2 * RESPONSE_TIMEOUT;
    for (;;) {
      const deadlines = Array.from(this.#queries.values(), (queue) => (queue.length ? queue[queue.length - 1] + RESPONSE_TIMEOUT : 0));
      const replyUntil = this.#fragment?.eligible.length ? this.#fragment.until : 0;
      const until = Math.min(limit, Math.max(replyUntil, ...deadlines));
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
    this.#routePaste(decoded, route);
    this.#drainWaiters.forEach((wake) => wake());
  }

  #routePaste(data: string, route: InputRoute): void {
    while (data) {
      if (
        !this.#pasting &&
        this.#markerTail &&
        !this.#fragment?.text.endsWith(this.#markerTail) &&
        !this.#keys.holds(this.#markerTail) &&
        performance.now() >= this.#rawMarkerUntil
      ) {
        this.#markerTail = "";
      }
      const marker = this.#pasting ? pasteEnd : pasteStart;
      const combined = this.#markerTail + data;
      const start = combined.indexOf(marker);
      const end = start < 0 ? data.length : start + marker.length - this.#markerTail.length;
      const part = data.slice(0, end);
      if (this.#pasting) this.#writeToPty(part);
      else if (start < 0) this.#routeInput(part, route);
      else {
        const before = Math.max(0, start - this.#markerTail.length);
        if (before) this.#routeInput(part.slice(0, before), route);
        this.#routeInput(part.slice(before), () => this.#writeToPty);
      }
      if (start >= 0) {
        this.#pasting = !this.#pasting;
        this.#markerTail = "";
      } else {
        const esc = combined.lastIndexOf("\x1b");
        this.#markerTail = esc >= combined.length - marker.length && esc >= 0 && marker.startsWith(combined.slice(esc)) ? combined.slice(esc) : "";
        this.#rawMarkerUntil = this.#markerTail && !this.#pasting && route() ? performance.now() + escapeTimeout : 0;
      }
      data = data.slice(end);
    }
  }

  handleOutput(data: string): string {
    const input = this.#pendingOutput + data;
    this.#pendingOutput = getPartialKeyEncodingUpgrade(input);
    const query = input.match(partialHostQuery)?.[0];
    if (query && query.length > this.#pendingOutput.length) this.#pendingOutput = query;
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
      this.#keys.holdPrefix(held.text, held.since, route);
      held = undefined;
    }
    const input = (held?.text ?? "") + data;
    if (!input.includes("\x1b")) return this.#keys.write(input, route);
    const now = performance.now();
    let start = 0;
    for (const match of input.matchAll(terminalReport)) {
      this.#keys.write(input.slice(start, match.index), route);
      const selector = match[2] ? Number(match[2]) : match[1] ? "?6" : 6;
      // A split reply can finish after the request expires if its first bytes arrived in time.
      const continued = match.index === 0 && held;
      const pending = continued && !continued.eligible.includes(selector) ? undefined : this.#eligible(selector, continued ? continued.since : now);
      this.#keys.resume(route);
      if (pending?.length) {
        pending.shift();
        this.#writeToPty(match[0]);
      }
      start = match.index! + match[0].length;
    }
    const rest = input.slice(start);
    const partial = rest.match(partialReport)?.[0];
    if (!partial) return this.#keys.write(rest, route);
    const continued = partial === input && held;
    const since = continued ? continued.since : now;
    const eligible = (continued ? continued.eligible : [...this.#queries.keys()]).filter((selector) => {
      if (selector === 6 && partial.startsWith("\x1b[?")) return false;
      const prefix = selector === 6 ? "\x1b[" : selector === "?6" ? "\x1b[?" : `\x1b]${selector};`;
      return (prefix.startsWith(partial) || partial.startsWith(prefix)) && this.#eligible(selector, since);
    });
    if (!eligible.length && !partial.startsWith("\x1b[") && !partial.startsWith("\x1b]1")) return this.#keys.write(rest, route);
    const color = partial.startsWith("\x1b]") && partial.includes(";");
    const until = since + (partial.startsWith("\x1b]1") || (eligible.length && partial.length > 2) ? RESPONSE_TIMEOUT : escapeTimeout);
    const timer = setTimeout(() => {
      this.#fragment = undefined;
      if (partial === "\x1b") this.#keys.holdPrefix(partial, since, route);
      else if (!color) this.#keys.write(partial, route);
      this.#drainWaiters.forEach((wake) => wake());
    }, until - now);
    this.#fragment = { text: partial, since, eligible, until, timer };
    this.#keys.write(rest.slice(0, -partial.length), route);
    if (partial === "\x1b") this.#keys.awaitEscape(since);
    else this.#keys.resume(route);
  }
}
