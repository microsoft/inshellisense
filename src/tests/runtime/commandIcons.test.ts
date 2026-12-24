// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { jest } from "@jest/globals";

import { Shell } from "../../utils/shell.js";

const config = await import("../../utils/config.js");
const alias = await import("../../runtime/alias.js");
const useNerdFont = jest.fn<() => boolean>();
const getAliasNames = jest.fn<() => string[]>();

jest.unstable_mockModule("../../utils/config.js", () => ({
  ...config,
  getConfig: () => ({ ...config.getConfig(), useNerdFont: useNerdFont() }),
}));
jest.unstable_mockModule("../../runtime/alias.js", () => ({ ...alias, getAliasNames }));

const { getSuggestions } = await import("../../runtime/runtime.js");
const { NerdFontIcons, SuggestionIcons } = await import("../../runtime/suggestion.js");

const getCommandIcon = async (name: string, type: Fig.SuggestionType) => {
  const blob = await getSuggestions(name, process.cwd(), Shell.Bash);
  return blob?.suggestions.find((s) => s.name === name && s.type === type)?.icon;
};

describe("top-level command icons", () => {
  const testData: { name: string; type: Fig.SuggestionType; nerdFontIcon: string; defaultIcon: string }[] = [
    { name: "git", type: "subcommand", nerdFontIcon: NerdFontIcons.git, defaultIcon: SuggestionIcons.Subcommand },
    { name: "node", type: "subcommand", nerdFontIcon: NerdFontIcons.node, defaultIcon: SuggestionIcons.Subcommand },
    { name: "gibo", type: "subcommand", nerdFontIcon: SuggestionIcons.Subcommand, defaultIcon: SuggestionIcons.Subcommand },
    { name: "git", type: "shortcut", nerdFontIcon: NerdFontIcons.git, defaultIcon: SuggestionIcons.Shortcut },
    { name: "AWS", type: "shortcut", nerdFontIcon: NerdFontIcons.aws, defaultIcon: SuggestionIcons.Shortcut },
    { name: "glo", type: "shortcut", nerdFontIcon: SuggestionIcons.Shortcut, defaultIcon: SuggestionIcons.Shortcut },
    { name: "日本", type: "shortcut", nerdFontIcon: SuggestionIcons.Shortcut, defaultIcon: SuggestionIcons.Shortcut },
    { name: "constructor", type: "shortcut", nerdFontIcon: SuggestionIcons.Shortcut, defaultIcon: SuggestionIcons.Shortcut },
  ];

  testData.forEach(({ name, type, nerdFontIcon, defaultIcon }) => {
    test(`${name} ${type}`, async () => {
      getAliasNames.mockReturnValue(type === "shortcut" ? [name] : []);

      useNerdFont.mockReturnValue(true);
      expect(await getCommandIcon(name, type)).toBe(nerdFontIcon);

      useNerdFont.mockReturnValue(false);
      expect(await getCommandIcon(name, type)).toBe(defaultIcon);
    });
  });
});
