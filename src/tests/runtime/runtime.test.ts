// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { jest } from "@jest/globals";
import fs from "node:fs";

import { Shell } from "../../utils/shell.js";
import { unpackResources } from "../../utils/node.js";

const utils = await import("../../runtime/utils.js");
const executeNugetSearch = jest.fn<Fig.ExecuteCommandFunction>().mockResolvedValue({
  status: 0,
  stderr: "",
  stdout: JSON.stringify({
    data: [
      {
        id: "Microsoft.Azure.WebJobs.Core",
        title: "Microsoft.Azure.WebJobs.Core",
        description:
          "This package provides the core Types and Attribute definitions for the WebJobs SDK. For more information, please visit https://go.microsoft.com/fwlink/?linkid=2279708.",
      },
    ],
  }),
});

const executeGitBranch = jest.fn<Fig.ExecuteCommandFunction>().mockResolvedValue({
  status: 0,
  stderr: "",
  stdout: "* feat/search-1234\n  feat/search-\n  fix/search-5678\n",
});

jest.unstable_mockModule("../../runtime/utils.js", () => ({
  ...utils,
  buildExecuteShellCommand: (timeout: number, signal?: AbortSignal): Fig.ExecuteCommandFunction => {
    const execute = utils.buildExecuteShellCommand(timeout, signal);
    return async (input) => {
      if (input.command === "dotnet" && input.args.join(" ") === "tool list --global") {
        return { status: 0, stderr: "", stdout: "" };
      }
      if (input.command === "curl" && input.args.at(-1)?.startsWith("https://azuresearch-usnc.nuget.org/query?")) {
        return executeNugetSearch(input);
      }
      if (input.command === "git" && input.args.includes("branch")) {
        return executeGitBranch(input);
      }
      return execute(input);
    };
  },
}));

const { getSuggestions } = await import("../../runtime/runtime.js");
const { SuggestionIcons } = await import("../../runtime/suggestion.js");

const testData = [
  { name: "partialPrefixFilter", command: "git sta" },
  { name: "completePrefixFilter", command: "git stat" },
  { name: "emptySuggestions", command: "git to" },
  { name: "alreadyUsedSuggestion", command: "cd ~ " },
  { name: "alreadyUsedOption", command: "act --bind --b" },
  { name: "exclusiveOnOption", command: "ag --affinity --no" },
  { name: "providedSuggestion", command: "bw completion --shell " },
  { name: "fullyTypedSuggestion", command: "ls -W" },
  { name: "provideFolderSuggestion", command: "ls sr" },
  { name: "provideFileSuggestion", command: "ls READ" },
  { name: "optionsSuggestedAfterVariadicArg", command: "ls item -l", maxSuggestions: 3 },
  { name: "noOptionsSuggestedDuringVariadicArg", command: "ls -W ite" },
  { name: "providedArgDescription", command: "act completion bash -a " },
  { name: "completedOptionWithArg", command: "act completion bash -a 'actor' " },
  { name: "command", command: "sudo git sta" },
  { name: "nestedNonCommands", command: "az az ", skip: true }, // no longer supported
  { name: "loadSpec", command: "aws acm add", skip: true }, // no longer loaded
  { name: "noArgsArgumentGiven", command: "gcc lab ", maxSuggestions: 3 },
  { name: "pathSuggestion", command: "source she" },
  { name: "pathNestedSuggestion", command: "source .github/work" },
  { name: "pathWithFileSuggestion", command: "source shell/", maxSuggestions: 1 },
  { name: "pathWithFileFilteredSuggestion", command: "source shell/shellIntegration.", maxSuggestions: 1 },
  { name: "pathPrefixMatchesRankedFirst", command: "cd s" },
  { name: "exactBranchRanksAboveCurrentBranch", command: "git checkout feat/search-" },
  { name: "exactOptionMatchIsCaseSensitive", command: "ls -L", maxSuggestions: 3 },
  { name: "exactAliasMatchRanksFirst", command: "npm i", maxSuggestions: 1 },
  { name: "optionsSuggestedAfterOptionArgWithEquals", command: "docker run -e FOO=bar --", maxSuggestions: 3 },
  { name: "optionsSuggestedAfterQuotedOptionArgWithEquals", command: 'git commit -m "a=b" --', maxSuggestions: 3 },
  { name: "subcommandOptionsSuggestedAfterOptionArgWithEquals", command: "git -c a=b commit --m", maxSuggestions: 1 },
  { name: "dashlessOptionArg", command: "dd if=./READ" },
  { name: "dashlessOptionAlreadyUsed", command: "dd if=README.md i" },
  { name: "dashlessOptionArgAfterOptionalArg", command: "tar t file T=./READ" },
  { name: "dashlessOptionArgAfterOptionWithOptionalArg", command: "tar t --totals T=./READ" },
  { name: "dashlessOptionWithOptionalArg", command: "taplo format file f=./READ" },
  { name: "dashlessOptionWithoutArgGivenValue", command: "arduino-cli core list all=true --", maxSuggestions: 1 },
];

