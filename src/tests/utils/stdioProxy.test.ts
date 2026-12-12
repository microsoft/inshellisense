// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { setTimeout as delay } from "node:timers/promises";
import { jest } from "@jest/globals";

import { disableWin32InputMode, enableWin32InputMode, index } from "../../utils/ansi.js";
import { StdioProxy } from "../../ui/stdioProxy.js";

const createRouter = () => {
  const responses: string[] = [];
  const keypresses: string[] = [];
  const toggles: boolean[] = [];
  const proxy = new StdioProxy({
    writeToPty: (data) => responses.push(data),
    onWin32InputMode: (enabled) => toggles.push(enabled),
  });
  proxy.onKeypress((_value, key) => keypresses.push(key.sequence));
  return { keypresses, proxy, responses, toggles };
};

// Readline captures native timers, which Jest's fake timers cannot advance.
test("emits a standalone Escape after the shortened timeout", async () => {
  const { keypresses, proxy } = createRouter();
  try {
    proxy.handleInput("\u001B");
    expect(keypresses).toEqual([]);

    await delay(100);
    expect(keypresses).toEqual(["\u001B"]);

    proxy.handleInput("a");
    expect(keypresses).toEqual(["\u001B", "a"]);
  } finally {
    proxy.dispose();
  }
});

test.each([
  ["an arrow key", "[A"],
  ["an Alt combination", "a"],
])("preserves %s completed within the Escape timeout", async (_name, suffix) => {
  const { keypresses, proxy } = createRouter();
  try {
    proxy.handleInput("\u001B");
    await delay(25);
    expect(keypresses).toEqual([]);

    proxy.handleInput(suffix);
    expect(keypresses).toEqual([`\u001B${suffix}`]);

    await delay(100);
    expect(keypresses).toEqual([`\u001B${suffix}`]);
  } finally {
    proxy.dispose();
  }
});

test("forwards raw Escape immediately without creating a keypress", () => {
  const { keypresses, proxy } = createRouter();
  const forwarded: string[] = [];

  proxy.handleInput("\u001B", () => (data) => forwarded.push(data));

  expect(forwarded).toEqual(["\u001B"]);
  expect(keypresses).toEqual([]);
  proxy.dispose();
});

test("transfers an incomplete key to the raw route without a delayed duplicate", async () => {
  const { keypresses, proxy } = createRouter();
  const forwarded: string[] = [];
  try {
    proxy.handleInput("a\u001B");
    proxy.handleInput("[A", () => (data) => forwarded.push(data));
    await delay(100);
    proxy.handleInput("\u001B[D");

    expect(forwarded).toEqual(["\u001B[A"]);
    expect(keypresses).toEqual(["a", "\u001B[D"]);
  } finally {
    proxy.dispose();
  }
});

test("keeps cursor reports separate from raw input across chunks", () => {
  const { keypresses, proxy, responses } = createRouter();
  const forwarded: string[] = [];
  const forward = (data: string) => forwarded.push(data);

  proxy.expectResponse(6);
  proxy.handleInput("a\u001B[2;", () => forward);
  proxy.handleInput("7Rb", () => forward);

  expect(forwarded).toEqual(["a", "b"]);
  expect(responses).toEqual(["\u001B[2;7R"]);
  expect(keypresses).toEqual([]);
  proxy.dispose();
});

test("preserves split UTF-8 input on the raw route", () => {
  const { keypresses, proxy } = createRouter();
  const forwarded: string[] = [];
  const input = Buffer.from("\u{1F680}");
  const forward = (data: string) => forwarded.push(data);

  proxy.handleInput(input.subarray(0, 2), () => forward);
  proxy.handleInput(input.subarray(2), () => forward);

  expect(forwarded).toEqual(["\u{1F680}"]);
  expect(keypresses).toEqual([]);
  proxy.dispose();
});

test("consumes cursor-position reports without creating keypresses", () => {
  const { keypresses, responses, proxy } = createRouter();

  proxy.expectResponse(6);
  proxy.handleInput(Buffer.from("\u001B[2;7R"));

  expect(responses).toEqual(["\u001B[2;7R"]);
  expect(keypresses).toEqual([]);
});

