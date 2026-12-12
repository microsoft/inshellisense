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
  home = await fs.mkdtemp(path.join(os.tmpdir(), "is $theme "));
  await unpackResources(path.join(home, ".inshellisense"));
  await fs.writeFile(path.join(home, ".hushlogin"), "");
  await fs.writeFile(path.join(home, ".bashrc"), "PS1='RC> '\n");
  await fs.writeFile(
    path.join(home, ".bash_profile"),
    `if shopt -q login_shell && [[ -f ~/.bashrc && $PROMPT_COMMAND == : ]]; then PROMPT_COMMAND="PS1='LOGIN> '"; fi\n`,
  );
});
afterAll(async () => fs.rm(home, { recursive: true, force: true }));

test.each([
  [[], "RC>"],
  [["--login"], "LOGIN>"],
] as const)("preserves the Bash prompt and suggestions with args %j", async (args, prompt) => {
  const program = [process.execPath, path.resolve("build", "index.js"), "-s", "bash", ...args];
  const env = { HOME: home, USERPROFILE: home, PROMPT_COMMAND: ":", ISTERM: "0", ISTERM_TESTING: "0" };
  await withTerminal({ program, env, timeouts }, async (terminal) => {
    await terminal.getByText(prompt).expect();
    await terminal.type("git st");
    await terminal.getByText("stage").expect();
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
  printf '\\e]10;?;?\\a'
  IFS= read -rt 3 -d $'\\a' fg && IFS= read -rt 3 -d $'\\a' bg
  stty "$mode"
  [[ $fg == $'\\e]10;rgb:1212/3434/5656' && $bg == $'\\e]11;rgb:6565/4343/2121' ]] && echo HOST-COLORS-OK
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
