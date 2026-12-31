// A `.keiko` folder can arrive with a cloned repository or an unpacked archive. Keiko uses one only
// when it created it, when it is the person's own profile folder, or when the person says so.

import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../tests/support/activity-log-proof.js";
import {
  emitStateFolderDecision,
  emitStateFolderRemembered,
  runCliInTrustedStateFolder,
  runInTrustedStateFolder,
  type StateFolderTrustDeps,
} from "./state-folder-trust.js";
import { cliCommandNames } from "./runner.js";
import { isForeignMark, KEIKO_STATE_FILES, scanRuntimeState } from "./state-paths.js";

// One file the account may not read, on every system and for root as well.
const unreadable = vi.hoisted(() => ({ path: "", refused: 0 }));
vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  const read = (
    ...given: Parameters<typeof real.readFileSync>
  ): ReturnType<typeof real.readFileSync> => {
    if (unreadable.path !== "" && given[0] === unreadable.path) {
      unreadable.refused += 1;
      throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
    }
    return real.readFileSync(...given);
  };
  return { ...real, readFileSync: read };
});

// The log takes a turn longer, as on a first use: what does not wait for its line is caught.
vi.mock("./runner.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./runner.js")>();
  const later: typeof real.runWithDeferredSecurityLog = async (...given) => {
    await new Promise((turn) => setImmediate(turn));
    return real.runWithDeferredSecurityLog(...given);
  };
  return { ...real, runWithDeferredSecurityLog: later };
});

const terminal = vi.hoisted(() => ({ answer: "", closed: 0 }));
vi.mock("node:readline/promises", () => ({
  createInterface: (): object => ({
    question: (): Promise<string> => Promise.resolve(terminal.answer),
    close: (): void => {
      terminal.closed += 1;
    },
  }),
}));

let root = "";
let home = "";
let project = "";
let ran: (readonly string[])[] = [];
let asked = 0;
let said = "";
let stateDirSeen: (string | undefined)[] = [];

// A standard account on Windows may not make a link to a file.
function mayLinkToFile(): boolean {
  const folder = mkdtempSync(join(tmpdir(), "keiko-link-"));
  try {
    symlinkSync(join(folder, "target"), join(folder, "link"));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EPERM") return false;
    throw error;
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "keiko-trust-")));
  home = join(root, "home");
  project = join(home, "work", "project");
  mkdirSync(project, { recursive: true });
  ran = [];
  asked = 0;
  said = "";
  stateDirSeen = [];
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const io = {
  out: (text: string): void => {
    said += text;
  },
  err: (text: string): void => {
    said += text;
  },
};

interface Options {
  readonly cwd?: string;
  readonly answer?: string;
  readonly env?: Record<string, string>;
  readonly creates?: boolean;
  /** What the command, or the code it runs, does in the start folder. */
  readonly does?: (cwd: string) => void | Promise<void>;
  readonly result?: number;
  readonly platform?: NodeJS.Platform;
}

function keiko(args: readonly string[], options: Options = {}): Promise<number> {
  const cwd = options.cwd ?? project;
  const deps: StateFolderTrustDeps = {
    cwd,
    home,
    platform: options.platform ?? "linux",
    interactive: options.answer !== undefined,
    ask: (question) => {
      asked += 1;
      said += question;
      return Promise.resolve(options.answer ?? "");
    },
    run: async (passed, _io, env) => {
      ran.push(passed);
      stateDirSeen.push(env.KEIKO_STATE_DIR);
      if (options.creates === true) keepRecord(cwd);
      await options.does?.(cwd);
      return options.result ?? 0;
    },
  };
  return runInTrustedStateFolder(args, io, options.env ?? {}, deps);
}

// What a command of Keiko's own leaves behind.
function keepRecord(folder: string): void {
  mkdirSync(join(folder, ".keiko", "evidence"), { recursive: true });
}

// What a repository or an archive brings.
function plant(folder: string = project): string {
  const state = join(folder, ".keiko");
  mkdirSync(join(state, "ui"), { recursive: true });
  writeFileSync(join(state, "ui", "keiko.config.json"), "{}");
  return state;
}

function listing(folder: string): readonly string[] {
  return readdirSync(folder, { recursive: true, encoding: "utf8" }).sort((a, b) =>
    a.localeCompare(b, "en-US"),
  );
}

function profileLog(): string {
  const logs = join(home, ".keiko", "logs");
  if (!existsSync(logs)) return "";
  return readdirSync(logs, { recursive: true, encoding: "utf8" })
    .filter((name) => name.endsWith(".log") || name.endsWith(".jsonl"))
    .map((name) => readFileSync(join(logs, name), "utf8"))
    .join("");
}

