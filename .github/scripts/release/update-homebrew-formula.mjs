// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { readFileSync, writeFileSync } from "node:fs";

const version = process.argv[2];
const { assets } = JSON.parse(readFileSync(0, "utf8"));
const path = "Formula/inshellisense.rb";
let formula = readFileSync(path, "utf8");

const replace = (pattern, value) => {
  if (!pattern.test(formula)) {
    throw new Error(`Expected ${pattern} in ${path}`);
  }
  formula = formula.replace(pattern, value);
};

replace(/^  version "[^"]+"/m, `  version "${version}"`);
for (const platform of ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64"]) {
  const name = `microsoft-inshellisense-${platform}-${version}.tgz`;
  const asset = assets.find((asset) => asset.name === name);
  const sha256 = asset?.digest?.match(/^sha256:([a-f0-9]{64})$/)?.[1];
  if (!asset?.url || !sha256) {
    throw new Error(`Missing release URL or SHA-256 digest for ${name}`);
  }

  replace(new RegExp(`url "[^"]+/microsoft-inshellisense-${platform}-[^"]+"\\s+sha256 "[^"]+"`), `url "${asset.url}"\n      sha256 "${sha256}"`);
}

writeFileSync(path, formula);
