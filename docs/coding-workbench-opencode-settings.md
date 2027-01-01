# OpenCode settings for the Coding Workbench

The Coding Workbench works with OpenCode. You can choose which model its helpers (subagents) use and add helpers of your own. You do this in files. There is no settings page for it yet.

## Where the files belong

The files are **not** in the Keiko installation folder. It does not matter where Keiko is installed or how you installed it.

- **For all your projects:** `opencode.json` or `opencode.jsonc` in `.config/opencode` in your user folder.
  - Windows: `C:\Users\<your name>\.config\opencode\opencode.json`
  - Mac: `/Users/<your name>/.config/opencode/opencode.json`. Folders that start with a dot are hidden in the Finder. Press Command+Shift+Period to show them.
  - If the environment variable `XDG_CONFIG_HOME` holds a full path, Keiko looks in the `opencode` folder inside that path instead.
- **For one project:** `opencode.json` or `opencode.jsonc` in the top folder of the project (the folder you open in the Workbench), or in its `.opencode` folder.

If both set a model for the same helper, the project's setting wins. The file for all projects must belong to you, other people must not be able to change it, it must not be a link and it must not be larger than 256 KB. Otherwise Keiko does not read it.

## Choose the model of a built-in helper

`general` works on parts of a task and `explore` searches the project. Put this into one of the files above:

```json
{
  "agent": {
    "explore": { "model": "gemma-4-31b-it" }
  }
}
```

Use the name of a model that is connected in Keiko and can be used for coding. If Keiko has no active coding model of that name, the helper runs on another model and the Workbench tells you so.

## Add a helper of your own

Create `.opencode/agents/reviewer.md` in the project. The file name is the name of the helper. Start it with a letter and use lowercase letters, digits and single hyphens, up to 48 characters.

```markdown
---
description: Checks finished changes for mistakes
mode: subagent
model: gemma-4-31b-it
---

Only check, do not change anything. Report each finding with file and line.
```

Then write in the Workbench, for example: `@reviewer check the last changes`. You can also write: "Coordinate this task and give parts of it to helpers." The model decides whether it starts a helper.

A model set for this helper in one of the `opencode.json` files wins over the model in the helper's own file.

## Limits

- Helpers of your own must be in the project. Keiko does not take them from the file for all projects.
- Permissions, model providers and plugins in these files have no effect. The permissions of the task apply to every helper.
- A helper that brings its own permission or tool restrictions is not offered. Keiko then names the helper and the reason.
- Changes apply to the next task you start.