test("handles cursor-position reports split across chunks", () => {
  const { keypresses, responses, proxy } = createRouter();

  proxy.expectResponse(6);
  proxy.handleInput(Buffer.from("\u001B[2;"));
  proxy.handleInput(Buffer.from("7R"));

  expect(responses).toEqual(["\u001B[2;7R"]);
  expect(keypresses).toEqual([]);
});

test("consumes private cursor-position reports", () => {
  const { keypresses, responses, proxy } = createRouter();

  proxy.expectResponse("?6");
  proxy.handleInput(Buffer.from("\u001B[?2;7R"));

  expect(responses).toEqual(["\u001B[?2;7R"]);
  expect(keypresses).toEqual([]);
});

test("keeps regular CSI key sequences in readline", () => {
  const { keypresses, responses, proxy } = createRouter();

  proxy.handleInput(Buffer.from("\u001B[A"));

  expect(responses).toEqual([]);
  expect(keypresses).toEqual(["\u001B[A"]);
});

test.each(["raw", "keypress"])("keeps split reports in order with adjacent %s input", (route) => {
  for (const [selector, report] of [
    [6, "\x1b[2;7R"],
    [10, "\x1b]10;rgb:ffff/ffff/ffff\x07"],
    [11, "\x1b]11;rgb:0000/0000/0000\x1b\\"],
  ] as const) {
    for (let split = 1; split < report.length; split++) {
      const routed: string[] = [];
      const proxy = new StdioProxy({ writeToPty: (data) => routed.push(`report:${data}`) });
      proxy.onKeypress((_value, key) => routed.push(`key:${key.sequence}`));
      const forward = route === "raw" ? (data: string) => routed.push(`raw:${data}`) : undefined;
      proxy.expectResponse(selector);
      proxy.handleInput("a" + report.slice(0, split), () => forward);
      proxy.handleInput(report.slice(split) + "b" + report, () => forward);
      expect(routed).toEqual([`${forward ? "raw" : "key"}:a`, `report:${report}`, `${forward ? "raw" : "key"}:b`]);
      proxy.dispose();
    }
  }
});

test.each([false, true])("releases Escape once on the current route (raw: %s)", (rawAtExpiry) => {
  jest.useFakeTimers();
  const { proxy, keypresses } = createRouter();
  try {
    const raw: string[] = [];
    let active = !rawAtExpiry;
    const route = () => (active ? (data: string) => raw.push(data) : undefined);
    proxy.expectResponse(11);
    proxy.handleInput("\x1b", route);
    active = rawAtExpiry;
    jest.advanceTimersByTime(65);
    proxy.handleInput("a", route);
    expect(raw).toEqual(active ? ["\x1b", "a"] : []);
    expect(keypresses).toEqual(active ? [] : ["\x1b", "a"]);
  } finally {
    proxy.dispose();
    jest.useRealTimers();
  }
});

test.each([true, false])("a report does not split a pending arrow key on entering the raw route (query first: %s)", (queryFirst) => {
  const { proxy, keypresses, responses } = createRouter();
  const raw: string[] = [];
  if (queryFirst) proxy.expectResponse(6);
  proxy.handleInput("a\x1b");
  if (!queryFirst) proxy.expectResponse(6);
  proxy.handleInput("\x1b[2;7R[A", () => (data) => raw.push(data));
  expect(raw).toEqual(["\x1b[A"]);
  expect(keypresses).toEqual(["a"]);
  expect(responses).toEqual(["\x1b[2;7R"]);
  proxy.dispose();
});

test("a report arriving during the Escape window does not restart the keyboard deadline", () => {
  jest.useFakeTimers();
  const { proxy, keypresses, responses } = createRouter();
  try {
    proxy.expectResponse(6);
    proxy.handleInput("\x1b");
    jest.advanceTimersByTime(35);
    proxy.handleInput("\x1b[2;7R");
    jest.advanceTimersByTime(30);
    proxy.handleInput("a");
    expect(keypresses).toEqual(["\x1b", "a"]);
    expect(responses).toEqual(["\x1b[2;7R"]);
  } finally {
    proxy.dispose();
    jest.useRealTimers();
  }
});

