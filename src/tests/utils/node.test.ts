// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { checkUnpackedVersion, refreshResources } from "../../utils/node.js";
import { getShellConfig, Shell } from "../../utils/shell.js";
import { getVersion } from "../../utils/version.js";

let directory: string;
let sourceRoot: string;
let specSource: string;
let resourcesPath: string;

const write = (filePath: string, content: string) => {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
};

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "is-node-test-"));
  sourceRoot = path.join(directory, "source");
  specSource = path.join(sourceRoot, "node_modules", "@withfig", "autocomplete", "build");
  resourcesPath = path.join(directory, "resources");
  write(path.join(sourceRoot, "shell", "shellIntegration-rc.zsh"), "new shell integration");
  write(path.join(specSource, "git.js"), "new spec");
});

afterEach(() => {
  fs.rmSync(directory, { recursive: true, force: true });
});

describe("refreshResources", () => {
  test("replaces resources unpacked by a previous version", async () => {
    write(path.join(resourcesPath, "version.txt"), "0.0.1");
    write(path.join(resourcesPath, "shell", "shellIntegration-rc.zsh"), "old shell integration");
    write(path.join(resourcesPath, "spec", "git.js"), "old spec");
    write(path.join(resourcesPath, "init", "zsh", "init.zsh"), "old init");
    expect(await checkUnpackedVersion(resourcesPath)).toBe(false);

    await refreshResources(resourcesPath, sourceRoot);

    expect(fs.readFileSync(path.join(resourcesPath, "shell", "shellIntegration-rc.zsh"), "utf-8")).toBe("new shell integration");
    expect(fs.readFileSync(path.join(resourcesPath, "spec", "git.js"), "utf-8")).toBe("new spec");
    expect(fs.readFileSync(path.join(resourcesPath, "init", "zsh", "init.zsh"), "utf-8")).toBe(getShellConfig(Shell.Zsh));
    expect(fs.readFileSync(path.join(resourcesPath, "version.txt"), "utf-8")).toBe(getVersion());
    expect(await checkUnpackedVersion(resourcesPath)).toBe(true);
  });

  test("keeps the version stale after a failed refresh and allows a retry", async () => {
    write(path.join(resourcesPath, "version.txt"), "0.0.1");
    const backup = path.join(directory, "unavailable-specs");
    fs.renameSync(specSource, backup);

    await expect(refreshResources(resourcesPath, sourceRoot)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await checkUnpackedVersion(resourcesPath)).toBe(false);

    fs.renameSync(backup, specSource);
    await refreshResources(resourcesPath, sourceRoot);
    expect(await checkUnpackedVersion(resourcesPath)).toBe(true);
    expect(fs.readFileSync(path.join(resourcesPath, "spec", "git.js"), "utf-8")).toBe("new spec");
  });

  test("concurrent refreshes leave the same files as a single refresh", async () => {
    const single = path.join(directory, "single");
    await refreshResources(single, sourceRoot);

    await Promise.all(Array.from({ length: 3 }, () => refreshResources(resourcesPath, sourceRoot)));

    expect(await checkUnpackedVersion(resourcesPath)).toBe(true);
    expect(fs.readdirSync(resourcesPath, { recursive: true }).sort()).toEqual(fs.readdirSync(single, { recursive: true }).sort());
  });
});