describe("a state folder Keiko does not recognise", () => {
  it.each(["start", "stop", "status", "restart", "ui", "launcher", "repair", "uninstall"])(
    "stops %s without a terminal and leaves the folder as it was",
    async (command) => {
      const state = plant();
      const before = listing(state);

      await expect(keiko([command])).resolves.toBe(1);

      expect(ran).toEqual([]);
      expect(listing(state)).toEqual(before);
      expect(said).toContain("--trust-folder");
      // Whatever the line breaks: these are sentences a person reads.
      const read = said.replace(/\s+/gu, " ");
      expect(read).toContain("may hold Keiko data");
      expect(read).toContain("Keiko does not recognise it yet");
      // For most people it is their own folder, from an earlier version: nothing may ask them to
      // delete it or claim that Keiko never made it. One downloaded again is not.
      expect(read).toContain("have not replaced or downloaded the folder again since");
      expect(read).toContain("it is most likely yours");
      expect(read).toContain("nicht ersetzt oder neu heruntergeladen");
      expect(read).toContain("sehr wahrscheinlich dein eigener");
      expect(read).not.toMatch(/delete|löschen|did not create|nicht angelegt/iu);
      expect(profileLog()).toContain("security.state-folder.trust");
      expect(profileLog()).toContain("no-terminal");
    },
  );

  it.each(["", "n", "nein", "maybe"])("does not run after the answer %j", async (answer) => {
    plant();
    await expect(keiko(["start"], { answer })).resolves.toBe(1);
    expect(asked).toBe(1);
    expect(ran).toEqual([]);
    expect(profileLog()).toContain("declined");
  });

  it.each(["y", "Yes", "j", "JA"])("runs after %s and does not ask again", async (answer) => {
    plant();
    await expect(keiko(["start"], { answer })).resolves.toBe(0);
    await expect(keiko(["status"])).resolves.toBe(0);
    expect(asked).toBe(1);
    expect(ran).toEqual([["start"], ["status"]]);
  });

  it("is accepted by --trust-folder, which the command itself never sees", async () => {
    plant();
    await expect(keiko(["start", "--trust-folder", "--open"])).resolves.toBe(0);
    await expect(keiko(["stop"])).resolves.toBe(0);
    expect(ran).toEqual([["start", "--open"], ["stop"]]);
  });

  it("is asked about again after it moved", async () => {
    plant();
    await keiko(["start"], { answer: "y" });
    const moved = join(home, "work", "renamed");
    renameSync(project, moved);
    await expect(keiko(["start"], { cwd: moved })).resolves.toBe(1);
  });

  it("is not opened by a copy of another folder's mark", async () => {
    plant();
    await keiko(["start"], { answer: "y" });
    const other = join(home, "work", "other");
    cpSync(project, other, { recursive: true });
    await expect(keiko(["start"], { cwd: other })).resolves.toBe(1);
  });

  it("is asked about when the profile list is damaged", async () => {
    plant();
    await keiko(["start"], { answer: "y" });
    writeFileSync(join(home, ".keiko", "trusted-folders"), "{damaged");
    await expect(keiko(["start"])).resolves.toBe(1);
  });

  it("is refused when it is a link, also with --trust-folder", async () => {
    mkdirSync(join(root, "target"));
    symlinkSync(join(root, "target"), join(project, ".keiko"), "junction");
    await expect(keiko(["start", "--trust-folder"])).resolves.toBe(1);
    await expect(keiko(["start"], { answer: "y" })).resolves.toBe(1);
    expect(asked).toBe(0);
    expect(ran).toEqual([]);
    expect(profileLog()).toContain("linked-refused");
    expect(listing(join(root, "target"))).toEqual([]);
  });
});

