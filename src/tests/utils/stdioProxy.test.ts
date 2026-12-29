// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { setTimeout as delay } from "node:timers/promises";

import { disableWin32InputMode, enableWin32InputMode, index } from "../../utils/ansi.js";
import { StdioProxy } from "../../ui/stdioProxy.js";

const createRouter = (hasPendingTerminalColorQuery = () => false) => {
  const responses: string[] = [];
  const colorResponses: Array<[number, string]> = [];
  const keypresses: string[] = [];
  const toggles: boolean[] = [];
  const proxy = new StdioProxy({
    onCursorPositionReport: (data) => responses.push(data),
    onTerminalColorReport: (selector, data) => colorResponses.push([selector, data]),
    hasPendingTerminalColorQuery,
    onWin32InputMode: (enabled) => toggles.push(enabled),
  });
  proxy.onKeypress((_value, key) => keypresses.push(key.sequence));
  return { colorResponses, keypresses, proxy, responses, toggles };
};

test("preserves the order of mixed terminal reports", () => {
  const routed: string[] = [];
  const proxy = new StdioProxy({
    onCursorPositionReport: (data) => routed.push(data),
    onTerminalColorReport: (_selector, data) => routed.push(data),
  });

  proxy.handleInput(Buffer.from("\u001B]11;rgb:2828/2828/2828\u001B\\\u001B[42;1R"));

  expect(routed).toEqual(["\u001B]11;rgb:2828/2828/2828\u001B\\", "\u001B[42;1R"]);
});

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

  proxy.handleInput("\u001B", (data) => forwarded.push(data));

  expect(forwarded).toEqual(["\u001B"]);
  expect(keypresses).toEqual([]);
  proxy.dispose();
});

