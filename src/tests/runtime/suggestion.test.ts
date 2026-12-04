// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { getArgDrivenRecommendation, getSubcommandDrivenRecommendation } from "../../runtime/suggestion.js";
import { clearGeneratorState } from "../../runtime/generatorCache.js";
import { parseCommand } from "../../runtime/parser.js";
import { Shell } from "../../utils/shell.js";

beforeEach(() => clearGeneratorState());

describe.each(["subcommand", "argument"] as const)("%s-driven exact matches", (mode) => {
  const recommend = (args: Fig.Arg, input: string) => {
    const tokens = parseCommand(`tool ${input}`, Shell.Bash);
    const partialToken = tokens.at(-1);
    const subcommand: Fig.Subcommand = { name: "tool", args };
    return mode === "subcommand"
      ? getSubcommandDrivenRecommendation(subcommand, [], partialToken, false, false, [], tokens, process.cwd(), Shell.Bash)
      : getArgDrivenRecommendation([args], subcommand, [], partialToken, [], tokens, false, process.cwd(), Shell.Bash);
  };

  test.each<{ name: string; getQueryTerm: NonNullable<Fig.Generator["getQueryTerm"]> }>([
    { name: "delimiter", getQueryTerm: "@" },
    { name: "function", getQueryTerm: (token) => token.slice(token.lastIndexOf("@") + 1) },
  ])("ranks exact generator queries first with a $name query term", async ({ getQueryTerm }) => {
    const result = await recommend(
      {
        generators: [
          {
            getQueryTerm,
            custom: async () => [
              { name: "1.0.0-beta.1", priority: 100 },
              { name: "1.0.0", priority: 50 },
            ],
          },
          { custom: async () => [{ name: "demo@1.0.0-nightly", priority: 80 }] },
        ],
        suggestions: [{ name: "demo@1.0.0-canary", priority: 100 }],
      },
      "demo@1.0.0",
    );

    expect(result?.suggestions.map((suggestion) => suggestion.name)).toEqual(["1.0.0", "1.0.0-beta.1", "demo@1.0.0-canary", "demo@1.0.0-nightly"]);
  });

  test.each(["i", "I"])("selects the exact case-sensitive alias %p under fuzzy filtering", async (input) => {
    const result = await recommend(
      {
        filterStrategy: "fuzzy",
        suggestions: [
          { name: ["install", "i", "I"], priority: 50 },
          { name: "init", priority: 100 },
        ],
      },
      input,
    );

    expect(result?.suggestions.map((suggestion) => suggestion.name)).toEqual([input, "init"]);
    expect(result?.suggestions[0].allNames).toEqual(["install", "i", "I"]);
  });
});