describe("remembering a folder", () => {
  it("gives a folder a new mark when it is accepted at a new place", async () => {
    plant();
    await keiko(["start"], { answer: "y" });
    const mark = readFileSync(join(project, ".keiko", "state-id"), "utf8");
    const moved = join(home, "work", "renamed");
    renameSync(project, moved);
    await expect(keiko(["start"], { cwd: moved, answer: "y" })).resolves.toBe(0);
    expect(readFileSync(join(moved, ".keiko", "state-id"), "utf8")).not.toBe(mark);
  });

  it.skipIf(!mayLinkToFile())(
    "replaces a mark that is a link and never writes through it",
    async () => {
      const state = plant();
      const elsewhere = join(root, "elsewhere");
      writeFileSync(elsewhere, "kept");
      symlinkSync(elsewhere, join(state, "state-id"));
      await expect(keiko(["start", "--trust-folder"])).resolves.toBe(0);
      expect(readFileSync(elsewhere, "utf8")).toBe("kept");
      await expect(keiko(["start"])).resolves.toBe(0);
    },
  );

  // A link to a folder, which every Windows account may make. It cannot always be replaced there.
  it("never writes into a folder its mark is a junction to", async () => {
    const state = plant();
    const elsewhere = join(root, "elsewhere");
    mkdirSync(elsewhere);
    symlinkSync(elsewhere, join(state, "state-id"), "junction");
    await expect(keiko(["start", "--trust-folder"])).resolves.toBe(0);
    expect(listing(elsewhere)).toEqual([]);
  });

  it("says when it cannot remember, and still runs the accepted command", async () => {
    plant();
    mkdirSync(join(home, ".keiko", "trusted-folders"), { recursive: true });
    await expect(keiko(["start", "--trust-folder"])).resolves.toBe(0);
    expect(ran).toEqual([["start"]]);
    expect(said).toContain("could not be remembered");
    expect(profileLog()).toContain("record-failed");
  });

  it.each(["darwin", "freebsd"] as const)("asks once on %s as well", async (platform) => {
    plant();
    await expect(keiko(["start"], { platform, answer: "y" })).resolves.toBe(0);
    await expect(keiko(["start"], { platform })).resolves.toBe(0);
    expect(asked).toBe(1);
  });
});

describe("a folder name with control characters", () => {
  it.skipIf(process.platform === "win32").each([
    ["without a terminal", {}],
    ["in the question", { answer: "n" }],
  ])("keeps a folder name from repainting the report %s", async (_case, options) => {
    const forged = join(home, "work", "a\u001b[2Kremoved: all");
    plant(forged);

    await expect(keiko(["status"], { ...options, cwd: forged })).resolves.toBe(1);

    expect(said).toContain("a?[2Kremoved: all");
    expect(said).not.toContain("\u001b");
  });
});

describe("the program's own entry", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  // These commands judge the link of a `logs` folder only; the gate is what keeps them out of a
  // linked `.keiko` that arrived with a repository.
  it.each([
    ["support", "export"],
    ["support", "incident", "report"],
    ["support", "query", "--op", "cli.command.started"],
    ["task-workspace", "health"],
  ])("refuses a linked folder before %s %s runs", async (...args) => {
    mkdirSync(join(root, "target"));
    symlinkSync(join(root, "target"), join(project, ".keiko"), "junction");
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    vi.spyOn(process, "cwd").mockReturnValue(project);

    await expect(runCliInTrustedStateFolder(args, io, {})).resolves.toBe(1);

    expect(said).toContain("is a link");
    expect(said).toContain("real\nfolder in its place");
    expect(readdirSync(join(root, "target"))).toEqual([]);
  });

  it("passes a meta command straight through", async () => {
    await expect(runCliInTrustedStateFolder(["--version"], io, {})).resolves.toBe(0);
    expect(said).toContain("keiko ");
  });

  it("asks on the terminal before a command reads a planted folder", async () => {
    plant();
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    vi.spyOn(process, "cwd").mockReturnValue(project);
    const inputWasTerminal = process.stdin.isTTY;
    const errorWasTerminal = process.stderr.isTTY;
    process.stdin.isTTY = true;
    process.stderr.isTTY = true;
    terminal.answer = "n";
    try {
      await expect(runCliInTrustedStateFolder(["status"], io, {})).resolves.toBe(1);
    } finally {
      process.stdin.isTTY = inputWasTerminal;
      process.stderr.isTTY = errorWasTerminal;
    }
    expect(terminal.closed).toBe(1);
    expect(said).toContain("not used");
  });
});

describe("folders that are used without a question", () => {
  it("one that the run itself creates", async () => {
    await expect(keiko(["run", "task"], { creates: true })).resolves.toBe(0);
    await expect(keiko(["start"])).resolves.toBe(0);
    expect(asked).toBe(0);
  });

  it("one that `ui` creates, before it keeps running", async () => {
    let marked = false;
    const deps: StateFolderTrustDeps = {
      cwd: project,
      home,
      platform: "linux",
      interactive: false,
      ask: () => Promise.resolve(""),
      run: () => {
        marked = existsSync(join(project, ".keiko", "state-id"));
        return 0;
      },
    };
    await runInTrustedStateFolder(["ui"], io, {}, deps);
    expect(marked).toBe(true);
  });

  it("the profile folder and the launcher folder", async () => {
    plant(home);
    const launcherDir = join(home, ".local", "share", "applications");
    plant(launcherDir);
    await expect(keiko(["start"], { cwd: home })).resolves.toBe(0);
    await expect(keiko(["start"], { cwd: launcherDir })).resolves.toBe(0);
  });

  it("the folder an update in the app restarts with", async () => {
    const state = plant();
    const restart = ["restart", "--port", "1983", "--host", "127.0.0.1", "--state-dir", state];
    await expect(keiko(restart)).resolves.toBe(0);
    await expect(keiko(["status"])).resolves.toBe(0);
  });

  it("the folder named by KEIKO_STATE_DIR", async () => {
    const state = plant();
    await expect(keiko(["status"], { env: { KEIKO_STATE_DIR: state } })).resolves.toBe(0);
  });

  it.each([
    [["start", "--help"]],
    [["launcher", "-h"]],
    [["support", "analyze", "report.json"]],
    [["portable", "status"]],
    [["--version"]],
    [["no-such-command"]],
  ])("any folder for %j, which gets the profile's folder instead", async (args) => {
    plant();
    await expect(keiko(args)).resolves.toBe(0);
    expect(stateDirSeen).toEqual([join(home, ".keiko")]);
    expect(asked).toBe(0);
  });
});

