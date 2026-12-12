// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { Argument, Command } from "commander";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { optionalSpecResourcesPath } from "../../utils/constants.js";
import { installedPackPath, optionalSpecs, specPackRelease, type OptionalSpec, type SpecPackRelease } from "../../utils/optionalSpecs.js";

export const installSpecPack = async (name: OptionalSpec, release: SpecPackRelease, directory = optionalSpecResourcesPath): Promise<void> => {
  const hash = release.hashes[name];
  const destination = path.join(directory, name, hash);
  if ((await installedPackPath(directory, name)) === destination && existsSync(destination)) return;

  const url = `https://github.com/microsoft/inshellisense/releases/download/${encodeURIComponent(release.tag)}/${name}-spec.tgz`;
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Could not download ${name} from release ${release.tag} (HTTP ${response.status}).`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (createHash("sha256").update(bytes).digest("hex") !== hash) throw new Error(`Checksum mismatch for the ${name} spec pack.`);

  await fs.mkdir(path.dirname(destination), { recursive: true });
  const temp = await fs.mkdtemp(path.join(path.dirname(destination), ".install-"));
  try {
    const archive = path.join(temp, "pack.tgz");
    const unpacked = path.join(temp, "unpacked");
    await fs.writeFile(archive, bytes);
    await fs.mkdir(unpacked);
    await promisify(execFile)("tar", ["-xzf", "pack.tgz", "-C", "unpacked"], { cwd: temp });
    if (!existsSync(destination)) {
      await fs.rename(unpacked, destination).catch((error) => {
        if (!existsSync(destination)) throw error;
      });
    }
    // Switch only after extraction succeeds; running sessions can keep using the previous version.
    const marker = path.join(temp, "current");
    await fs.writeFile(marker, hash);
    await fs.rename(marker, path.join(directory, name, "current"));
  } finally {
    await fs.rm(temp, { recursive: true, force: true });
  }
};

const cmd = new Command("install");
cmd.description("install an optional spec from this release");
cmd.addArgument(new Argument("<name>").choices([...optionalSpecs]));
cmd.action(async (name: OptionalSpec) => {
  if (!specPackRelease) return cmd.error("Spec downloads require a release build of inshellisense.");
  try {
    await installSpecPack(name, specPackRelease);
    process.stdout.write(`Installed ${name}. Start a new inshellisense session to use it.\n`);
  } catch (error) {
    cmd.error((error as Error).message);
  }
});

export default cmd;
