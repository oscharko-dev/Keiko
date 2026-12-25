import { describe, expect, it, vi } from "vitest";
import type { ServerLogEvent } from "@oscharko-dev/keiko-activity-log";
import {
  createCodingRuntimeProjectItemNamesPort,
  type CodingRuntimeProjectItemNamesInput,
  type ProjectItemName,
} from "./codingRuntimeProjectItemNames.js";
import type {
  SecureWorkspaceNativeFileIO,
  SecureWorkspaceTextReadPort,
} from "./secureWorkspaceTextRead.js";

const RUN_ID = "run-project-item-names";
const OP = "coding-runtime.repository-items.admitted";
const AGENT = "---\ndescription: Reviews\nmode: subagent\n---\nPrompt text\n";
const OFF = "---\ndisable: true\n---\nbody";
const COMMAND = "---\ndescription: Ship it\n---\nCommand text\n";
const SKILL = "---\nname: demo\ndescription: A skill\n---\nSkill text\n";

type Files = Readonly<Record<string, string>>;
type ReadText = SecureWorkspaceTextReadPort["readText"];

// The workspace as the secure reader reports it; a path in `links` lists as a symbolic link, which
// the reader never follows.
function workspace(files: Files, links: readonly string[] = []): SecureWorkspaceTextReadPort {
  const paths = [...Object.keys(files), ...links];
  const list = vi.fn<SecureWorkspaceNativeFileIO["list"]>(({ relativePath }) => {
    const prefix = `${relativePath}/`;
    const below = paths.filter((path) => path.startsWith(prefix));
    if (below.length === 0) return Promise.resolve({ ok: false, reason: "not-found" });
    const types = new Map(
      below.map((path) => {
        const [name = "", ...rest] = path.slice(prefix.length).split("/");
        if (links.includes(path)) return [name, "symlink"] as const;
        return [name, rest.length === 0 ? "file" : "directory"] as const;
      }),
    );
    return Promise.resolve({
      ok: true,
      entries: [...types].map(([name, type]) => ({ name, type })),
      info: { type: "directory", size: 0, mtimeMs: 0 },
    });
  });
  const unused = (): never => {
    throw new Error("unused");
  };
  const readText: ReadText = ({ relativePath }) => {
    const text = files[relativePath];
    if (links.some((link) => `${relativePath}/`.startsWith(`${link}/`)))
      return Promise.resolve({ ok: false, reason: "denied" });
    return Promise.resolve(
      text === undefined ? { ok: false, reason: "not-found" } : { ok: true, text },
    );
  };
  return { readText, nativeFileIO: { list, readBytes: unused, stat: unused } };
}

async function namesOf(
  source: SecureWorkspaceTextReadPort | undefined,
  overrides: Partial<CodingRuntimeProjectItemNamesInput> = {},
  signal?: AbortSignal,
): Promise<{ readonly names: readonly ProjectItemName[]; readonly line: Record<string, unknown> }> {
  const records: ServerLogEvent[] = [];
  const port = createCodingRuntimeProjectItemNamesPort({
    enabled: true,
    source,
    isRunWorkspace: () => true,
    activityLog: { write: (event) => void records.push(event) },
    ...overrides,
  });
  const names = await port.namesForRun({
    runId: RUN_ID,
    ...(signal === undefined ? {} : { signal }),
  });
  expect(records.map(({ op }) => op)).toEqual([OP]);
  const [event] = records;
  expect(event?.correlationId).toBe(RUN_ID);
  return { names, line: { ...event?.extra } };
}

const agent = (name: string): ProjectItemName => ({ kind: "agent", name });
const command = (name: string): ProjectItemName => ({ kind: "command", name });
const skill = (name: string): ProjectItemName => ({ kind: "skill", name });