describe("every command of the program", () => {
  const commands = cliCommandNames().filter((name) => name !== "portable");

  it.each(commands)("stops %s before it reads a planted folder", async (command) => {
    const state = plant();
    const before = listing(state);
    await expect(keiko([command])).resolves.toBe(1);
    expect(ran).toEqual([]);
    expect(listing(state)).toEqual(before);
  });

  it.each(commands)("never follows a linked folder for %s", async (command) => {
    mkdirSync(join(root, "target"));
    symlinkSync(join(root, "target"), join(project, ".keiko"), "junction");
    await expect(keiko([command, "--trust-folder"])).resolves.toBe(1);
    expect(listing(join(root, "target"))).toEqual([]);
  });

  it("is not let through by a --help somewhere behind a subcommand", async () => {
    plant();
    await expect(keiko(["launcher", "status", "--help"])).resolves.toBe(1);
  });
});

describe("a folder made while a command runs", () => {
  const settings = (cwd: string): void => {
    mkdirSync(join(cwd, ".keiko", "ui"), { recursive: true });
    writeFileSync(join(cwd, ".keiko", "ui", "keiko.config.json"), "{}");
  };

  it.each(["verify", "run", "gen-tests", "investigate"])(
    "is not trusted when the code %s ran put settings into it",
    async (command) => {
      await expect(keiko([command], { does: settings })).resolves.toBe(0);
      await expect(keiko(["status"])).resolves.toBe(1);
      expect(profileLog()).toContain("foreign-content");
    },
  );

  it("is not trusted while such code is still running", async () => {
    let during = -1;
    await keiko(["verify"], {
      does: async (cwd) => {
        settings(cwd);
        during = await keiko(["status"]);
      },
    });
    expect(during).toBe(1);
  });

  it("is trusted when it holds nothing but the command's records", async () => {
    await expect(keiko(["run"], { creates: true })).resolves.toBe(0);
    await expect(keiko(["status"])).resolves.toBe(0);
    expect(asked).toBe(0);
    expect(profileLog()).toContain("security.state-folder.remember");
  });

  it("is not trusted when a record folder is a link", async () => {
    mkdirSync(join(root, "target"));
    await keiko(["verify"], {
      does: (cwd) => {
        symlinkSync(join(root, "target"), join(cwd, ".keiko", "evidence"), "junction");
      },
    });
    await expect(keiko(["status"])).resolves.toBe(1);
  });

  it("is left alone when the code turned it into a link", async () => {
    mkdirSync(join(root, "target"));
    await keiko(["verify"], {
      does: (cwd) => {
        rmSync(join(cwd, ".keiko"), { recursive: true, force: true });
        symlinkSync(join(root, "target"), join(cwd, ".keiko"), "junction");
      },
    });
    expect(listing(join(root, "target"))).toEqual([]);
    await expect(keiko(["status"])).resolves.toBe(1);
  });

  it("can be used by a second command while the first one runs", async () => {
    let during = -1;
    await keiko(["start"], {
      does: async (cwd) => {
        keepRecord(cwd);
        during = await keiko(["status"]);
      },
    });
    expect(during).toBe(0);
  });

  it("stays trusted when the command fails", async () => {
    const failing = keiko(["start"], {
      does: (cwd) => {
        keepRecord(cwd);
        throw new Error("boom");
      },
    });
    await expect(failing).rejects.toThrow("boom");
    await expect(keiko(["status"])).resolves.toBe(0);
  });

  it.each(["start", "verify", "ui"])("is taken away when %s put nothing into it", async (name) => {
    await expect(keiko([name], { result: 2 })).resolves.toBe(2);
    expect(existsSync(join(project, ".keiko"))).toBe(false);
    const list = join(home, ".keiko", "trusted-folders");
    expect(existsSync(list) ? readFileSync(list, "utf8").trim() : "").toBe("");
  });

  it.each(["status", "audit", "doctor", "init", "uninstall"])(
    "is not made for %s",
    async (name) => {
      let present = true;
      await keiko([name], {
        does: (cwd) => {
          present = existsSync(join(cwd, ".keiko"));
        },
      });
      expect(present).toBe(false);
    },
  );
});

