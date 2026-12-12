// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { readFile } from "node:fs/promises";
import path from "node:path";

export const optionalSpecs = ["aws", "az", "gcloud"] as const;
export type OptionalSpec = (typeof optionalSpecs)[number];
export type SpecPackRelease = { tag: string; hashes: Record<OptionalSpec, string> };

declare const __SPEC_PACK_RELEASE__: SpecPackRelease;
export const specPackRelease = typeof __SPEC_PACK_RELEASE__ === "undefined" ? undefined : __SPEC_PACK_RELEASE__;

export const installedPackPath = async (directory: string, name: OptionalSpec): Promise<string | undefined> => {
  const hash = await readFile(path.join(directory, name, "current"), "utf8").catch(() => "");
  if (/^[0-9a-f]{64}$/.test(hash)) return path.join(directory, name, hash);
};

export const isOptionalSpec = (entry: string): boolean => {
  const root = entry.split(/[\\/]/, 1)[0].replace(/\.js$/, "");
  return optionalSpecs.some((name) => name === root);
};
