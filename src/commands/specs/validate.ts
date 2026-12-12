// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Command } from "commander";

type Check = (value: unknown, at: string) => void;

const record = (value: unknown, at: string): Record<string, unknown> => {
  assert(value !== null && typeof value === "object" && !Array.isArray(value), `${at}: expected an object`);
  return value as Record<string, unknown>;
};

const list = (value: unknown, at: string, check: Check, allowSingle = false) => {
  if (value === undefined) return;
  if (allowSingle && !Array.isArray(value)) return check(value, at);
  assert(Array.isArray(value), `${at}: expected an array`);
  value.forEach((item, index) => check(item, `${at}[${index}]`));
};

const name: Check = (value, at) => {
  const names = Array.isArray(value) ? value : [value];
  assert(names.length && names.every((item) => typeof item === "string" && item.trim()), `${at}: expected a nonempty name or list of aliases`);
};

const template: Check = (value, at) => {
  const templates: Fig.TemplateStrings[] = ["filepaths", "folders", "history", "help"];
  assert(
    templates.some((t) => t === value),
    `${at}: expected one of ${templates.join(", ")}`,
  );
};

const generator: Check = (value, at) => {
  const gen = record(value, at);
  list(gen.template, `${at}.template`, template, true);
  for (const key of ["custom", "postProcess", "filterTemplateSuggestions"]) {
    assert(gen[key] === undefined || typeof gen[key] === "function", `${at}.${key}: expected a function`);
  }
  if (gen.script !== undefined && typeof gen.script !== "function") {
    if (Array.isArray(gen.script)) {
      assert(gen.script.length && gen.script.every((arg) => typeof arg === "string"), `${at}.script: expected a command and string arguments`);
    } else {
      const { command, args } = record(gen.script, `${at}.script`);
      assert(typeof command === "string" && Array.isArray(args) && args.every((arg) => typeof arg === "string"), `${at}.script: expected { command, args }`);
    }
  }
};

const arg: Check = (value, at) => {
  const item = record(value, at);
  assert(item.name === undefined || typeof item.name === "string", `${at}.name: expected a string`);
  list(item.template, `${at}.template`, template, true);
  list(item.generators, `${at}.generators`, generator, true);
  list(item.suggestions, `${at}.suggestions`, (value, at) => {
    if (typeof value === "string") return;
    const suggestion = record(value, at);
    if (suggestion.name !== undefined) name(suggestion.name, `${at}.name`);
  });
};

const validateSpec = (spec: unknown) => {
  assert(spec !== undefined, "expected a default export");
  if (typeof spec === "function") return;
  const seen = new WeakSet<object>();
  const subcommand: Check = (value, at) => {
    const item = record(value, at);
    if (seen.has(item)) return;
    seen.add(item);
    name(item.name, `${at}.name`);
    assert(item.generateSpec === undefined || typeof item.generateSpec === "function", `${at}.generateSpec: expected a function`);
    list(item.args, `${at}.args`, arg, true);
    list(item.options, `${at}.options`, (value, at) => {
      const option = record(value, at);
      name(option.name, `${at}.name`);
      list(option.args, `${at}.args`, arg, true);
    });
    list(item.subcommands, `${at}.subcommands`, subcommand);
    if (item.loadSpec !== undefined && typeof item.loadSpec !== "function" && typeof item.loadSpec !== "string") {
      subcommand(item.loadSpec, `${at}.loadSpec`);
    }
  };
  subcommand(spec, "spec");
};

const cmd = new Command("validate");
cmd.description("import a trusted Fig spec and check its structure without invoking generators");
cmd.argument("<path>", "path to the spec module");
cmd.action(async (file: string) => {
  try {
    const { default: spec } = await import(pathToFileURL(path.resolve(file)).href);
    validateSpec(spec);
    process.stdout.write(typeof spec === "function" ? `Loaded spec factory (return value not checked): ${file}\n` : `Valid spec: ${file}\n`);
  } catch (error) {
    cmd.error(`${file}: ${error instanceof Error ? error.message : String(error)}`);
  }
});

export default cmd;