describe("the folder a server runs from", () => {
  type Serving = (onServing: () => void) => number | Promise<number>;
  const answers: Serving = (onServing) => {
    onServing();
    return 0;
  };
  // As in the product: `start` hands its environment to a server process of its own.
  const serve = (
    state: string,
    server: Serving,
    args: readonly string[] = ["restart", "--state-dir", state],
    given: Record<string, string> = {},
    platform: NodeJS.Platform = "linux",
  ): Promise<number> => {
    const common = { cwd: project, home, platform, interactive: false };
    const ask = (): Promise<string> => Promise.resolve("");
    return runInTrustedStateFolder(
      args,
      io,
      { ...given },
      {
        ...common,
        ask,
        run: (_args, _io, env) => {
          const childEnv = { ...env, KEIKO_STATE_DIR: state };
          return runInTrustedStateFolder(["ui"], io, childEnv, {
            ...common,
            ask,
            run: (_uiArgs, _uiIo, uiEnv, onServing) => {
              expect(uiEnv).toEqual({ ...given, KEIKO_STATE_DIR: state });
              return server(onServing);
            },
          });
        },
      },
    );
  };
  const listed = (): string => {
    const list = join(home, ".keiko", "trusted-folders");
    return existsSync(list) ? readFileSync(list, "utf8") : "";
  };
  const elsewhere = (): string => {
    const folder = join(home, "work", "other");
    mkdirSync(folder, { recursive: true });
    return folder;
  };

  // After an update in the app the person may type a command while the restart still opens the
  // browser: from its first answer on, the new Keiko must be found without a question.
  it("is known before the server accepts its first request", async () => {
    const folder = elsewhere();
    const state = plant(folder);
    let atFirstAnswer = "";
    const codes: number[] = [];
    await serve(state, async (onServing) => {
      onServing();
      atFirstAnswer = listed();
      codes.push(await keiko(["restart"], { cwd: folder }), await keiko(["stop"], { cwd: folder }));
      return 0;
    });
    expect(atFirstAnswer).toContain(JSON.stringify(state));
    expect(codes).toEqual([0, 0]);
    expect(asked).toBe(0);
    expect(profileLog()).toContain('"reason":"named"');
  });

  it("is not listed by a server that never accepted a request", async () => {
    const state = plant();
    const before = listing(state);
    await expect(serve(state, () => 1)).resolves.toBe(1);
    await expect(serve(state, () => Promise.reject(new Error("boom")))).rejects.toThrow("boom");
    expect(listed()).toBe("");
    expect(listing(state)).toEqual(before);
    await expect(keiko(["status"])).resolves.toBe(1);
  });

  it("gets one line in the list and one in the log, however often it is served", async () => {
    const state = plant();
    await serve(state, answers);
    const first = listed();
    await serve(state, answers);
    expect(listed()).toBe(first);
    expect(profileLog().match(/"op":"security\.state-folder\.remember"/gu)).toHaveLength(1);
  });

  it("is only used, not listed, when it came from KEIKO_STATE_DIR", async () => {
    const state = plant();
    await serve(state, answers, ["start"], { KEIKO_STATE_DIR: state });
    expect(listed()).toBe("");
    await expect(keiko(["status"])).resolves.toBe(1);
  });

  it("is not marked by the server where no command would find it by itself", async () => {
    const other = elsewhere();
    const own = plant(home);
    const target = join(root, "target");
    mkdirSync(target);
    const linked = join(other, ".keiko");
    symlinkSync(target, linked, "junction");
    const seen: string[] = [];
    for (const folder of [other, own, linked, join(home, "gone", ".keiko")]) {
      // The command that started the server lists what it named once it ends well; 1 keeps it out.
      await serve(folder, (onServing) => {
        onServing();
        seen.push(listed());
        return 1;
      });
    }
    expect(seen).toEqual(["", "", "", ""]);
    expect(listing(other)).toEqual([".keiko"]);
    expect(listing(target)).toEqual([]);
    expect(existsSync(join(own, "state-id"))).toBe(false);
    expect(said).toBe("");
    expect(profileLog()).toBe("");
  });

  it("is on record before the server's command ends", async () => {
    const lastWord: Serving = (onServing) => {
      onServing();
      return 1;
    };
    await expect(serve(plant(), lastWord)).resolves.toBe(1);
    expect(profileLog()).toContain('"reason":"named"');
  });

  it("is found by the server under any spelling the file system takes for .keiko", async () => {
    const seen: string[] = [];
    for (const platform of ["win32", "darwin", "linux"] as const) {
      const folder = join(elsewhere(), platform, ".Keiko");
      mkdirSync(folder, { recursive: true });
      await serve(
        folder,
        (onServing) => {
          onServing();
          seen.push(listed());
          return 1;
        },
        undefined,
        undefined,
        platform,
      );
      rmSync(join(home, ".keiko"), { recursive: true, force: true });
    }
    expect(seen.map((list) => list !== "")).toEqual([true, true, false]);
  });

  it("is not listed by the command that started the server when it is a link", async () => {
    const target = join(root, "target");
    mkdirSync(target);
    const linked = join(elsewhere(), ".keiko");
    symlinkSync(target, linked, "junction");
    await expect(serve(linked, answers)).resolves.toBe(0);
    expect(listing(target)).toEqual([]);
    expect(listed()).toBe("");
  });

  it.each(["--help", "-h"])("is not listed by a command that only prints its %s", async (help) => {
    const state = plant();
    const args = ["start", "--state-dir", state, "--port", "1983", help];
    await expect(keiko(args)).resolves.toBe(0);
    expect(listed()).toBe("");
  });

  it("never ends the server when it cannot even be looked at", async () => {
    const lastWord: Serving = (onServing) => {
      onServing();
      return 1;
    };
    await expect(serve(join(root, "\0", ".keiko"), lastWord)).resolves.toBe(1);
    expect(profileLog()).toContain("record-failed");
  });

  it("never ends the server or the start when its mark is not Keiko's", async () => {
    const state = plant();
    mkdirSync(join(state, "state-id"));
    await expect(serve(state, answers)).resolves.toBe(0);
    expect(said).toContain("could not be remembered");
    expect(profileLog()).toContain("record-failed");
  });
});

