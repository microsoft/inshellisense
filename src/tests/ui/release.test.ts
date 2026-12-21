// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { withTerminal } from "@microsoft/tui-test/test";
import { expectPrompt, expectText } from "./helpers";

const testPackaged = process.env.IS_TEST_PACKAGED === "true" ? test : test.skip;
const shell = process.platform === "win32" ? "cmd" : process.platform === "darwin" ? "zsh" : "bash";

testPackaged.each([
  { scenario: "on first launch", reinit: false },
  { scenario: "after reinit", reinit: true },
])(`packaged ${shell} runs a command $scenario`, async ({ reinit }) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "is-release-"));
  try {
    // Run only what ships in the tarball, away from pkg/prebuilds and the runner's resources.
    const { version } = JSON.parse(await fs.readFile("package.json", "utf8"));
    const archive = `microsoft-inshellisense-${process.platform}-${process.arch}-${version}.tgz`;
    execFileSync("tar", ["-xzf", archive, "-C", home], { cwd: "pkg" });
    const { bin } = JSON.parse(await fs.readFile(path.join(home, "package", "package.json"), "utf8"));
    const binary = path.join(home, "package", bin.is);
    const env = {
      HOME: home,
      USERPROFILE: home,
      ZDOTDIR: home,
      XDG_CONFIG_HOME: path.join(home, ".config"),
      XDG_DATA_HOME: path.join(home, ".local", "share"),
      ISTERM: "",
      ISTERM_TESTING: "",
    };
    if (reinit) execFileSync(binary, ["reinit"], { cwd: home, env: { ...process.env, ...env }, timeout: 30_000 });

    await withTerminal({ program: [binary, "-T", "-s", shell], cwd: home, env }, async (terminal) => {
      try {
        await expectPrompt(terminal);
        await terminal.write(shell === "cmd" ? "echo session=%ISTERM%\r" : 'echo "session=$ISTERM"\r');
        await expectText(terminal, "session=1");
        await terminal.write("exit\r");
        await terminal.waitExit({ timeout: 5000 });
      } catch (cause) {
        throw new Error(`${archive} terminal output:\n${await terminal.text({ full: true })}`, { cause });
      }
    });
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
});
