// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { withTerminal } from "@microsoft/tui-test/test";
import { unpackResources } from "../../utils/node.js";

const timeouts = { text: 20_000 };
let home: string;
beforeAll(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), "is-replies-"));
  await unpackResources(path.join(home, ".inshellisense"));
});
afterAll(async () => fs.rm(home, { recursive: true, force: true }));

test("bracketed paste stays literal, then restores keyboard handling", async () => {
  await fs.writeFile(
    path.join(home, ".bashrc"),
    `saved=$(stty -g)
stty raw -echo
printf 'PASTE-READY\\r\\n'
IFS= read -r -d '!' text
stty "$saved"
printf %s "$text" | od -An -v -tx1 | tr -d ' \\n'
echo
PS1='INPUT> '
`,
  );
  // Windows Server's console input strips OSC and incomplete CSI sequences.
  const literal = process.platform === "win32" ? "" : "\x1b]11;rgb:0/0/0\x07";
  const paste = `\x1b[200~echo \t${literal}\x1b[A\x1b[201~`;
  const program = [process.execPath, path.resolve("build", "index.js"), "-s", "bash"];
  const env = { HOME: home, USERPROFILE: home, ISTERM: "0", ISTERM_TESTING: "0" };
  await withTerminal({ program, env, timeouts }, async (terminal) => {
    await terminal.getByText("PASTE-READY").expect();
    await terminal.write(paste + "!");
    await terminal.getByText("INPUT>").expect();
    expect((await terminal.text()).split("\n").map((line) => line.trim())).toContain(Buffer.from(paste).toString("hex"));
    await terminal.type("git st");
    await terminal.getByText("stage").expect();
    await terminal.press("Escape");
    await terminal.getByText("stage").expect({ not: true });
    await terminal.press("Ctrl+U");
    await terminal.getByText("git st").expect({ not: true });
    await terminal.write("exit 7\r");
    await terminal.waitExit();
    expect((await terminal.state()).exited).toBe(7);
  });
});

(process.platform === "win32" ? test.skip : test)("routes host colors to zsh and leaves the next program's input clean", async () => {
  await fs.writeFile(
    path.join(home, ".zshrc"),
    `PS1='ZSH> '
check_colors() {
  local mode=$(stty -g) fg bg
  stty -icanon -echo
  printf '\\e]10;?;?\\e'
  sleep 1.1
  printf '\\\\'
  IFS= read -rt 3 -d $'\\\\' fg && IFS= read -rt 3 -d $'\\\\' bg
  stty "$mode"
  [[ $fg == $'\\e]10;rgb:1212/3434/5656\\e' && $bg == $'\\e]11;rgb:6565/4343/2121\\e' ]] && echo HOST-COLORS-OK
}
`,
  );
  await fs.writeFile(path.join(home, ".zlogout"), "printf '\\e]11;?\\a'\n");
  const nextReader = '"$@" || exit 1; echo NEXT-READER; IFS= read -r line && [[ $line == sentinel ]]';
  const program = ["bash", "--noprofile", "--norc", "-c", nextReader, "_", process.execPath, path.resolve("build", "index.js"), "-s", "zsh", "--login"];
  const env = { HOME: home, ZDOTDIR: home, ISTERM: "0", ISTERM_TESTING: "0" };
  await withTerminal({ program, env, timeouts, profile: { colors: { foreground: "#123456", background: "#654321" } } }, async (terminal) => {
    await terminal.getByText("ZSH>").expect();
    await terminal.write("check_colors\r");
    await terminal.getByText("HOST-COLORS-OK").expect();
    await terminal.write("exit\r");
    await terminal.getByText("NEXT-READER").expect();
    await terminal.write("sentinel\r");
    await terminal.waitExit();
    expect((await terminal.state()).exited).toBe(0);
  });
});