describe("a mark that cannot be read", () => {
  afterEach(() => {
    unreadable.path = "";
    unreadable.refused = 0;
  });

  it.each([
    [["status"], 1],
    [["start", "--trust-folder"], 0],
    [["start", "--state-dir", ""], 0],
  ])("vouches for nothing and crashes nothing: %j", async (args, code) => {
    const state = plant();
    unreadable.path = join(state, "state-id");
    writeFileSync(unreadable.path, `${"a".repeat(64)}\n`);
    const command = args.map((arg) => (arg === "" ? state : arg));
    await expect(keiko(command)).resolves.toBe(code);
    expect(ran).toHaveLength(code === 0 ? 1 : 0);
    expect(unreadable.refused).toBeGreaterThan(0);
  });
});

describe("a start that finishes a prepared update", () => {
  const env = (): Record<string, string> => ({ KEIKO_UPDATE_ACTIVATION: "1" });

  // 75 is the activator's "nothing was launched"; any other failure speaks against the version.
  it.each([
    ["without a terminal", {}],
    ["after the answer n", { answer: "n" }],
  ])("does not count a refused folder against the new version %s", async (_case, options) => {
    plant();
    await expect(keiko(["start"], { ...options, env: env() })).resolves.toBe(75);
    expect(ran).toEqual([]);
  });

  it.each([
    ["during an update", env(), 75],
    ["otherwise", {}, 1],
  ])("takes a question ended with Ctrl-C for a no %s", async (_case, given, code) => {
    const state = plant();
    const before = listing(state);
    const run = vi.fn(() => 0);
    const ended = await runInTrustedStateFolder(["start"], io, given, {
      cwd: project,
      home,
      platform: "linux",
      interactive: true,
      ask: () => Promise.reject(new DOMException("Aborted with Ctrl+C", "AbortError")),
      run,
    });
    expect(ended).toBe(code);
    expect(run).not.toHaveBeenCalled();
    expect(said).toContain("not used");
    expect(listing(state)).toEqual(before);
    expect(profileLog()).toContain("declined");
  });
});

describe("a brought or guessed mark", () => {
  it("is replaced, so the same content with it cannot come back unasked", async () => {
    const state = plant();
    writeFileSync(join(state, "state-id"), `${"a".repeat(64)}\n`);
    await expect(keiko(["start", "--trust-folder"])).resolves.toBe(0);
    rmSync(state, { recursive: true, force: true });
    plant();
    writeFileSync(join(state, "state-id"), `${"a".repeat(64)}\n`);
    await expect(keiko(["start"])).resolves.toBe(1);
  });
});

