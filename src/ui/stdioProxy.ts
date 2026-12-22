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
type Request = { id: number; selector: TerminalQuery; expires: number };
type Prefix = { text: string; since: number; lastRequest: number; until: number };

// eslint-disable-next-line no-control-regex
const report = /\x1b(?:\[(?:\?\d+;\d+(?:;\d+)?|\d+;\d+)R|\]1[012];rgb:(?:[\da-fA-F]{1,4}\/){2}[\da-fA-F]{1,4}(?:\x07|\x1b\\))/g;
// eslint-disable-next-line no-control-regex
const partialReport = /\x1b(?:\[\??[\d;]{0,20}|\](?:1[012]?|1[012];(?:r|rg|rgb|rgb:[\da-fA-F/]{0,14}\x1b?)?)?)?$/;
// A terminal reply can arrive in the middle of a key or the bracketed-paste opener.
// eslint-disable-next-line no-control-regex
const partialKey = /\x1b{1,2}(?:\[[\d;]{0,20}|O\d?)?$/;

// Keep Win32 input mode, Kitty keyboard and modifyOtherKeys out of readline.
// eslint-disable-next-line no-control-regex
const keyEncodingUpgrade = /\x1b\[(?:\?9001([hl])|\?u|[=><][\d;]*u|>[\d;]*m)/g;
// xterm parses split CSI sequences, but a repaint must not split them on the host.
// eslint-disable-next-line no-control-regex
const partialCsi = /\x1b(?:\[[0-?]{0,256}[ -/]{0,2})?$/;
const carriageReturn = "\r".charCodeAt(0);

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
  onWin32InputMode?: (enabled: boolean) => void;
};

export class StdioProxy {
  rawInput?: InputWriter;
  readonly #keypressListeners: ((...event: KeyPressEvent) => void)[] = [];
  #pendingKeypressInput = "";
  #keypressInput = this.#createKeypressInput();
  readonly #decoder = new StringDecoder("utf8");
  readonly #writeToPty: InputWriter;
  readonly #onWin32InputMode: (enabled: boolean) => void;
  readonly #requests = new Set<Request>();
  #lastRequest = 0;
  readonly #waiters = new Set<() => void>();
  #partial?: Prefix;
  #interrupted?: Prefix;
  #timer?: NodeJS.Timeout;
  #pasting = false;
  #pasteTail = "";
  #rawEscapeUntil = 0;
  #colorReplyUntil = 0;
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
    // Keep expired requests only while a reply that started in time can still finish.
    const oldest = this.#interrupted?.since ?? this.#partial?.since ?? now;
    for (const request of this.#requests) {
      if (request.expires > oldest) break;
      this.#requests.delete(request);
    }
    if (selector !== 6 && selector !== "?6") this.#colorReplyUntil = now + 2 * RESPONSE_TIMEOUT;
    this.#requests.add({ id: ++this.#lastRequest, selector, expires: now + RESPONSE_TIMEOUT });
  }

  #requestFor(text: string, prefix?: Prefix): Request | undefined {
    const since = prefix?.since ?? performance.now();
    for (const request of this.#requests) {
      if (prefix && request.id > prefix.lastRequest) break;
      if (request.expires > since && matchesQuery(request.selector, text)) return request;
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
        const pending = this.#partial;
        if (pending && this.#requestFor(pending.text, pending)) until = Math.max(until, pending.until);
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
    this.#releaseDue(performance.now());
    clearTimeout(this.#timer);
    const held = this.#partial;
    const input = (held?.text ?? "") + decoded;
    this.#partial = undefined;
    let start = 0;
    for (const match of input.matchAll(report)) {
      this.#beforeReport(input.slice(start, match.index), start === 0 ? held : undefined);
      const request = this.#requestFor(match[0], match.index === 0 ? held : undefined);
      start = match.index! + match[0].length;
      if (this.#pasting) this.#keyboard(match[0]);
      else if (request) {
        this.#requests.delete(request);
        this.#writeToPty(match[0]);
      }
    }
    this.#finishInput(input.slice(start), start === 0 ? held : undefined);
    this.#waiters.forEach((check) => check());
  }

  handleOutput(data: string): string {
    const input = this.#pendingOutput + data;
    this.#pendingOutput = input.match(partialCsi)?.[0] ?? "";
    const completeInput = input.slice(0, input.length - this.#pendingOutput.length);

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
    this.#interrupted = undefined;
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

  #beforeReport(input: string, held?: Prefix): void {
    if (!input) return;
    const keys = (this.#interrupted?.text ?? "") + input;
    const key = keys.match(partialKey)?.[0] ?? "";
    this.#keyboard(keys.slice(0, keys.length - key.length));
    if (this.#pasting) this.#keyboard(key);
    const previous = key === keys ? this.#interrupted ?? held : undefined;
    this.#interrupted = key && !this.#pasting ? this.#prefix(key, previous) : undefined;
  }

  #keyboard(input: string): void {
    // Paste bytes, including report-looking text, bypass readline and suggestion bindings.
    while (input) {
      const marker = this.#pasting ? pasteEnd : pasteStart;
      const rawEscape = this.rawInput && performance.now() < this.#rawEscapeUntil;
      const tail = this.#pasting || rawEscape ? this.#pasteTail : this.#pendingKeypressInput;
      const combined = tail + input;
      const pos = combined.indexOf(marker);
      this.#pasteTail = "";
      if (pos < 0) {
        const esc = combined.lastIndexOf(escape);
        if (esc >= 0 && marker.startsWith(combined.slice(esc))) this.#pasteTail = combined.slice(esc);
        return this.#writeInput(input, this.#pasting ? this.#writeToPty : this.rawInput);
      }
      const end = pos + marker.length - tail.length;
      const before = this.#pasting ? 0 : Math.max(0, pos - tail.length);
      if (before) this.#writeInput(input.slice(0, before));
      this.#writeInput(input.slice(before, end), this.#writeToPty);
      this.#pasting = !this.#pasting;
      input = input.slice(end);
    }
  }

  #prefix(text: string, previous?: Prefix): Prefix {
    const since = previous?.since ?? performance.now();
    const short = text.length <= 2 || (text === "\x1b]1" && since >= this.#colorReplyUntil);
    return { text, since, lastRequest: previous?.lastRequest ?? this.#lastRequest, until: since + (short ? ESCAPE_CODE_TIMEOUT : RESPONSE_TIMEOUT) };
  }

  #finishInput(input: string, held?: Prefix): void {
    // Resume the key as soon as the intervening report has been consumed.
    if (!held && this.#interrupted) {
      held = this.#interrupted;
      input = held.text + input;
      this.#interrupted = undefined;
    }
    const suffix = input.match(partialReport)?.[0];
    if (!suffix) {
      const key = this.#interrupted?.text ?? "";
      this.#interrupted = undefined;
      return this.#keyboard(key + input);
    }
    this.#beforeReport(input.slice(0, -suffix.length), held);
    if (this.#pasting) return this.#keyboard(suffix);
    const previous = input === suffix ? held : undefined;
    if (suffix === escape && this.rawInput && !previous && !this.#interrupted && !this.#requestFor(suffix)) {
      this.#rawEscapeUntil = performance.now() + ESCAPE_CODE_TIMEOUT;
      return this.#keyboard(suffix);
    }
    this.#partial = this.#prefix(suffix, previous);
    this.#schedule(this.#partial);
  }

  #schedule({ text, until }: Prefix): void {
    // A split reply must not extend the Escape window of a key it interrupted.
    const next = this.#interrupted && text !== escape ? Math.min(this.#interrupted.until, until) : until;
    this.#timer = setTimeout(() => this.#releaseDue(next), Math.max(0, next - performance.now()));
  }

  #releaseDue(now: number): void {
    if (!this.#partial) return;
    const { text, until } = this.#partial;
    const interrupted = this.#interrupted;
    if (until <= now) {
      this.#partial = undefined;
      this.#interrupted = undefined;
      const incompleteColor = text.startsWith("\x1b]") && text.includes(";");
      this.#writeInput((interrupted?.text ?? "") + (incompleteColor ? "" : text));
      this.#waiters.forEach((check) => check());
    } else if (interrupted && text !== escape && interrupted.until <= now) {
      this.#interrupted = undefined;
      this.#writeInput(interrupted.text);
      this.#schedule(this.#partial);
    }
  }

  #writeInput(keypressInput: string, forwardInput = this.rawInput): void {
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
    } else if (!this.#pendingKeypressInput && (keypressInput === escape || keypressInput === escape + escape)) {
      // Escape already waited for its deadline. Don't start readline's timer again.
      this.#keypressInput.emit("keypress", undefined, { sequence: keypressInput, name: "escape", ctrl: false, meta: true, shift: false });
    } else {
      this.#pendingKeypressInput += keypressInput;
      this.#keypressInput.write(keypressInput);
    }
  }
}
