---
name: create-inshellisense-spec
description: Create or update a local Fig autocomplete spec for inshellisense from a CLI's commands, options, and arguments. Use this for custom completion generators, registering a local spec, or checking its suggestions.
---

# Create a local inshellisense spec

1. Inspect the installed CLI's version and documented help for each command in scope. Prefer a matching parser definition or machine-readable command list when available. Record aliases, which options take values, and any documented choices. Don't execute usage examples or guess missing values.
2. Use the existing local specs directory: `~/.fig/autocomplete/build` by default, or an absolute directory already configured in `[specs].path`. Read its `index.js` and the existing spec before editing. A local spec for a bundled command replaces it; preserve completions outside the requested change.
3. Default-export a Fig spec from `<command>.js`, the entry point the index resolves. If the spec is already in `.mjs`, re-export its default from this entry point. Follow the directory's module convention; for a new ESM directory, create a `package.json` containing `{"type":"module"}` beside `index.js`.
4. Add the executable name (no extension) once to the index's default array. Preserve all existing entries and named exports. For a new index:

   ```js
   export default ["just"];
   export const diffVersionedCompletions = [];
   ```

## Spec format

The [Fig type declarations](references/fig.d.ts) are the reference for `Fig.Spec`, `Fig.Subcommand`, `Fig.Option`, `Fig.Arg`, and `Fig.Generator`. These are types, not runtime imports. The declarations come from `@withfig/autocomplete-types@1.29.0`.

Use `subcommands` for verbs, `options` for flags (group aliases in one `name` array), and `args` for positional or option values. Use `args.suggestions` for fixed choices and `args.template` for `"filepaths"` or `"folders"`. For project-dependent values, use a generator. For example, this minimal `just.js` completes recipes from the current justfile:

```js
/** @type {Fig.Spec} */
const spec = {
  name: "just",
  options: [{ name: ["-l", "--list"], description: "List available recipes" }],
  args: {
    name: "recipe",
    generators: {
      custom: async (_tokens, execute, context) => {
        const { stdout, status } = await execute({
          command: "just",
          args: ["--summary"],
          cwd: context.currentWorkingDirectory,
        });
        if (status !== 0) return [];
        return stdout.split(/\s+/).filter(Boolean).map(name => ({ name, description: "Recipe from this justfile" }));
      },
    },
  },
};

export default spec;
```

Generators run while the user types: prefer fast, read-only commands with predictable output. Don't interpolate user input into shell commands.

## Check the result

From the local specs directory, run `is specs validate just.js`. It imports the module (including top-level code) and checks the static structure without calling generators or spec factories. Only validate trusted files.

Run `is specs list` to check registration. Then run `is complete "just --li"` and check for `--list`. From a project with a known recipe, run `is complete "just "` and check for that recipe and its local description. The trailing space requests suggestions for the next argument. Repeat for nested commands and option values as applicable. A successful validation does not prove a generator works or that the index points at your file.