describe("a folder named with --state-dir", () => {
  const other = (): string => {
    const folder = join(home, "documents");
    mkdirSync(folder, { recursive: true });
    return folder;
  };

  it.each(["audit", "support", "status", "repair", "stop"])("is not marked by %s", async (name) => {
    const folder = other();
    await keiko([name, "--state-dir", folder]);
    expect(listing(folder)).toEqual([]);
  });

  it("is not marked by a start that fails", async () => {
    const folder = other();
    await keiko(["start", "--state-dir", folder], { result: 2 });
    expect(listing(folder)).toEqual([]);
  });
});

describe("a profile that cannot be written", () => {
  it("still refuses without a crash and leaves the folder alone", async () => {
    rmSync(home, { recursive: true, force: true });
    mkdirSync(join(root, "work", "project"), { recursive: true });
    writeFileSync(home, "not a folder");
    project = join(root, "work", "project");
    const state = plant();
    const before = listing(state);
    const env: Record<string, string> = {};
    await expect(keiko(["status"], { env })).resolves.toBe(1);
    expect(listing(state)).toEqual(before);
    expect(env.KEIKO_STATE_DIR).toBe(join(home, ".keiko"));
  });

  it("lets a command in a fresh folder finish", async () => {
    mkdirSync(join(home, ".keiko", "trusted-folders"), { recursive: true });
    await expect(keiko(["evaluate"], { creates: true })).resolves.toBe(0);
    expect(said).toContain("could not be remembered");
  });
});

describe("the environment a command gets", () => {
  it("has no empty KEIKO_STATE_DIR, which would name the start folder itself", async () => {
    const env = { KEIKO_STATE_DIR: "" };
    await expect(keiko(["repair"], { env })).resolves.toBe(0);
    expect(stateDirSeen).toEqual([undefined]);
  });

  it("is as it was once the folder is admitted", async () => {
    const env: Record<string, string> = {};
    await expect(keiko(["status"], { env })).resolves.toBe(0);
    expect(env).toEqual({});
  });
});

describe("uninstall", () => {
  it("knows the profile list as Keiko's own file", () => {
    expect(KEIKO_STATE_FILES).toContain("trusted-folders");
  });
});

describe("a named KEIKO_STATE_DIR", () => {
  it.each([["portable", "launch"], ["start", "--help"], ["--version"]])(
    "reaches %s as the person set it",
    async (...args) => {
      const named = join(home, "mine");
      const env = { KEIKO_STATE_DIR: named };
      await expect(keiko(args, { env })).resolves.toBe(0);
      expect(stateDirSeen).toEqual([named]);
      expect(env.KEIKO_STATE_DIR).toBe(named);
    },
  );
});

describe("the person's own files in a folder they named", () => {
  const owned = (folder: string): readonly string[] =>
    scanRuntimeState(folder).files.map((file) => file.relPath);

  it("are not taken for Keiko's marks by name", async () => {
    const folder = join(home, "documents");
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, ".gitignore"), "node_modules\n");
    writeFileSync(join(folder, "state-id"), "my own note\n");
    expect(owned(folder)).toEqual([]);
    await keiko(["start", "--state-dir", folder]);
    expect(readFileSync(join(folder, "state-id"), "utf8")).toBe("my own note\n");
    expect(said).toContain("could not be remembered");
  });

  it("while the marks Keiko wrote are its own", async () => {
    await keiko(["run"], { creates: true });
    const files = owned(join(project, ".keiko"));
    expect(files).toEqual(expect.arrayContaining([".gitignore", "state-id"]));
  });
});

describe("the profile list", () => {
  const list = (): string => join(home, ".keiko", "trusted-folders");

  // Windows allows neither a line break nor a tab in a name, so no folder can carry one there.
  it.skipIf(process.platform === "win32")(
    "cannot be given a second line by a folder's name",
    async () => {
      const evil = join(home, "work", "evil");
      plant(evil);
      const forged = `a\n${"b".repeat(64)}\t${evil}`;
      writeFileSync(join(plant(evil), "state-id"), `${"b".repeat(64)}\n`);
      const nested = join(home, "work", forged);
      mkdirSync(nested, { recursive: true });
      await keiko(["start"], { cwd: nested, creates: true });
      await expect(keiko(["status"], { cwd: evil })).resolves.toBe(1);
    },
  );

  it("is not written over when it cannot be read", async () => {
    mkdirSync(join(home, ".keiko"), { recursive: true });
    const big = "x".repeat(1024 * 1024 + 1);
    writeFileSync(list(), big);
    plant();
    await expect(keiko(["start", "--trust-folder"])).resolves.toBe(0);
    expect(readFileSync(list(), "utf8")).toBe(big);
    expect(said).toContain("could not be remembered");
    expect(profileLog()).toContain("record-failed");
    const failed = profileLog()
      .split("\n")
      .find((line) => line.includes("record-failed"));
    expect(JSON.parse(failed ?? "{}")).toHaveProperty("frames");
  });

  it("is never taken from the start folder, also with an empty home", async () => {
    const state = plant();
    const id = "c".repeat(64);
    writeFileSync(join(state, "state-id"), `${id}\n`);
    writeFileSync(join(state, "trusted-folders"), `${id}\t${JSON.stringify(state)}\n`);
    home = "";
    vi.spyOn(process, "cwd").mockReturnValue(project);
    await expect(keiko(["status"])).resolves.toBe(1);
    vi.restoreAllMocks();
  });
});

