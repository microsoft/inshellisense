// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { optionalSpecs, type SpecPackRelease } from "../src/utils/optionalSpecs.js";

const require = createRequire(import.meta.url);
const source = path.dirname(require.resolve("@withfig/autocomplete"));
const output = path.resolve(process.argv[2] ?? "pkg/spec-packs");
const tag = process.env.SPEC_PACK_TAG ?? `v${require("../package.json").version}`;
const hashes = {} as SpecPackRelease["hashes"];

await fs.mkdir(output, { recursive: true });
const { diffVersionedCompletions } = await import(pathToFileURL(path.join(source, "index.js")).href);
for (const name of optionalSpecs) {
  const stage = await fs.mkdtemp(path.join(os.tmpdir(), "is-pack-"));
  try {
    await fs.cp(path.join(source, name), path.join(stage, name), { recursive: true });
    const root = path.join(stage, name + ".js");
    if (diffVersionedCompletions.includes(name)) {
      // Use Fig's default version snapshot without requiring the CLI on the build or user machine.
      const { default: select } = await import(pathToFileURL(path.join(source, name, "index.js")).href);
      const { versionedSpecPath } = await select();
      await fs.access(path.join(stage, versionedSpecPath + ".js"));
      await fs.writeFile(root, `export { default } from "./${versionedSpecPath}.js";\n`);
    } else {
      await fs.copyFile(path.join(source, name + ".js"), root);
    }
    await fs.copyFile(path.join(source, "..", "LICENSE"), path.join(stage, "LICENSE"));
    await fs.writeFile(path.join(stage, "index.js"), `export default ["${name}"];\nexport const diffVersionedCompletions = [];\n`);
    await fs.writeFile(path.join(stage, "package.json"), JSON.stringify({ type: "module" }));
    const archive = path.join(output, `${name}-spec.tgz`);
    execFileSync("tar", ["-czf", path.basename(archive), "-C", stage, "."], { cwd: output });
    hashes[name] = createHash("sha256").update(await fs.readFile(archive)).digest("hex");
  } finally {
    await fs.rm(stage, { recursive: true, force: true });
  }
}
await fs.writeFile(path.join(output, "manifest.json"), JSON.stringify({ tag, hashes } satisfies SpecPackRelease));