test("transfers an incomplete key to the raw route without a delayed duplicate", async () => {
  const { keypresses, proxy } = createRouter();
  const forwarded: string[] = [];
  try {
    proxy.handleInput("a\u001B");
    proxy.handleInput("[A", (data) => forwarded.push(data));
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

  proxy.handleInput("a\u001B[2;", forward);
  proxy.handleInput("7Rb", forward);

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

  proxy.handleInput(input.subarray(0, 2), forward);
  proxy.handleInput(input.subarray(2), forward);

  expect(forwarded).toEqual(["\u{1F680}"]);
  expect(keypresses).toEqual([]);
  proxy.dispose();
});

test("consumes cursor-position reports without creating keypresses", () => {
  const { keypresses, responses, proxy } = createRouter();

  proxy.handleInput(Buffer.from("\u001B[2;7R"));

  expect(responses).toEqual(["\u001B[2;7R"]);
  expect(keypresses).toEqual([]);
});

test("handles cursor-position reports split across chunks", () => {
  const { keypresses, responses, proxy } = createRouter();

  proxy.handleInput(Buffer.from("\u001B[2;"));
  proxy.handleInput(Buffer.from("7R"));

  expect(responses).toEqual(["\u001B[2;7R"]);
  expect(keypresses).toEqual([]);
});

test("consumes private cursor-position reports", () => {
  const { keypresses, responses, proxy } = createRouter();

  proxy.handleInput(Buffer.from("\u001B[?2;7R"));

  expect(responses).toEqual(["\u001B[?2;7R"]);
  expect(keypresses).toEqual([]);
});

test("routes terminal color reports without creating keypresses", () => {
  const { colorResponses, keypresses, proxy } = createRouter();

  proxy.handleInput(Buffer.from("\u001B]11;rgb:2828/2828/2828\u001B\\"));
  proxy.handleInput(Buffer.from("\u001B]10;rgb:ffff/ffff/ffff\u0007"));

  expect(colorResponses).toEqual([
    [11, "\u001B]11;rgb:2828/2828/2828\u001B\\"],
    [10, "\u001B]10;rgb:ffff/ffff/ffff\u0007"],
  ]);
  expect(keypresses).toEqual([]);
});

test("handles terminal color reports split across chunks", () => {
  const { colorResponses, keypresses, proxy } = createRouter();

  proxy.handleInput(Buffer.from("\u001B]12;rgb:aaaa/"));
  proxy.handleInput(Buffer.from("bbbb/cccc\u001B"));
  proxy.handleInput(Buffer.from("\\"));

  expect(colorResponses).toEqual([[12, "\u001B]12;rgb:aaaa/bbbb/cccc\u001B\\"]]);
  expect(keypresses).toEqual([]);
});

test.each([
  ["\u001B]10;rgb:f/00/abc\u0007", 10],
  ["\u001B]11;rgb:FFFF/aBcD/1234\u001B\\", 11],
  ["\u001B]12;rgb:0/1/2\u001B\\", 12],
] as const)("handles every byte boundary in color report %j", (response, selector) => {
  const bytes = Buffer.from(response);
  for (let split = 1; split < bytes.length; split++) {
    for (const raw of [false, true]) {
      const { colorResponses, keypresses, proxy } = createRouter(() => true);
      const forwarded: string[] = [];
      const forward = raw ? (data: string) => forwarded.push(data) : undefined;
      try {
        proxy.handleInput(bytes.subarray(0, split), forward);
        proxy.handleInput(bytes.subarray(split), forward);

        expect({ split, raw, colorResponses, keypresses, forwarded }).toEqual({
          split,
          raw,
          colorResponses: [[selector, response]],
          keypresses: [],
          forwarded: [],
        });
      } finally {
        proxy.dispose();
      }
    }
  }
});

test("handles a color report received one byte at a time", () => {
  const { colorResponses, keypresses, proxy } = createRouter(() => true);
  const response = "\u001B]12;rgb:aaaa/bbbb/cccc\u001B\\";
  try {
    for (const byte of Buffer.from(response)) proxy.handleInput(Buffer.from([byte]));
    expect(colorResponses).toEqual([[12, response]]);
    expect(keypresses).toEqual([]);
  } finally {
    proxy.dispose();
  }
});

test("preserves the order of keys and mixed terminal replies", () => {
  const routed: string[] = [];
  const proxy = new StdioProxy({
    onCursorPositionReport: (data) => routed.push(data),
    onTerminalColorReport: (_selector, data) => routed.push(data),
  });
  proxy.onKeypress((_value, key) => routed.push(key.sequence));
  const color = "\u001B]11;rgb:2828/2828/2828\u001B\\";
  const cursor = "\u001B[42;1R";
  try {
    proxy.handleInput(`a${color}b${cursor}c`);
    expect(routed).toEqual(["a", color, "b", cursor, "c"]);
  } finally {
    proxy.dispose();
  }
});

test.each([false, true])("emits an earlier standalone Escape before a color reply (pending=%s)", async (hasPending) => {
  const routed: string[] = [];
  const proxy = new StdioProxy({
    hasPendingTerminalColorQuery: () => hasPending,
    onTerminalColorReport: (_selector, data) => routed.push(data),
  });
  proxy.onKeypress((_value, key) => routed.push(key.sequence));
  const response = "\u001B]11;rgb:0/1/2\u0007";
  try {
    proxy.handleInput("\u001B");
    proxy.handleInput(response);
    expect(routed).toEqual(["\u001B", response]);
    await delay(125);
    expect(routed).toEqual(["\u001B", response]);
  } finally {
    proxy.dispose();
  }
});

test("preserves raw input order, including an incomplete earlier readline key", () => {
  const routed: string[] = [];
  const proxy = new StdioProxy({
    onCursorPositionReport: (data) => routed.push(data),
    onTerminalColorReport: (_selector, data) => routed.push(data),
  });
  const color = "\u001B]11;rgb:2828/2828/2828\u001B\\";
  const cursor = "\u001B[42;1R";
  try {
    proxy.handleInput("\u001B");
    proxy.handleInput(`[A${color}b${cursor}c`, (data) => routed.push(data));
    expect(routed).toEqual(["\u001B[A", color, "b", cursor, "c"]);
  } finally {
    proxy.dispose();
  }
});

test("does not delay Alt+] when no color query is pending", () => {
  const { colorResponses, keypresses, proxy } = createRouter();
  const forwarded: string[] = [];
  try {
    proxy.handleInput("\u001B]");
    proxy.handleInput("\u001B]", (data) => forwarded.push(data));
    expect(keypresses).toEqual(["\u001B]"]);
    expect(forwarded).toEqual(["\u001B]"]);
    expect(colorResponses).toEqual([]);
  } finally {
    proxy.dispose();
  }
});

test("releases ambiguous Alt+] after the report prefix timeout", async () => {
  const { colorResponses, keypresses, proxy } = createRouter(() => true);
  try {
    proxy.handleInput("\u001B]");
    expect(keypresses).toEqual([]);
    await delay(125);
    expect(keypresses).toEqual(["\u001B]"]);
    proxy.handleInput("a");
    expect(keypresses).toEqual(["\u001B]", "a"]);
    expect(colorResponses).toEqual([]);
  } finally {
    proxy.dispose();
  }
});

test("releases standalone Escape while an unsupported color query is pending", async () => {
  const { colorResponses, keypresses, proxy } = createRouter(() => true);
  const forwarded: string[] = [];
  try {
    proxy.handleInput("\u001B");
    await delay(150);
    expect(keypresses).toEqual(["\u001B"]);

    proxy.handleInput("\u001B", (data) => forwarded.push(data));
    expect(forwarded).toEqual([]);
    await delay(125);
    expect(forwarded).toEqual(["\u001B"]);
    expect(colorResponses).toEqual([]);
  } finally {
    proxy.dispose();
  }
});

test("an expired ambiguous Escape has the same keypress shape as readline's Escape", async () => {
  const ordinary = new StdioProxy();
  const pending = new StdioProxy({ hasPendingTerminalColorQuery: () => true });
  const ordinaryKeys: unknown[] = [];
  const pendingKeys: unknown[] = [];
  ordinary.onKeypress((...event) => ordinaryKeys.push(event));
  pending.onKeypress((...event) => pendingKeys.push(event));
  try {
    ordinary.handleInput("\u001B");
    pending.handleInput("\u001B");
    await delay(125);
    expect(ordinaryKeys).toHaveLength(1);
    expect(pendingKeys).toEqual(ordinaryKeys);
  } finally {
    ordinary.dispose();
    pending.dispose();
  }
});

test("normal key sequences still complete immediately while a color query is pending", () => {
  const { colorResponses, keypresses, proxy } = createRouter(() => true);
  try {
    proxy.handleInput("\u001B");
    proxy.handleInput("[A");
    proxy.handleInput("\u001B");
    proxy.handleInput("a");
    expect(keypresses).toEqual(["\u001B[A", "\u001Ba"]);
    expect(colorResponses).toEqual([]);
  } finally {
    proxy.dispose();
  }
});

test.each([
  "\u001B]11;not-a-color\u0007",
  "\u001B]11;rgb:1/2/34567\u0007",
  "\u001B]11;rgb:1//3\u001B\\",
  "\u001B]11;rgb:1/2/3;extra\u0007",
  "\u001B]11;rgb:1/2/3\n",
])("forwards malformed color report %j verbatim on the raw route", (input) => {
  const { colorResponses, keypresses, proxy } = createRouter(() => true);
  const forwarded: string[] = [];
  try {
    proxy.handleInput(input, (data) => forwarded.push(data));
    expect(forwarded).toEqual([input]);
    expect(colorResponses).toEqual([]);
    expect(keypresses).toEqual([]);
  } finally {
    proxy.dispose();
  }
});

test("does not buffer an unbounded malformed color reply", () => {
  const { colorResponses, proxy } = createRouter(() => true);
  const forwarded: string[] = [];
  const forward = (data: string) => forwarded.push(data);
  try {
    const prefix = "\u001B]11;rgb:";
    const payload = "a".repeat(10_000);
    proxy.handleInput(prefix, forward);
    expect(forwarded).toEqual([]);
    proxy.handleInput(payload, forward);
    expect(forwarded).toEqual([prefix + payload]);
    expect(colorResponses).toEqual([]);
  } finally {
    proxy.dispose();
  }
});

test("releases incomplete reports and allows the next valid reply", async () => {
  const { colorResponses, proxy } = createRouter(() => true);
  const forwarded: string[] = [];
  const forward = (data: string) => forwarded.push(data);
  try {
    const prefix = "\u001B]11;rgb:aaaa/";
    proxy.handleInput(prefix, forward);
    expect(forwarded).toEqual([]);
    await delay(125);
    expect(forwarded).toEqual([prefix]);
    const response = "\u001B]10;rgb:0/1/2\u0007";
    proxy.handleInput(response, forward);
    expect(colorResponses).toEqual([[10, response]]);
    expect(forwarded).toEqual([prefix]);
  } finally {
    proxy.dispose();
  }
});

test("keeps regular input after a terminal color report", () => {
  const { colorResponses, keypresses, proxy } = createRouter();

  proxy.handleInput(Buffer.from("\u001B]11;rgb:0000/0000/0000\u0007a"));

  expect(colorResponses).toEqual([[11, "\u001B]11;rgb:0000/0000/0000\u0007"]]);
  expect(keypresses).toEqual(["a"]);
});

test("keeps unrelated OSC input in readline", () => {
  const { colorResponses, keypresses, proxy } = createRouter();

  proxy.handleInput(Buffer.from("\u001B]52;c;clipboard\u0007"));

  expect(colorResponses).toEqual([]);
  expect(keypresses.length).toBeGreaterThan(0);
});

test("keeps regular CSI key sequences in readline", () => {
  const { keypresses, responses, proxy } = createRouter();

  proxy.handleInput(Buffer.from("\u001B[A"));

  expect(responses).toEqual([]);
  expect(keypresses).toEqual(["\u001B[A"]);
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
