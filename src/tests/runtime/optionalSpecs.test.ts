// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { jest } from "@jest/globals";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { SpecPackRelease } from "../../utils/optionalSpecs.js";

const temp = await fs.mkdtemp(path.join(os.tmpdir(), "is-spec-test-"));
const assets = path.join(temp, "assets");
const constants = await import("../../utils/constants.js");
const resources = constants.getResourcePaths(temp);
jest.unstable_mockModule("../../utils/constants.js", () => ({
  ...constants,
  optionalSpecResourcesPath: resources.optionalSpec,
  specResourcesPath: resources.spec,
}));
const { installSpecPack } = await import("../../commands/specs/install.js");
const { getSpecNames, loadLocalSpecsSet } = await import("../../runtime/specs.js");
const { getSuggestions } = await import("../../runtime/runtime.js");
const { Shell } = await import("../../utils/shell.js");
let release: SpecPackRelease;

beforeAll(async () => {
  execFileSync(process.execPath, ["--import=tsx", "scripts/pkg-specs.ts", assets]);
  release = JSON.parse(await fs.readFile(path.join(assets, "manifest.json"), "utf8"));
}, 120_000);
afterEach(() => jest.restoreAllMocks());
afterAll(() => fs.rm(temp, { recursive: true, force: true }));

test.each([
  ["aws", "aws ecs describe-services --cl", "--cluster"],
  ["az", "az account sh", "show"],
  ["gcloud", "gcloud projects des", "describe"],
] as const)("installs the %s release asset and resolves its nested completions offline", async (name, command, expected) => {
  expect(getSpecNames()).not.toContain(name);
  const asset = await fs.readFile(path.join(assets, `${name}-spec.tgz`));
  const download = jest.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response(new Uint8Array(asset)));

  await installSpecPack(name, release);
  expect(await fs.readFile(path.join(temp, "optional-spec", name, "current"), "utf8")).toBe(release.hashes[name]);
  expect(download).toHaveBeenCalledWith(`https://github.com/microsoft/inshellisense/releases/download/${release.tag}/${name}-spec.tgz`);
  download.mockRejectedValue(new Error("offline"));
  await installSpecPack(name, release);
  await loadLocalSpecsSet();
  expect(getSpecNames()).toContain(name);
  const result = await getSuggestions(command, temp, Shell.Bash);
  expect(result?.suggestions.map((s) => s.name)).toContain(expected);
  expect(download).toHaveBeenCalledTimes(1);
});

test("does not activate a corrupt update", async () => {
  const directory = path.join(temp, "update");
  const aws = await fs.readFile(path.join(assets, "aws-spec.tgz"));
  jest
    .spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(new Response(new Uint8Array(aws)))
    .mockResolvedValueOnce(new Response("corrupt"));
  await installSpecPack("aws", release, directory);
  const update = { ...release, hashes: { ...release.hashes, aws: createHash("sha256").update("expected").digest("hex") } };
  await expect(installSpecPack("aws", update, directory)).rejects.toThrow("Checksum mismatch");
  expect(await fs.readFile(path.join(directory, "aws", "current"), "utf8")).toBe(release.hashes.aws);
});