describe("files under the names of Keiko's marks", () => {
  const folder = (): string => {
    const named = join(home, "documents");
    mkdirSync(named, { recursive: true });
    return named;
  };
  const kept = (path: string): readonly string[] =>
    scanRuntimeState(path).retained.map((entry) => entry.relPath);

  it("keeps a person's own list of trusted folders", () => {
    const named = folder();
    writeFileSync(join(named, "trusted-folders"), "~/work\n");
    expect(kept(named)).toEqual(["trusted-folders"]);
  });

  it("takes a mark it cannot read, or that is gone, for someone else's instead of stopping", () => {
    expect(isForeignMark("state-id", join(folder(), "state-id"))).toBe(true);
  });

  it.each(["42\n", "deadbeef\n", "abc", ""])(
    "keeps a state-id of the person's own that holds %j",
    async (text) => {
      const named = folder();
      writeFileSync(join(named, "state-id"), text);
      expect(kept(named)).toEqual(["state-id"]);
      await keiko(["start", "--state-dir", named]);
      expect(readFileSync(join(named, "state-id"), "utf8")).toBe(text);
    },
  );

  it("stages nothing beside a folder that holds the mark's name", async () => {
    const state = plant();
    mkdirSync(join(state, "state-id"));
    await keiko(["start", "--trust-folder"]);
    await keiko(["start", "--trust-folder"]);
    expect(listing(state).filter((name) => name.startsWith("state-id"))).toEqual(["state-id"]);
    expect(said).toContain("could not be remembered");
  });

  it("publishes a mark whole and leaves nothing beside it", async () => {
    await keiko(["start"], { creates: true });
    expect(listing(join(project, ".keiko")).filter((name) => name.startsWith("state-id"))).toEqual([
      "state-id",
    ]);
  });

  it("leaves the mark of a listed folder while the list cannot be read", async () => {
    plant();
    await keiko(["start", "--trust-folder"]);
    const mark = readFileSync(join(project, ".keiko", "state-id"), "utf8");
    const list = join(home, ".keiko", "trusted-folders");
    const lines = readFileSync(list, "utf8");
    writeFileSync(list, "x".repeat(1024 * 1024 + 1));
    await keiko(["start", "--trust-folder"]);
    expect(readFileSync(join(project, ".keiko", "state-id"), "utf8")).toBe(mark);
    writeFileSync(list, lines);
    await expect(keiko(["status"])).resolves.toBe(0);
  });

  it("does not delete an ignore file somebody changed while the command ran", async () => {
    await keiko(["start"], {
      does: (cwd) => {
        writeFileSync(join(cwd, ".keiko", ".gitignore"), "mine\n");
      },
    });
    expect(readFileSync(join(project, ".keiko", ".gitignore"), "utf8")).toBe("mine\n");
  });
});

describe("taking a folder back", () => {
  it("leaves one that holds more than the two marks as files", async () => {
    await keiko(["start"], {
      does: (cwd) => {
        const ignore = join(cwd, ".keiko", ".gitignore");
        rmSync(ignore);
        mkdirSync(join(ignore, "kept"), { recursive: true });
      },
    });
    expect(existsSync(join(project, ".keiko", ".gitignore", "kept"))).toBe(true);
  });
});

describe("state folder trust evidence", () => {
  it("persists security.state-folder.remember without the path", () => {
    const events: object[] = [];
    emitStateFolderRemembered({ write: (event): void => void events.push(event) }, "created");

    const record = expectActivityLogProof(
      "security.state-folder.remember.emitted-line",
      formatActivityLogProofLine(events[0] ?? {}),
    );

    expect(record).toMatchObject({ reason: "created", level: "info" });
  });

  it("persists security.state-folder.trust without the path", () => {
    const events: object[] = [];
    emitStateFolderDecision({ write: (event): void => void events.push(event) }, "no-terminal");

    const record = expectActivityLogProof(
      "security.state-folder.trust.emitted-line",
      formatActivityLogProofLine(events[0] ?? {}),
    );

    expect(record).toMatchObject({
      decision: "no-terminal",
      errorKind: "unsafe-target",
      level: "warn",
    });
  });
});
