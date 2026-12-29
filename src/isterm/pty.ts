// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { EventEmitter } from "node:events";
import process from "node:process";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { Unicode11Addon } from "@xterm/addon-unicode11";

import pty from "node-pty";
import type { IPty, IEvent } from "node-pty";
import { Shell, userZdotdir, zdotdir } from "../utils/shell.js";
import { IsTermOscPs, IstermOscPt, IstermPromptStart, IstermPromptEnd } from "../utils/ansi.js";
import xterm from "@xterm/headless";
import type { IBuffer, IBufferCell } from "@xterm/xterm";

interface ICellData extends IBufferCell {
  extended: { underlineStyle: number };
  hasExtendedAttrs(): number;
}
import { CommandManager, CommandState } from "./commandManager.js";
import log from "../utils/log.js";
import { gitBashPath } from "../utils/shell.js";
import * as ansi from "../utils/ansi.js";
import { Command } from "commander";
import which from "which";
import { shellResourcesPath } from "../utils/constants.js";
import { endTiming, startTiming } from "../utils/performance.js";

export const trueColorSequence = (layer: 38 | 48, color: number): string => {
  const red = (color >> 16) & 0xff;
  const green = (color >> 8) & 0xff;
  const blue = color & 0xff;
  return `\x1b[${layer};2;${red};${green};${blue}m`;
};

const ISTermOnDataEvent = "data";
const ISTermOnBufferChangeEvent = "bufferChange";
const terminalColorSelectors = [10, 11, 12] as const;
type BufferType = "active" | "normal";
type TerminalColorSelector = (typeof terminalColorSelectors)[number];

const TERMINAL_COLOR_QUERY_TIMEOUT = 5_000;
const MAX_PENDING_COLOR_QUERIES = 64;

// Host terminals may ignore a query entirely. Scope the reply matching window
// and retain only a bounded number of outstanding requests per selector.
export class PendingTerminalColorQueries {
  readonly #pending = new Map<number, number[]>();

  record(selector: TerminalColorSelector, now = performance.now()): void {
    const pending = this.#unexpired(selector, now);
    pending.push(now + TERMINAL_COLOR_QUERY_TIMEOUT);
    if (pending.length > MAX_PENDING_COLOR_QUERIES) pending.shift();
    this.#pending.set(selector, pending);
  }

  hasPending(now = performance.now()): boolean {
    return terminalColorSelectors.some((selector) => this.#unexpired(selector, now).length > 0);
  }

  consume(selector: number, now = performance.now()): boolean {
    const pending = this.#unexpired(selector, now);
    if (pending.length === 0) return false;
    pending.shift();
    if (pending.length === 0) this.#pending.delete(selector);
    return true;
  }

  #unexpired(selector: number, now: number): number[] {
    const pending = this.#pending.get(selector) ?? [];
    while (pending.length > 0 && pending[0] <= now) pending.shift();
    if (pending.length === 0) this.#pending.delete(selector);
    return pending;
  }
}

export const getTerminalColorQuerySelectors = (initialSelector: TerminalColorSelector, data: string): TerminalColorSelector[] => {
  const querySelectors: TerminalColorSelector[] = [];
  for (const [offset, parameter] of data.split(";").entries()) {
    const selector = initialSelector + offset;
    if (selector > 12) break;
    if (parameter === "?") querySelectors.push(selector as TerminalColorSelector);
  }
  return querySelectors;
};

type ISTermOptions = {
  env?: { [key: string]: string | undefined };
  rows: number;
  cols: number;
  shell: Shell;
  shellArgs?: string[];
  underTest: boolean;
  login: boolean;
};

export type ISTermPatch = {
  startX: number;
  length: number;
  data: string;
};

export class ISTerm implements IPty {
  readonly pid: number;
  cols: number;
  rows: number;
  readonly process: string;
  readonly handleFlowControl = false;
  readonly onData: IEvent<string>;
  readonly onBufferChange: IEvent<"normal" | "alternate">;
  readonly onExit: IEvent<{ exitCode: number; signal?: number }>;
  shellBuffer?: string;
  cwd: string = "";
  cursorHidden: boolean = false;
  cursorShift: number = 0;

  readonly #pty: IPty;
  readonly #ptyEmitter: EventEmitter;
  readonly #term: xterm.Terminal;
  readonly #commandManager: CommandManager;
  readonly #shell: Shell;
  #pendingData: string[] = [];
  #pendingCursorPositionReports = 0;
  readonly #pendingTerminalColorReports = new PendingTerminalColorQueries();

