// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "is-local-specs-"));
const specs = path.join(home, ".fig", "autocomplete", "build");
const entry = path.resolve("src", "index.ts");
const cli = (...args: string[]) =>
  spawnSync(process.execPath, ["--import=tsx", entry, ...args], {
    env: { ...process.env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, ".config") },
    encoding: "utf8",
  });

beforeAll(() => {
  fs.mkdirSync(specs, { recursive: true });
  fs.writeFileSync(path.join(specs, "package.json"), '{"type":"module"}');
  fs.writeFileSync(path.join(specs, "index.js"), 'export default ["local-tool"]; export const diffVersionedCompletions = [];');
});

afterAll(() => fs.rmSync(home, { recursive: true, force: true }));

test("validates an indexed local spec and completes with its custom generator", () => {
  const file = path.join(specs, "local-tool.js");
  fs.writeFileSync(
    file,
    `import { writeFileSync } from "node:fs";
    export default { name: "local-tool", args: { generators: { custom: async () => {
      writeFileSync(new URL("./called", import.meta.url), "");
      return [{ name: "local-result" }];
    } } } };`,
  );

  const validated = cli("specs", "validate", file);
  expect(validated.status).toBe(0);
  expect(fs.existsSync(path.join(specs, "called"))).toBe(false);

  const completed = cli("complete", "local-tool ");
  expect(completed.status).toBe(0);
  expect(JSON.parse(completed.stdout).suggestions).toEqual(expect.arrayContaining([expect.objectContaining({ name: "local-result" })]));
});

test.each([
  ["export const unrelated = {};", "default export"],
  [
    'export default { name: "tool", subcommands: [{ name: "show", options: [{ name: "--format", args: { generators: { custom: 1 } } }] }] };',
    "spec.subcommands[0].options[0].args.generators.custom",
  ],
  ['export default { name: "tool", args: { template: "files" } };', "spec.args.template"],
  ['throw new Error("could not load spec")', "could not load spec"],
])("reports invalid modules and field paths: %s", (source, diagnostic) => {
  const file = path.join(specs, "invalid.js");
  fs.writeFileSync(file, source);
  const result = cli("specs", "validate", file);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain(file);
  expect(result.stderr).toContain(diagnostic);
});