test("an older partial keyboard sequence sees Escape before the next key", () => {
  jest.useFakeTimers();
  const { proxy, keypresses } = createRouter();
  try {
    proxy.expectResponse(11);
    proxy.handleInput("\x1bO");
    proxy.handleInput("\x1b");
    jest.advanceTimersByTime(80);
    proxy.handleInput("a");
    expect(keypresses).toEqual(["\x1bO\x1b", "a"]);
  } finally {
    proxy.dispose();
    jest.useRealTimers();
  }
});

test("pasted reports and keys stay literal even across split paste markers", () => {
  const wire: string[] = [];
  const proxy = new StdioProxy({ writeToPty: (data) => wire.push(data) });
  const report = "\x1b]11;rgb:0/0/0\x07";
  const paste = `\x1b[200~hello${report}\x1b[A\t\x1b[201~`;
  proxy.onKeypress((_value, key) => wire.push(key.sequence));
  proxy.expectResponse(11);
  for (const byte of paste) proxy.handleInput(byte);
  proxy.handleInput(report);
  expect(wire.join("")).toBe(paste + report);
  expect(wire).not.toContain("\x1b[A"); // sent as literal paste bytes, not a decoded arrow key
  proxy.dispose();
});

test("a stale fragmented reply cannot consume a request issued after its first byte", () => {
  jest.useFakeTimers();
  const { proxy, responses } = createRouter();
  try {
    proxy.expectResponse(11);
    jest.advanceTimersByTime(1150);
    proxy.handleInput("\x1b]11;rgb:1111/");
    jest.advanceTimersByTime(270);
    proxy.expectResponse(11);
    proxy.handleInput("1111/1111\x07\x1b]11;rgb:2222/2222/2222\x07");
    expect(responses).toEqual(["\x1b]11;rgb:2222/2222/2222\x07"]);
  } finally {
    proxy.dispose();
    jest.useRealTimers();
  }
});

test("an expired normal report cannot consume a private request, including a slow split DECXCPR", async () => {
  jest.useFakeTimers();
  const { proxy, responses, keypresses } = createRouter();
  try {
    proxy.expectResponse(6);
    jest.advanceTimersByTime(650);
    proxy.expectResponse("?6");
    jest.advanceTimersByTime(470);
    proxy.handleInput("\x1b[2;7R\x1b[?24;");
    jest.advanceTimersByTime(600);
    proxy.handleInput("65;1R");
    await proxy.waitForResponses();
    expect(responses).toEqual(["\x1b[?24;65;1R"]);
    expect(keypresses).toEqual([]);
  } finally {
    proxy.dispose();
    jest.useRealTimers();
  }
});

test.each(["\x1b[?6n", "\x1b]11;?\x07", "\x1b]10;#010203;?\x1b\\"])("keeps outgoing query %j intact across PTY chunks", (query) => {
  for (let split = 1; split < query.length; split++) {
    const { proxy } = createRouter();
    expect(proxy.handleOutput("before" + query.slice(0, split))).toBe("before");
    expect(proxy.handleOutput(query.slice(split) + "after")).toBe(query + "after");
    proxy.dispose();
  }
});

test.each(["\x1b[2;7R", "\x1b]11;rgb:0/0/0\x07"])("drops unrequested fragmented reports once recognizable: %j", (report) => {
  for (let split = 3; split < report.length; split++) {
    const { proxy, keypresses, responses } = createRouter();
    proxy.handleInput(report.slice(0, split));
    proxy.handleInput(report.slice(split) + "a");
    expect(keypresses).toEqual(["a"]);
    expect(responses).toEqual([]);
    proxy.dispose();
  }
});

test("repeated queries expire independently", () => {
  jest.useFakeTimers();
  const { proxy, responses } = createRouter();
  try {
    const report = "\x1b[2;7R";
    proxy.expectResponse(6);
    jest.advanceTimersByTime(700);
    proxy.expectResponse(6);
    jest.advanceTimersByTime(400);
    proxy.handleInput(report + report);
    expect(responses).toEqual([report]);
  } finally {
    proxy.dispose();
    jest.useRealTimers();
  }
});