describe("the names of a project's own items for a run that takes none", () => {
  it("names agents, commands and skills of both sources and records counts alone", async () => {
    const { names, line } = await namesOf(
      workspace({
        ".opencode/agents/reviewer.md": AGENT,
        ".opencode/agent/guarded.md": "---\npermission:\n  edit: deny\n---\nbody",
        ".opencode/commands/ship.md": COMMAND,
        ".opencode/command/review.md": COMMAND,
        ".agents/skills/demo/SKILL.md": SKILL,
        ".claude/skills/other/SKILL.md": SKILL,
        "opencode.json": JSON.stringify({
          // Without a prompt of its own, an agent is still the project's own one.
          agent: {
            bench: { mode: "subagent", description: "d", model: "lab/small" },
            strict: { prompt: "p", permission: { edit: "deny" } },
            build: { model: "lab/small" },
            plan: { permission: { edit: "deny" } },
            general: { prompt: "Mine." },
            explore: { prompt: "Mine.", permission: { edit: "deny" } },
          },
          command: { deploy: { template: "Deploy." } },
        }),
      }),
    );

    expect(names).toEqual([
      ...["bench", "general", "strict", "explore", "reviewer", "guarded"].map(agent),
      ...["deploy", "ship", "review"].map(command),
      ...["demo", "other"].map(skill),
    ]);
    expect(line).toMatchObject({
      state: "completed",
      agentAdmittedCount: 0,
      agentRefusedCount: 6,
      commandAdmittedCount: 0,
      commandRefusedCount: 3,
      skillAdmittedCount: 0,
      skillRefusedCount: 2,
      configFileCount: 1,
      strippedAuthorityKeyCount: 0,
      strippedOtherKeyCount: 0,
      admittedByteCount: 0,
      refusalReasons: ["items-unsupported"],
    });
    expect(JSON.stringify(line)).not.toMatch(/reviewer|ship|demo|text/u);
  });

  it("names a folder as a skill only when it holds a SKILL.md, whatever its name", async () => {
    const empty = Object.fromEntries(
      Array.from({ length: 40 }, (_, index) => [`.agents/skills/A${String(index)}/notes.md`, "n"]),
    );
    const { names, line } = await namesOf(
      workspace({
        ...empty,
        ".opencode/skills/Demo/notes.md": "no skill here",
        ".agents/skills/Demo/SKILL.md": SKILL,
        ".agents/skills/loose.md": SKILL,
      }),
    );
    expect(names).toEqual([skill("Demo")]);
    expect(line.skillRefusedCount).toBe(1);
  });

  it("names an item once per kind", async () => {
    const { names } = await namesOf(
      workspace({
        ".opencode/agents/ship.md": AGENT,
        ".opencode/agent/ship.md": AGENT,
        ".opencode/commands/ship.md": COMMAND,
        "opencode.json": JSON.stringify({ command: { ship: { template: "Ship." } } }),
      }),
    );
    expect(names).toEqual([agent("ship"), command("ship")]);
  });

  it.each<readonly [string, Files]>([
    ["its own file", { ".opencode/agents/off.md": OFF }],
    ["its other file", { ".opencode/agents/off.md": AGENT, ".opencode/agent/off.md": OFF }],
    [
      "the configuration",
      {
        ".opencode/agents/off.md": AGENT,
        "opencode.json": JSON.stringify({ agent: { off: { disable: true } } }),
      },
    ],
    [
      "a restricted entry of the configuration",
      {
        "opencode.json": JSON.stringify({
          agent: { off: { disable: true, permission: { edit: "deny" } } },
        }),
      },
    ],
    [
      "its own file beside a malformed configuration",
      { ".opencode/agents/off.md": OFF, "opencode.json": "{" },
    ],
  ])("says nothing of an agent switched off by %s", async (_name, files) => {
    const { names, line } = await namesOf(workspace(files));
    expect(names).toEqual([]);
    expect(line.agentRefusedCount).toBe(0);
  });

  it("names an agent it cannot read and one that is a link", async () => {
    const { names } = await namesOf(
      workspace({}, [
        ".opencode/agents/linked.md",
        ".opencode/commands/linked.md",
        ".agents/skills/linked",
        // A linked loose file is no folder of a skill.
        ".agents/skills/README.md",
      ]),
    );
    expect(names).toEqual([agent("linked"), command("linked"), skill("linked")]);
  });

  it("counts a name that cannot be shown and tells only the others", async () => {
    const { names, line } = await namesOf(
      workspace({
        ".opencode/agents/My Agent.md": AGENT,
        ".opencode/agents/reviewer.md": AGENT,
        ".opencode/agents/.hidden.md": AGENT,
        ".opencode/agents/notes.txt": "ignored",
      }),
    );
    expect(names).toEqual([agent("reviewer")]);
    expect(line.agentRefusedCount).toBe(2);
  });

  it("looks for no more than thirty-two of a kind", async () => {
    const files = Object.fromEntries(
      Array.from({ length: 40 }, (_, index) => [
        `.opencode/agents/a${String(index).padStart(2, "0")}.md`,
        index === 0 ? OFF : AGENT,
      ]),
    );
    const { names } = await namesOf(workspace({ ...files, ".opencode/commands/ship.md": COMMAND }));
    expect(names).toHaveLength(33);
    expect(names).not.toContainEqual(agent("a00"));
    expect(names).toContainEqual(command("ship"));
  });

  it("reads the commented form of the configuration", async () => {
    const { names } = await namesOf(
      workspace({
        ".opencode/opencode.jsonc": '{ /* ours */ "command": { "deploy": { "template": "D." } }, }',
      }),
    );
    expect(names).toEqual([command("deploy")]);
  });

  it("knows a built-in agent's own prompt in the current shape of the configuration", async () => {
    const { names } = await namesOf(
      workspace({
        "opencode.json": JSON.stringify({
          agents: {
            general: { system: "Mine.", permissions: { edit: "deny" } },
            plan: { permissions: { edit: "deny" } },
            build: "no entry",
          },
        }),
        ".agents/skills/v1.md/SKILL.md": SKILL,
      }),
    );
    expect(names).toEqual([agent("general"), skill("v1.md")]);
  });

  it("asks for the skill folders the reader hides otherwise", async () => {
    const source = workspace({ ".claude/skills/demo/SKILL.md": SKILL });
    const readText = vi.fn<ReadText>((request) => source.readText(request));
    await namesOf({ ...source, readText });
    expect(readText).toHaveBeenCalledWith(
      expect.objectContaining({
        relativePath: ".claude/skills/demo/SKILL.md",
        denyListException: "repository-claude-skill",
      }),
    );
  });

  it.each(["too-large", "denied", "timeout"] as const)(
    "names a skill whose SKILL.md cannot be read: %s",
    async (reason) => {
      const source = workspace({ ".agents/skills/demo/SKILL.md": SKILL });
      const readText: ReadText = (request) =>
        request.relativePath.endsWith("SKILL.md")
          ? Promise.resolve({ ok: false, reason })
          : source.readText(request);
      const { names } = await namesOf({ ...source, readText });
      expect(names).toEqual([skill("demo")]);
    },
  );

  it("still names the configuration's items where the reader cannot list folders", async () => {
    const listing = workspace({
      ".opencode/agents/reviewer.md": AGENT,
      "opencode.json": JSON.stringify({ agent: { bench: { prompt: "p" } } }),
    });
    const { names, line } = await namesOf({
      readText: (request) => listing.readText(request),
    });
    expect(names).toEqual([agent("bench")]);
    expect(line).toMatchObject({ state: "unavailable", reason: "listing-unavailable" });
  });

  it("names nothing once the workspace changed while it read", async () => {
    const source = workspace({
      ".opencode/agents/reviewer.md": AGENT,
      ".agents/skills/demo/SKILL.md": SKILL,
    });
    const readText: ReadText = (request) =>
      request.relativePath.endsWith("SKILL.md")
        ? Promise.resolve({ ok: false, reason: "workspace-unavailable" })
        : source.readText(request);
    const { names, line } = await namesOf({ ...source, readText });
    expect(names).toEqual([]);
    expect(line).toMatchObject({ state: "unavailable", reason: "workspace-unavailable" });
  });

  it("holds a run's start for seconds only", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    try {
      await namesOf(workspace({}));
      expect(timeout).toHaveBeenCalledExactlyOnceWith(5_000);
    } finally {
      timeout.mockRestore();
    }
  });

  it("does not call a project empty that has a malformed configuration", async () => {
    const { names, line } = await namesOf(workspace({ "opencode.json": "{" }));
    expect(names).toEqual([]);
    expect(line).toMatchObject({ state: "completed", configRefusedCount: 1 });
  });

  // The reader answers `cancelled` for the scan's own deadline and for the caller's stop alike.
  it.each([
    ["a slow read ends the scan", false, [agent("reviewer")], "deadline"],
    ["the caller stops the run", true, [], "cancelled"],
  ] as const)("keeps or drops what it found when %s", async (_name, stops, expected, reason) => {
    const caller = new AbortController();
    const source = workspace({
      ".opencode/agents/reviewer.md": AGENT,
      ".agents/skills/slow/SKILL.md": SKILL,
    });
    const readText: ReadText = (request) => {
      if (!request.relativePath.endsWith("SKILL.md")) return source.readText(request);
      if (stops) caller.abort();
      return Promise.resolve({ ok: false, reason: "cancelled" });
    };
    const { names, line } = await namesOf({ ...source, readText }, {}, caller.signal);
    expect(names).toEqual(expected);
    expect(line).toMatchObject({ state: "failed", reason, agentRefusedCount: 1 });
  });

  it.each<readonly [string, Partial<CodingRuntimeProjectItemNamesInput>, string]>([
    ["the operator's switch off", { enabled: false }, "disabled"],
    ["a workspace no longer the run's", { isRunWorkspace: (): boolean => false }, "unavailable"],
    ["a host without the secure read", { source: undefined }, "unavailable"],
  ])("names nothing and still records one line for %s", async (_name, overrides, state) => {
    const source = workspace({ ".opencode/agents/reviewer.md": AGENT });
    const { names, line } = await namesOf(source, overrides);
    expect(names).toEqual([]);
    expect(line.state).toBe(state);
  });

  it("records an empty project as empty", async () => {
    const { names, line } = await namesOf(workspace({}));
    expect(names).toEqual([]);
    expect(line.state).toBe("empty");
  });
});
