// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { withTerminal } from "@microsoft/tui-test/test";
import { expectText } from "./helpers";

// Keep the pre-upgrade plugin independent of the current init generator.
const oldPlugin = `if [[ -z "\${ISTERM}" && $- = *i* && \${+ZSH_EXECUTION_STRING} -eq 0 && -z "\${VSCODE_RESOLVING_ENVIRONMENT}" ]]; then
  if [[ -o login ]]; then
    is -s zsh --login ; exit
  else
    is -s zsh ; exit
  fi
fi`;

const testPackaged = process.env.IS_TEST_PACKAGED === "true" ? test : test.skip;

testPackaged("the old zsh plugin starts the upgraded binary with stale native resources", async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "is-upgrade-"));
  const resources = path.join(home, ".inshellisense");
  const bin = path.join(home, "bin");
  const platform = `darwin-${process.arch}`;
  const writeResource = async (file: string, content: string) => {
    const target = path.join(resources, file);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, content);
  };

  try {
    // Install only the executable so node-pty cannot fall back to pkg/prebuilds.
    await fs.mkdir(bin);
    await fs.copyFile(path.join("pkg", `inshellisense-${platform}`), path.join(bin, "is"));
    await writeResource("version.txt", "0.0.1");
    await writeResource("init/zsh/init.zsh", oldPlugin);
    await writeResource("shell/shellIntegration-rc.zsh", "old integration");
    await writeResource("native/pty.node", "old module");
    await writeResource("native/spawn-helper", "old helper");
    await fs.writeFile(path.join(home, ".zshrc"), 'source "$HOME/.inshellisense/init/zsh/init.zsh"\nPS1="upgrade-test> "');

    await withTerminal(
      {
        program: ["zsh", "-i"],
        cwd: home,
        env: {
          HOME: home,
          ZDOTDIR: home,
          XDG_CONFIG_HOME: path.join(home, ".config"),
          XDG_DATA_HOME: path.join(home, ".local/share"),
          PATH: `${bin}:${process.env.PATH}`,
          ISTERM: "",
          ISTERM_TESTING: "",
          VSCODE_RESOLVING_ENVIRONMENT: "",
        },
      },
      async (terminal) => {
        await expectText(terminal, "upgrade-test> ");
        await terminal.write('echo "session=$ISTERM"\r');
        await expectText(terminal, "session=1");
        await terminal.write("exit\r");
        await terminal.waitExit({ timeout: 5000 });
      },
    );

    const { version } = JSON.parse(await fs.readFile("package.json", "utf8"));
    expect(await fs.readFile(path.join(resources, "version.txt"), "utf8")).toBe(version);
    expect(await fs.readFile(path.join(resources, "shell/shellIntegration-rc.zsh"), "utf8")).toBe(await fs.readFile("shell/shellIntegration-rc.zsh", "utf8"));
    for (const file of ["pty.node", "spawn-helper"]) {
      const expected = await fs.readFile(path.join("pkg", "prebuilds", platform, file));
      expect((await fs.readFile(path.join(resources, "native", file))).equals(expected)).toBe(true);
    }
    await fs.access(path.join(resources, "native/spawn-helper"), fs.constants.X_OK);
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
});