  constructor({ shell, cols, rows, env, shellTarget, shellArgs, underTest, login }: ISTermOptions & { shellTarget: string }) {
    this.#pty = pty.spawn(shellTarget, shellArgs ?? [], {
      name: "xterm-256color",
      cols,
      rows,
      cwd: process.cwd(),
      env: { ...convertToPtyEnv(shell, underTest, login), ...env },
      useConpty: true,
      useConptyDll: true,
    });
    this.pid = this.#pty.pid;
    this.cols = this.#pty.cols;
    this.rows = this.#pty.rows;
    this.process = this.#pty.process;

    const unicode11Addon = new Unicode11Addon();
    this.#term = new xterm.Terminal({ allowProposedApi: true, rows, cols });
    this.#term.loadAddon(unicode11Addon);
    this.#term.unicode.activeVersion = "11";
    this.#term.parser.registerCsiHandler({ final: "n" }, (params) => {
      if (params.at(0) === 6) this.#pendingCursorPositionReports += 1;
      return false;
    });
    this.#term.parser.registerCsiHandler({ prefix: "?", final: "n" }, (params) => {
      if (params.at(0) === 6) this.#pendingCursorPositionReports += 1;
      return false;
    });
    for (const selector of terminalColorSelectors) {
      this.#term.parser.registerOscHandler(selector, (data) => {
        for (const querySelector of getTerminalColorQuerySelectors(selector, data)) {
          this.#pendingTerminalColorReports.record(querySelector);
        }
        return false;
      });
    }

    this.#ptyEmitter = new EventEmitter();
    this.#term.parser.registerOscHandler(IsTermOscPs, (data) => this._handleIsSequence(data));
    this.#commandManager = new CommandManager(this.#term, shell);
    this.#shell = shell;
    this.#term.buffer.onBufferChange((buffer) => this.#ptyEmitter.emit(ISTermOnBufferChangeEvent, buffer.type));

    this.#pty.onData((data) => {
      const parseTiming = startTiming();
      const cursorY = this.#term.buffer.active.cursorY;
      this.#term.write(data, () => {
        if (data.includes(ansi.cursorHide)) {
          this.cursorHidden = true;
        }
        if (data.includes(ansi.cursorShow)) {
          this.cursorHidden = false;
        }
        const newCursorY = this.#term.buffer.active.cursorY;
        this.cursorShift = newCursorY > cursorY ? newCursorY - cursorY : 0;
        log.debug({ msg: "parsing data", data, bytes: Uint8Array.from([...data].map((c) => c.charCodeAt(0))) });
        try {
          this.#commandManager.termSync();
          if (this.#ptyEmitter.listenerCount(ISTermOnDataEvent) === 0) {
            this.#pendingData.push(data);
          } else {
            this.#ptyEmitter.emit(ISTermOnDataEvent, data);
          }
        } finally {
          endTiming("pty.parseData", parseTiming);
        }
      });
    });

    this.onData = (listener) => {
      this.#ptyEmitter.on(ISTermOnDataEvent, listener);
      this.#pendingData.forEach((data) => this.#ptyEmitter.emit(ISTermOnDataEvent, data));
      this.#pendingData.length = 0;
      return {
        dispose: () => this.#ptyEmitter.removeListener(ISTermOnDataEvent, listener),
      };
    };
    this.onBufferChange = (listener) => {
      this.#ptyEmitter.on(ISTermOnBufferChangeEvent, listener);
      return {
        dispose: () => this.#ptyEmitter.removeListener(ISTermOnBufferChangeEvent, listener),
      };
    };
    this.onExit = this.#pty.onExit;
  }

  on(event: "data", listener: (data: string) => void): void;
  on(event: "exit", listener: (exitCode: number, signal?: number | undefined) => void): void;
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  on(_event: unknown, _listener: unknown): void {
    throw new Error("Method not implemented as deprecated in node-pty.");
  }

  private _deserializeIsMessage(message: string): string {
    return message.replaceAll(/\\(\\|x([0-9a-f]{2}))/gi, (_match: string, op: string, hex?: string) => (hex ? String.fromCharCode(parseInt(hex, 16)) : op));
  }

  private _sanitizedCwd(cwd: string): string {
    if (cwd.match(/^['"].*['"]$/)) {
      cwd = cwd.substring(1, cwd.length - 1);
    }
    // Convert a drive prefix to windows style when using Git Bash
    if (os.platform() === "win32" && this.#shell == Shell.Bash && cwd && cwd.match(/^\/[A-z]{1}\//)) {
      cwd = `${cwd[1]}:\\` + cwd.substring(3, cwd.length);
    }
    // Make the drive letter uppercase on Windows (see vscode #9448)
    if (os.platform() === "win32" && cwd && cwd[1] === ":") {
      return cwd[0].toUpperCase() + cwd.substring(1);
    }
    return cwd;
  }

  private _handleIsSequence(data: string): boolean {
    const argsIndex = data.indexOf(";");
    const sequence = argsIndex === -1 ? data : data.substring(0, argsIndex);
    switch (sequence) {
      case IstermOscPt.PromptStarted:
        this.#commandManager.handlePromptStart();
        break;
      case IstermOscPt.PromptEnded:
        this.#commandManager.handlePromptEnd();
        break;
      case IstermOscPt.CurrentWorkingDirectory: {
        const cwd = data.split(";").at(1);
        if (cwd != null) {
          this.cwd = path.resolve(this._sanitizedCwd(this._deserializeIsMessage(cwd)));
        }
        break;
      }
      default:
        return false;
    }
    return true;
  }

  noop() {
    this.#ptyEmitter.emit(ISTermOnDataEvent, "");
  }

  resize(columns: number, rows: number) {
    this.cols = columns;
    this.rows = rows;
    this.#pty.resize(columns, rows);
    this.#term.resize(columns, rows);
  }

  clear() {
    this.#term.reset();
    this.#pty.clear();
  }

  kill(signal?: string) {
    this.#pty.kill(signal);
  }

  pause(): void {
    this.#pty.pause();
  }

  resume(): void {
    this.#pty.resume();
  }

  write(data: string): void {
    log.debug({ msg: "reading data", data, bytes: Uint8Array.from([...data].map((c) => c.charCodeAt(0))) });
    this.#pty.write(data);
  }

  getCommandState(): CommandState {
    return this.#commandManager.getState();
  }

  getCommandStateVersion(): number {
    return this.#commandManager.getStateVersion();
  }

  consumeCursorPositionQuery(): boolean {
    if (this.#pendingCursorPositionReports === 0) return false;
    this.#pendingCursorPositionReports -= 1;
    return true;
  }

  hasPendingTerminalColorQuery(): boolean {
    return this.#pendingTerminalColorReports.hasPending();
  }

  consumeTerminalColorQuery(selector: number): boolean {
    return this.#pendingTerminalColorReports.consume(selector);
  }

  isAlternateBuffer(): boolean {
    return this.#term.buffer.active.type === "alternate";
  }

  getCursorState(bufferType: BufferType = "active") {
    const buffer = bufferType === "normal" ? this.#term.buffer.normal : this.#term.buffer.active;
    return {
      onLastLine: buffer.cursorY >= this.#term.rows - 2,
      remainingLines: Math.max(this.#term.rows - 2 - buffer.cursorY, 0),
      cursorX: buffer.cursorX,
      cursorY: buffer.cursorY,
      hidden: this.cursorHidden,
      shift: this.cursorShift,
    };
  }

  private _sameAccent(baseCell: ICellData | undefined, targetCell: ICellData | undefined) {
    return (
      baseCell?.isBold() == targetCell?.isBold() &&
      baseCell?.isItalic() == targetCell?.isItalic() &&
      baseCell?.isUnderline() == targetCell?.isUnderline() &&
      baseCell?.extended.underlineStyle == targetCell?.extended.underlineStyle &&
      baseCell?.hasExtendedAttrs() == targetCell?.hasExtendedAttrs() &&
      baseCell?.isInverse() == targetCell?.isInverse() &&
      baseCell?.isBlink() == targetCell?.isBlink() &&
      baseCell?.isInvisible() == targetCell?.isInvisible() &&
      baseCell?.isDim() == targetCell?.isDim() &&
      baseCell?.isStrikethrough() == targetCell?.isStrikethrough()
    );
  }

  private _getAnsiAccents(cell: ICellData | undefined): string {
    if (cell == null) return "";
    let underlineAnsi = "";
    if (cell.isUnderline()) {
      if (cell.hasExtendedAttrs() && cell.extended.underlineStyle) {
        underlineAnsi = `\x1b[4:${cell.extended.underlineStyle}m`;
      } else {
        underlineAnsi = "\x1b[4m";
      }
    }
    const boldAnsi = cell.isBold() ? "\x1b[1m" : "";
    const dimAnsi = cell.isDim() ? "\x1b[2m" : "";
    const italicAnsi = cell.isItalic() ? "\x1b[3m" : "";
    const blinkAnsi = cell.isBlink() ? "\x1b[5m" : "";
    const inverseAnsi = cell.isInverse() ? "\x1b[7m" : "";
    const invisibleAnsi = cell.isInvisible() ? "\x1b[8m" : "";
    const strikethroughAnsi = cell.isStrikethrough() ? "\x1b[9m" : "";

    return boldAnsi + italicAnsi + underlineAnsi + inverseAnsi + dimAnsi + blinkAnsi + invisibleAnsi + strikethroughAnsi;
  }

  private _sameColor(baseCell: ICellData | undefined, targetCell: ICellData | undefined) {
    return (
      baseCell?.getBgColorMode() == targetCell?.getBgColorMode() &&
      baseCell?.getBgColor() == targetCell?.getBgColor() &&
      baseCell?.getFgColorMode() == targetCell?.getFgColorMode() &&
      baseCell?.getFgColor() == targetCell?.getFgColor()
    );
  }

  private _getAnsiColors(cell: ICellData | undefined): string {
    if (cell == null) return "";
    let bgAnsi = "";
    if (cell.isBgDefault()) {
      bgAnsi = "\x1b[49m";
    } else if (cell.isBgPalette()) {
      bgAnsi = `\x1b[48;5;${cell.getBgColor()}m`;
    } else {
      bgAnsi = trueColorSequence(48, cell.getBgColor());
    }

    let fgAnsi = "";
    if (cell.isFgDefault()) {
      fgAnsi = "\x1b[39m";
    } else if (cell.isFgPalette()) {
      fgAnsi = `\x1b[38;5;${cell.getFgColor()}m`;
    } else {
      fgAnsi = trueColorSequence(38, cell.getFgColor());
    }
    return bgAnsi + fgAnsi;
  }

  private _getBuffer(bufferType: BufferType): IBuffer {
    return bufferType === "normal" ? this.#term.buffer.normal : this.#term.buffer.active;
  }

  private _getLinePatch(buffer: IBuffer, y: number, patch?: ISTermPatch): string {
    const viewportStart = buffer.baseY;
    const viewportEnd = buffer.baseY + this.#term.rows - 1;
    if (y < viewportStart || y > viewportEnd) return "";

    const line = buffer.getLine(y);
    if (line == null) return "";

    const hasPatch = patch != null;
    const ansiPrePatch = [ansi.resetColor, ansi.resetLine];
    const ansiPostPatch = hasPatch ? [ansi.resetColor] : [];
    let prevCell: ICellData | undefined;
    let ansiLine = ansiPrePatch;
    const patchStartX = patch?.startX ?? 0;
    const patchEndX = patchStartX + (patch?.length ?? 0);

    for (let x = 0; x < line.length; x++) {
      if (hasPatch && x >= patchStartX && x < patchEndX) {
        prevCell = undefined;
        ansiLine = ansiPostPatch;
        continue;
      }

      const cell = line.getCell(x) as unknown as ICellData | undefined;
      const chars = cell?.getChars() ?? "";
      const sameColor = this._sameColor(prevCell, cell);
      const sameAccents = this._sameAccent(prevCell, cell);
      if (!sameColor || !sameAccents) ansiLine.push(ansi.resetColor);
      if (!sameColor) ansiLine.push(this._getAnsiColors(cell));
      if (!sameAccents) ansiLine.push(this._getAnsiAccents(cell));
      const isWide = prevCell?.getWidth() == 2 && cell?.getWidth() == 0;
      ansiLine.push(chars == "" ? (isWide ? "" : ansi.cursorForward()) : chars);
      prevCell = cell;
    }
    return [ansiPrePatch.join(""), patch?.data ?? "", ansiPostPatch.join("")].join("");
  }

  clearCommand() {
    this.#commandManager.clearActiveCommand();
  }

  getViewportPatch(bufferType: BufferType = "active"): string {
    const buffer = this._getBuffer(bufferType);
    const lines = [];
    for (let row = 0; row < this.#term.rows; row++) {
      lines.push(ansi.cursorTo({ x: 1, y: row + 1 }) + this._getLinePatch(buffer, buffer.baseY + row));
    }
    return lines.join("");
  }

  getPatch(height: number, patches: ISTermPatch[], direction: "below" | "above", bufferType: BufferType = "active"): string {
    const patchTiming = startTiming();
    try {
      const buffer = this._getBuffer(bufferType);
      const currentCursorPosition = buffer.cursorY + buffer.baseY;

      const lines: string[] = [];
      if (direction == "above") {
        const startCursorPosition = currentCursorPosition - 1;
        const endCursorPosition = currentCursorPosition - 1 - height;
        let patchIdx = patches.length - 1;
        for (let y = startCursorPosition; y > endCursorPosition; y--) {
          const patch = patches[patchIdx];
          lines.push(this._getLinePatch(buffer, y, patch));
          patchIdx--;
        }
      } else {
        const startCursorPosition = currentCursorPosition + 1;
        const endCursorPosition = currentCursorPosition + 1 + height;
        let patchIdx = 0;
        for (let y = startCursorPosition; y < endCursorPosition; y++) {
          const patch = patches[patchIdx];
          lines.push(this._getLinePatch(buffer, y, patch));
          patchIdx++;
        }
      }

      return (direction == "above" ? lines.reverse() : lines).join(ansi.cursorNextLine);
    } finally {
      endTiming("pty.getPatch", patchTiming);
    }
  }
}

export const spawn = async (program: Command, options: ISTermOptions): Promise<ISTerm> => {
  const { shellTarget, shellArgs } = await convertToPtyTarget(options.shell, options.underTest, options.login);
  if (!(await shellExists(shellTarget))) {
    program.error(`shell not found on PATH: ${shellTarget}`, { exitCode: 1 });
  }
  return new ISTerm({ ...options, shellTarget, shellArgs });
};

const shellExists = async (shellTarget: string): Promise<boolean> => {
  const fileExists = fs.existsSync(shellTarget);
  const fileOnPath = await which(shellTarget, { nothrow: true });
  return fileExists || fileOnPath != null;
};

const convertToPtyTarget = async (shell: Shell, underTest: boolean, login: boolean) => {
  const platform = os.platform();
  const shellTarget = shell == Shell.Bash && platform == "win32" ? await gitBashPath() : platform == "win32" ? `${shell}.exe` : shell;
  let shellArgs: string[] = [];

  switch (shell) {
    case Shell.Bash:
      shellArgs = ["--init-file", path.join(shellResourcesPath, "shellIntegration.bash")];
      break;
    case Shell.Powershell:
    case Shell.Pwsh:
      shellArgs = ["-noexit", "-command", `try { . "${path.join(shellResourcesPath, "shellIntegration.ps1")}" } catch {}`];
      break;
    case Shell.Fish:
      shellArgs =
        platform == "win32"
          ? ["--init-command", `. "$(cygpath -u '${path.join(shellResourcesPath, "shellIntegration.fish")}')"`]
          : ["--init-command", `. ${path.join(shellResourcesPath, "shellIntegration.fish").replace(/(\s+)/g, "\\$1")}`];
      break;
    case Shell.Xonsh: {
      const sharedConfig = os.platform() == "win32" ? path.join("C:\\ProgramData", "xonsh", "xonshrc") : path.join("etc", "xonsh", "xonshrc");
      const userConfigs = [
        path.join(os.homedir(), ".xonshrc"),
        path.join(os.homedir(), ".config", "xonsh", "rc.xsh"),
        path.join(os.homedir(), ".config", "xonsh", "rc.d"),
      ];
      const configs = [sharedConfig, ...userConfigs].filter((config) => fs.existsSync(config));
      shellArgs = ["--rc", ...configs, path.join(shellResourcesPath, "shellIntegration.xsh")];
      break;
    }
    case Shell.Nushell:
      shellArgs = ["-e", `source \`${path.join(shellResourcesPath, "shellIntegration.nu")}\``];
      if (underTest) shellArgs.push("-n");
      break;
  }

  if (login) {
    switch (shell) {
      case Shell.Powershell:
      case Shell.Pwsh:
        shellArgs.unshift("-login");
        break;
      case Shell.Zsh:
      case Shell.Fish:
      case Shell.Xonsh:
      case Shell.Nushell:
        shellArgs.unshift("--login");
        break;
    }
  }

  return { shellTarget, shellArgs };
};

const convertToPtyEnv = (shell: Shell, underTest: boolean, login: boolean) => {
  const env: Record<string, string> = {
    ...process.env,
    ISTERM: "1",
  };
  if (underTest) env.ISTERM_TESTING = "1";
  if (login) env.ISTERM_LOGIN = "1";

  switch (shell) {
    case Shell.Cmd: {
      if (underTest) {
        return { ...env, PROMPT: `${IstermPromptStart}$G ${IstermPromptEnd}` };
      }
      const prompt = process.env.PROMPT ? process.env.PROMPT : "$P$G";
      return { ...env, PROMPT: `${IstermPromptStart}${prompt}${IstermPromptEnd}` };
    }
    case Shell.Zsh: {
      return { ...env, ZDOTDIR: zdotdir, USER_ZDOTDIR: userZdotdir };
    }
  }

  return env;
};