test("exit drains a report that began before expiry for every waiter", async () => {
  jest.useFakeTimers();
  const { proxy, responses } = createRouter();
  try {
    const report = "\x1b]11;rgb:ffff/0000/aaaa\x07";
    proxy.expectResponse(11);
    jest.advanceTimersByTime(960);
    let finished = 0;
    const drain = () => proxy.waitForResponses().then(() => finished++);
    const drains = [drain(), drain()];
    proxy.handleInput(report.slice(0, 12));
    await jest.advanceTimersByTimeAsync(80);
    expect(finished).toBe(0);
    proxy.handleInput(report.slice(12) + report);
    await Promise.all(drains);
    expect(responses).toEqual([report]);
  } finally {
    proxy.dispose();
    jest.useRealTimers();
  }
});

test("captures outbound Win32 input mode toggles", () => {
  const { proxy, toggles } = createRouter();

  expect(proxy.handleOutput(`before${disableWin32InputMode}middle${enableWin32InputMode}after`)).toBe("beforemiddleafter");
  expect(toggles).toEqual([false, true]);
});

test("handles outbound Win32 input mode toggles split across chunks", () => {
  const { proxy, toggles } = createRouter();

  expect(proxy.handleOutput("\u001B[?90")).toBe("");
  expect(proxy.handleOutput("01houtput")).toBe("output");
  expect(toggles).toEqual([true]);
});

test("keeps unrelated outbound CSI sequences", () => {
  const { proxy, toggles } = createRouter();

  expect(proxy.handleOutput("\u001B[?25loutput")).toBe("\u001B[?25loutput");
  expect(toggles).toEqual([]);
});

test.each([
  ["kitty keyboard query", "\u001B[?u"],
  ["kitty keyboard set", "\u001B[=1;1u"],
  ["kitty keyboard reset", "\u001B[=0;1u"],
  ["kitty keyboard push", "\u001B[>1u"],
  ["kitty keyboard pop", "\u001B[<1u"],
  ["modify other keys", "\u001B[>4;2m"],
  ["modify other keys reset", "\u001B[>4m"],
])("strips outbound %s", (_name, sequence) => {
  const { proxy } = createRouter();

  expect(proxy.handleOutput(`before${sequence}after`)).toBe("beforeafter");
});

test("handles outbound keyboard protocol upgrades split across chunks", () => {
  const { proxy } = createRouter();

  expect(proxy.handleOutput("before\u001B[>4;")).toBe("before");
  expect(proxy.handleOutput("2mafter")).toBe("after");
});

test.each([
  ["restore cursor", "\u001B[u"],
  ["secondary device attributes", "\u001B[>c"],
  ["bracketed paste", "\u001B[?2004h"],
  ["alternate buffer", "\u001B[?1049h"],
  ["truecolor", "\u001B[38;2;219;177;49m"],
])("keeps outbound %s", (_name, sequence) => {
  const { proxy } = createRouter();

  expect(proxy.handleOutput(sequence)).toBe(sequence);
});

test("rewrites bare line feeds so the column survives newline auto-return", () => {
  const { proxy } = createRouter();

  expect(proxy.handleOutput("\u001B[H\u001B[2J\n\u001B[5C▄▀▀▄\n\u001B[5D▀▀▀▀▀▀")).toBe(`\u001B[H\u001B[2J${index}\u001B[5C▄▀▀▄${index}\u001B[5D▀▀▀▀▀▀`);
});

test("keeps carriage return line feed pairs intact", () => {
  const { proxy } = createRouter();

  expect(proxy.handleOutput("first\r\nsecond\r\n")).toBe("first\r\nsecond\r\n");
});

test("rewrites consecutive bare line feeds", () => {
  const { proxy } = createRouter();

  expect(proxy.handleOutput("\r\n\n\n line")).toBe(`\r\n${index}${index} line`);
});

test("rewrites a line feed split from its carriage return, which lands in the same column", () => {
  const { proxy } = createRouter();

  expect(proxy.handleOutput("first\r")).toBe("first\r");
  expect(proxy.handleOutput("\nsecond")).toBe(`${index}second`);
});