beforeAll(async () => await unpackResources(undefined, process.cwd()));

describe(`parseCommand`, () => {
  testData.forEach(({ command, name, skip, maxSuggestions }) => {
    if (skip) return;
    test(name, async () => {
      const suggestions = await getSuggestions(command, process.cwd(), Shell.Bash);
      if (suggestions != null && suggestions.suggestions != null) {
        suggestions.suggestions = suggestions?.suggestions.slice(0, maxSuggestions);
      }
      expect(suggestions).toMatchSnapshot();
    });
  });

  test("generatorUsingPartialInput", async () => {
    const suggestions = await getSuggestions("dotnet add package Microsoft.Azure.WebJobs.Cor", process.cwd(), Shell.Bash);
    if (suggestions != null) {
      suggestions.suggestions = suggestions.suggestions.slice(0, 1);
    }

    expect(executeNugetSearch).toHaveBeenCalledWith({
      command: "curl",
      args: ["-s", "-H", "Accept: application/json", "https://azuresearch-usnc.nuget.org/query?packageType=Dependency&q=Microsoft.Azure.WebJobs.Cor"],
      cwd: process.cwd(),
    });
    expect(suggestions).toMatchSnapshot();
  });
});

const subcommandSuggestionsData = [
  {
    name: "brewInstallMullvad",
    command: "brew install mullvad-brow",
    platforms: ["darwin"],
    maxSuggestions: 1,
    expectedNames: ["mullvad-browser"],
    expectedIcons: ["🍺"],
  },
  { name: "gitStat", command: "git stat", maxSuggestions: 1, expectedNames: ["status"], expectedIcons: [SuggestionIcons.Subcommand] }, // subcommand generator
  { name: "gitStatus", command: "git status ", expectedNames: ["demo.ts"] }, // script + post-process generator
  { name: "ls", command: "ls ", expectedNames: [".eslintrc.cjs"], expectedIcons: [SuggestionIcons.File] }, // file generator
  { name: "cd", command: "cd ", expectedNames: ["docs/"], expectedIcons: [SuggestionIcons.Folder] }, // folder generator
  { name: "find", command: "find -", maxSuggestions: 1, expectedIcons: [SuggestionIcons.Option] }, // filtering file generator
  { name: "goTool", command: "go build -buildmode ", maxSuggestions: 1, expectedNames: ["archive"] }, // script + split-on generator
  { name: "preCommitRun", command: "pre-commit run ", maxSuggestions: 1, expectedIcons: [SuggestionIcons.Option] }, // script + post-process generator w/ console logs
];

describe(`getSubcommandSuggestions`, () => {
  beforeAll(async () => await getCommandSuggestionsSetup());

  subcommandSuggestionsData.forEach(({ command, name, maxSuggestions, expectedNames, expectedIcons, platforms }) => {
    if (platforms != null && !platforms.includes(process.platform)) return;
    test(name, async () => {
      const suggestions = await getSuggestions(command, process.cwd(), Shell.Bash);
      if (suggestions != null && suggestions.suggestions != null) {
        suggestions.suggestions = suggestions?.suggestions.slice(0, maxSuggestions);
      }
      const names = suggestions?.suggestions.map((s) => s.allNames).flat() ?? [];
      const icons = suggestions?.suggestions.map((s) => s.icon) ?? [];
      expect(names).toEqual(expect.arrayContaining(expectedNames ?? []));
      expect(icons).toEqual(expect.arrayContaining(expectedIcons ?? []));
    });
  });

  afterAll(async () => await getCommandSuggestionsCleanup());
});

const getCommandSuggestionsSetup = async () => {
  fs.closeSync(fs.openSync("demo.ts", "w"));
};

const getCommandSuggestionsCleanup = async () => {
  fs.rmSync("demo.ts");
};

const commandSuggestionsData = [
  { name: "gi", command: "gi", maxSuggestions: 2, expectedNames: ["gibo", "git"], expectedIcons: [SuggestionIcons.Subcommand] }, // subcommand generator
];

describe(`getCommandSuggestions`, () => {
  commandSuggestionsData.forEach(({ command, name, maxSuggestions, expectedNames, expectedIcons }) => {
    test(name, async () => {
      const suggestions = await getSuggestions(command, process.cwd(), Shell.Bash);
      if (suggestions != null && suggestions.suggestions != null) {
        suggestions.suggestions = suggestions?.suggestions.slice(0, maxSuggestions);
      }
      const names = suggestions?.suggestions.map((s) => s.allNames).flat() ?? [];
      const icons = suggestions?.suggestions.map((s) => s.icon) ?? [];
      expect(names).toEqual(expect.arrayContaining(expectedNames ?? []));
      expect(icons).toEqual(expect.arrayContaining(expectedIcons ?? []));
    });
  });
});
