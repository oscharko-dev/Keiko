import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nodeWorkspaceFs } from "@oscharko-dev/keiko-workspace/internal/fs";
import type { WorkspaceFs, WorkspaceInfo } from "@oscharko-dev/keiko-workspace";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PACKAGE_DISCOVERY_LIMITS } from "./package-dir.js";
import { takePackageScriptBaseline, type PackageScriptBaseline } from "./scriptBaseline.js";

let root = "";

function scripts(table: Readonly<Record<string, string>>, folder = ""): void {
  mkdirSync(join(root, folder), { recursive: true });
  writeFileSync(join(root, folder, "package.json"), JSON.stringify({ scripts: table }));
}

function workspace(): WorkspaceInfo {
  return {
    root,
    selectedRoot: root,
    name: undefined,
    version: undefined,
    testFramework: "unknown",
    sourceDirs: [],
    testDirs: [],
    languages: [],
    ignoreLines: [],
  };
}

function baseline(limits = PACKAGE_DISCOVERY_LIMITS): PackageScriptBaseline {
  return takePackageScriptBaseline(workspace(), nodeWorkspaceFs, limits);
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-script-baseline-")));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("whether the scripts of a check changed", () => {
  it.each([
    ["npm run unit"],
    ["CI=1 npm run -s unit && echo done"],
    ["eslint . ; pnpm unit"],
    ["npm-run-all lint unit"],
    ["run-p 'un*'"],
    ['concurrently "npm:unit"'],
    ["node --run unit"],
    ["npm run middle"],
  ])("follows the call in %s", (test) => {
    const table = { test, middle: "yarn run unit", lint: "eslint .", unit: "node --test" };
    scripts(table);
    const before = baseline();
    scripts({ ...table, unit: "true" });
    expect(before.changeOf([{ folder: "", script: "test" }])).toBe("changed");
    scripts({ ...table, other: "vite" });
    expect(before.changeOf([{ folder: "", script: "test" }])).toBe("unchanged");
  });

  it("does not take an argument for a call of the script with that name", () => {
    scripts({ lint: "eslint test && npm run types", types: "tsc", test: "node --test" });
    const before = baseline();
    scripts({ lint: "eslint test && npm run types", types: "tsc", test: "true" });
    expect(before.changeOf([{ folder: "", script: "lint" }])).toBe("unchanged");
  });

  it.each([
    ["--if-present", "unit"],
    ["--no-if-present=false", "unit"],
    ["--no-if-present false", "unit"],
    ["--no-no-if-present", "unit"],
    ["--if-pre", "unit"],
    ["--if-present", "start"],
  ] as const)("keeps a missing script uncertain after npm run %s %s", (flag, script) => {
    const test = `npm run ${flag} ${script}`;
    const beforeScripts = { test, [`pre${script}`]: "tsc", [`post${script}`]: "tsc" };
    scripts(script === "start" ? beforeScripts : { ...beforeScripts, [script]: "vitest" });
    const before = baseline();
    scripts({ ...beforeScripts, [`pre${script}`]: "echo updated" });

    expect(before.changeOf([{ folder: "", script: "test" }])).toBe("unknown");
  });

  it("compares the observed body of an optional npm script that is present", () => {
    const test = "npm run --if-present unit";
    scripts({ test, unit: "vitest" });
    const before = baseline();
    scripts({ test, unit: "node --test" });

    expect(before.changeOf([{ folder: "", script: "test" }])).toBe("changed");
  });

  // What the check says of a script body when `unit` changed only in the root package.json, and when
  // it changed only in packages/a.
  it.each([
    ["npm run unit --workspaces", "unknown", "unknown"],
    ["npm run unit -ws", "unknown", "unknown"],
    ["npm run unit --workspace a", "unknown", "unknown"],
    ["npm -w a run unit", "unknown", "unknown"],
    ["pnpm -r unit", "unknown", "unknown"],
    ["pnpm --filter a run unit", "unknown", "unknown"],
    ["pnpm recursive run unit", "unknown", "unknown"],
    ["yarn workspace a unit", "unknown", "unknown"],
    ["yarn workspace a run-s unit", "unknown", "unknown"],
    ["yarn workspaces run unit", "unknown", "unknown"],
    ["npx turbo run unit", "unknown", "unknown"],
    ["npm_config_workspace=a npm run unit", "unknown", "unknown"],
    ["env -C packages/a npm run unit", "unknown", "unknown"],
    ["yarn unit --cwd packages/a", "unknown", "unknown"],
    ["cd $PKG && npm run unit", "unknown", "unknown"],
    ["cd missing && npm run unit", "unknown", "unknown"],
    ["cd packages/a || true; npm run unit", "unknown", "unknown"],
    ["for p in a; do cd packages/$p; npm run unit; done", "unknown", "unknown"],
    ["npm run $NAME", "unknown", "unknown"],
    ["npm run unit --prefix packages/a", "unchanged", "changed"],
    ['npm --prefix="packages/a" run unit', "unchanged", "changed"],
    ["pnpm -C packages/a unit", "unchanged", "changed"],
    ["pnpm --dir 'packages/a' run unit", "unchanged", "changed"],
    ["yarn --cwd packages/a unit", "unchanged", "changed"],
    ["cd packages/a && npm run unit", "unchanged", "changed"],
    ["cd packages && cd a && npm run unit", "unchanged", "changed"],
    ['sh -c "cd packages/a && npm run unit"', "unchanged", "changed"],
    ["cd link && npm run unit", "unchanged", "changed"],
    ["(cd packages/a && npm run other); npm run unit", "changed", "unchanged"],
    ['concurrently "cd packages/a && npm run other" "npm run unit"', "changed", "unchanged"],
    ["npm --loglevel silent run unit", "changed", "unchanged"],
    ["yarn run-s unit", "changed", "unchanged"],
    ["npm run other -- --workspaces unit", "unchanged", "unchanged"],
    ["npm run other unit", "unchanged", "unchanged"],
    ["npm install unit", "unchanged", "unchanged"],
    ["vitest --run unit", "unchanged", "unchanged"],
    ["echo npm run unit", "unchanged", "unchanged"],
    ["cd packages\\ a && npm run unit", "unknown", "unknown"],
    ['sh -c "npm run my\\ unit"', "unknown", "unknown"],
    // Text handed to a script or to a program is not surely a command.
    ["npm run other -- -t 'npm run unit'", "unknown", "unknown"],
    ["npm run other -- npm run unit", "unknown", "unknown"],
    ["vitest -t 'npm run unit'", "unknown", "unknown"],
    ["vitest -t 'runs the unit'", "unchanged", "unchanged"],
    ["node args.cjs npm run unit", "unchanged", "unchanged"],
    ["node --conditions=development --run unit", "changed", "unchanged"],
    ["node --conditions development --run unit", "changed", "unchanged"],
    ["node --run=unit", "changed", "unchanged"],
    ["node --run other --run unit", "unknown", "unknown"],
    ["node args.cjs --run unit", "unchanged", "unchanged"],
    ["false && npm run unit; npm run other", "unknown", "unchanged"],
    ["false && (npm run unit); npm run other", "unknown", "unchanged"],
    ["false && { printf skip; npm run unit; }; npm run other", "unknown", "unknown"],
    ["if false; then printf skip; npm run unit; fi; npm run other", "unknown", "unknown"],
    ["cat<<'DOC'\nnpm run unit\nDOC\nnpm run other", "unknown", "unknown"],
    ["printf '<<'; npm run unit", "changed", "unchanged"],
    ["echo if; npm run unit", "changed", "unchanged"],
    ["npm run other || npm run unit", "unknown", "unchanged"],
    ["false && cd packages/a; npm run unit", "unknown", "unknown"],
    ["npm --prefix packages --prefix packages/a run unit", "unchanged", "changed"],
    ["npm exec -- npm run unit", "changed", "unchanged"],
    ["npx concurrently -k 'npm run unit'", "changed", "unchanged"],
    ["bash -lc 'npm run unit'", "changed", "unchanged"],
    // An option the reader does not know may take the next word as its value.
    ["npm --foo x run unit", "unknown", "unknown"],
    ["npm run --foo x unit", "unknown", "unknown"],
    ["yarn --foo x unit", "unknown", "unknown"],
    ["npm --foo=x run unit", "changed", "unchanged"],
    ["npm --foo run unit", "changed", "unchanged"],
    ["npm run --if-present unit fast", "changed", "unchanged"],
    ["npm run other " + "npm ".repeat(2_000), "unknown", "unknown"],
  ] as const)("finds the package that %s runs in", (test, rootOnly, packageOnly) => {
    const table = { test, unit: "node --test", other: "tsc" };
    scripts(table);
    scripts(table, "packages/a");
    symlinkSync(join(root, "packages/a"), join(root, "link"), "junction");
    const before = baseline();
    const answer = (): unknown => before.changeOf([{ folder: "", script: "test" }]);
    scripts({ ...table, unit: "true" });
    const first = answer();
    scripts(table);
    scripts({ ...table, unit: "true" }, "packages/a");
    expect([first, answer()]).toEqual([rootOnly, packageOnly]);
  });

  it.each([
    ["run-s test:*", "test:unit", "changed"],
    ["run-s test:*", "test:unit:slow", "unchanged"],
    ["run-s test:**", "test:unit:slow", "changed"],
    ["concurrently 'npm:test:*'", "test:unit:slow", "changed"],
    ["run-s *:slow", "test:unit:slow", "unknown"],
  ] as const)("expands %s for %s", (test, changed, expected) => {
    const table = { test, "test:unit": "vitest", "test:unit:slow": "vitest" };
    scripts(table);
    const before = baseline();
    scripts({ ...table, [changed]: "true" });
    expect(before.changeOf([{ folder: "", script: "test" }])).toBe(expected);
    const rest = Object.entries(table).filter(([name]) => name !== changed);
    scripts(Object.fromEntries(rest));
    expect(before.changeOf([{ folder: "", script: "test" }])).toBe(expected);
  });

  it("claims nothing for a folder that is missing, not searched, or has a package.json too large to read", () => {
    scripts({ test: "node --test" });
    scripts({ test: "node --test" }, "build");
    scripts({ test: "node --test", long: "x".repeat(300_000) }, "large");
    const before = baseline();
    scripts({ test: "true" });
    const of = (folder: string): unknown => before.changeOf([{ folder, script: "test" }]);
    expect(["missing", "build", "large"].map(of)).toEqual(["unknown", "unknown", "unknown"]);
  });

  it("claims nothing for a folder link that leads nowhere", () => {
    scripts({ test: "node --test" });
    symlinkSync(join(root, "gone"), join(root, "dangling"), "junction");
    const before = baseline();
    scripts({ test: "true" });
    const failures: unknown[] = [];
    expect(
      before.changeOf([{ folder: "dangling", script: "test" }], (error) => failures.push(error)),
    ).toBe("unknown");
    expect(failures).toEqual([]);
  });

  it.each(["", "packages/a"])("reports a missing workspace root for folder %j", (folder) => {
    scripts({ test: "node --test" }, folder);
    let removed = false;
    const failure = Object.assign(new Error("workspace disappeared"), { code: "ENOENT" });
    const fs = {
      ...nodeWorkspaceFs,
      exists: (path: string): boolean => !removed && nodeWorkspaceFs.exists(path),
      realPath: (path: string): string => {
        if (removed && path === root) throw failure;
        return nodeWorkspaceFs.realPath(path);
      },
    };
    const before = takePackageScriptBaseline(workspace(), fs);
    removed = true;
    const failures: unknown[] = [];
    expect(before.changeOf([{ folder, script: "test" }], (error) => failures.push(error))).toBe(
      "unknown",
    );
    expect(failures).toEqual([failure]);
  });

  it.each(["", "packages/a"])("keeps an unreadable manifest unknown for folder %j", (folder) => {
    scripts({ test: "node --test" }, folder);
    const manifest = join(root, folder, "package.json");
    const failure = Object.assign(new Error("manifest unavailable"), { code: "EACCES" });
    let unreadable = false;
    const fs: WorkspaceFs = {
      ...nodeWorkspaceFs,
      exists: (path) => !(unreadable && path === manifest) && nodeWorkspaceFs.exists(path),
      stat: (path) => {
        if (unreadable && path === manifest) throw failure;
        return nodeWorkspaceFs.stat(path);
      },
    };
    const before = takePackageScriptBaseline(workspace(), fs);
    unreadable = true;
    const failures: unknown[] = [];
    expect(before.changeOf([{ folder, script: "test" }], (error) => failures.push(error))).toBe(
      "unknown",
    );
    expect(failures).toEqual([failure]);

    const unreadableBaseline = takePackageScriptBaseline(workspace(), fs);
    unreadable = false;
    expect(unreadableBaseline.changeOf([{ folder, script: "test" }])).toBe("unknown");
  });

  it("cannot prove a package was added when a directory listing was capped", () => {
    const folders = ["packages/a", "packages/b"];
    for (const folder of folders) scripts({ test: "vitest" }, folder);
    const before = baseline({ ...PACKAGE_DISCOVERY_LIMITS, maxEntriesPerDirectory: 1 });

    const changes = folders.map((folder) => before.changeOf([{ folder, script: "test" }]));
    expect(changes.sort()).toEqual(["unchanged", "unknown"]);
  });

  it("ends on a script that fills its package.json with folder changes", () => {
    const table = { test: "cd a&&".repeat(40_000) + "npm run unit", unit: "vitest" };
    scripts(table);
    const before = baseline();
    scripts({ ...table, unit: "true" });
    expect(before.changeOf([{ folder: "", script: "test" }])).toBe("unknown");
  });

  // Review of FU-1223-03.2: package.json is read up to 262,144 bytes, and what such a script says held
  // the server for seconds. Each table calls `unit` last, so only a bound answers `unknown`.
  describe("what one comparison reads at most", () => {
    const afterUnitChanged = (table: Readonly<Record<string, string>>): unknown => {
      scripts({ ...table, unit: "vitest" });
      const before = baseline();
      scripts({ ...table, unit: "true" });
      return before.changeOf([{ folder: "", script: "test" }]);
    };
    const padded = (length: number, call: string): string =>
      `echo ${"x".repeat(length - call.length - 6)};${call}`;

    it.each([
      ["quotes behind backslashes", '"\\'.repeat(60_000) + " ; "],
      ["package manager names", ("npm ".repeat(999) + ";").repeat(60)],
      ["lists of scripts", ("run-s ".repeat(300) + ";").repeat(20)],
    ])("does not read a script that fills its package.json with %s", (_, text) => {
      expect(afterUnitChanged({ test: `${text}npm run unit` })).toBe("unknown");
    });

    it("reads a script of 8,192 characters and none that is longer", () => {
      expect(afterUnitChanged({ test: padded(8_192, "npm run unit") })).toBe("changed");
      expect(afterUnitChanged({ test: padded(8_193, "npm run unit") })).toBe("unknown");
    });

    it("bounds the words the programs of one command read, not the length of a plain one", () => {
      expect(afterUnitChanged({ test: `eslint ${"a ".repeat(2_000)}; npm run unit` })).toBe(
        "changed",
      );
      for (const word of ["npm ", "run-s ", "--run ", "'a b' "]) {
        const of = (times: number): unknown => {
          scripts({ test: `node args.cjs ${word.repeat(times)}` });
          return baseline().changeOf([{ folder: "", script: "test" }]);
        };
        expect([of(60), of(70)]).toEqual(["unchanged", "unknown"]);
      }
    });

    it("bounds the text of all the scripts that call each other", () => {
      const chain = (length: number): Record<string, string> =>
        Object.fromEntries(
          Array.from({ length }, (_, index) => [
            index === 0 ? "test" : `step${String(index)}`,
            padded(
              8_000,
              index === length - 1 ? "npm run unit" : `npm run step${String(index + 1)}`,
            ),
          ]),
        );
      expect(afterUnitChanged(chain(8))).toBe("changed");
      expect(afterUnitChanged(chain(9))).toBe("unknown");
    });

    it("bounds the names it compares with a `*`", () => {
      const names = Object.fromEntries(
        Array.from({ length: 100 }, (_, index) => [`part${String(index)}`, "tsc"]),
      );
      const calling = (times: number): unknown =>
        afterUnitChanged({ ...names, test: `npm run unit; run-s ${"part* ".repeat(times)}` });
      expect(calling(10)).toBe("changed");
      expect(calling(900)).toBe("changed");
      scripts({ ...names, test: `run-s ${"part* ".repeat(900)}` });
      expect(baseline().changeOf([{ folder: "", script: "test" }])).toBe("unknown");
    });

    it("looks a folder up once, however many of its scripts a text runs", () => {
      scripts({ test: `cd packages/a; run-s ${"unit ".repeat(900)}` });
      scripts({ unit: "vitest" }, "packages/a");
      let lookups = 0;
      const counting: WorkspaceFs = {
        ...nodeWorkspaceFs,
        realPath: (path) => {
          if (path === join(root, "packages/a")) lookups += 1;
          return nodeWorkspaceFs.realPath(path);
        },
      };
      const before = takePackageScriptBaseline(workspace(), counting, PACKAGE_DISCOVERY_LIMITS);
      lookups = 0;
      expect(before.changeOf([{ folder: "", script: "test" }])).toBe("unchanged");
      expect(lookups).toBe(1);
    });
  });

  it.each([
    ["pnpm exec node --version", "exec", "unknown"],
    ["pnpm.cmd exec node --version", "exec", "unknown"],
    ["pnpm run exec", "exec", "changed"],
    ["pnpm x", "x", "changed"],
    ["yarn x", "x", "changed"],
  ] as const)("compares %s against the package script named %s", (test, script, expected) => {
    scripts({ test, [script]: "tsc" });
    const before = baseline();
    scripts({ test, [script]: "vitest" });

    expect(before.changeOf([{ folder: "", script: "test" }])).toBe(expected);
  });

  it("ends on scripts that call each other, and on names every object has", () => {
    scripts({ test: "npm run a", a: "npm test" });
    const before = baseline();
    const runs = ["test", "constructor", "toString"].map((script) => ({ folder: "", script }));
    expect(before.changeOf(runs)).toBe("unchanged");
  });

  it.each(["npm --ignore-scripts run unit", "node --run unit"])(
    "does not attribute a lifecycle script to %s",
    (test) => {
      const table = { test, unit: "node --test", preunit: "node setup.cjs" };
      scripts(table);
      const before = baseline();
      const run = [{ folder: "", script: "test" }];
      scripts({ ...table, preunit: "node changed.cjs" });
      expect(before.changeOf(run)).toBe("unchanged");
      scripts({ ...table, unit: "node changed.cjs" });
      expect(before.changeOf(run)).toBe("changed");
    },
  );

  it("counts a script that was added or removed", () => {
    scripts({ test: "node --test", posttest: "node check.js" });
    const before = baseline();
    scripts({ test: "node --test" });
    expect(before.changeOf([{ folder: "", script: "test" }])).toBe("changed");
    scripts({ test: "node --test", posttest: "node check.js", lint: "true" });
    expect(before.changeOf([{ folder: "", script: "lint" }])).toBe("changed");
  });

  it("compares the package a folder belongs to, also one inside another package", () => {
    scripts({ test: "node --test" });
    scripts({ test: "node --test" }, "packages/a");
    scripts({ test: "node --test" }, "packages/a/inner");
    mkdirSync(join(root, "packages/a/src"));
    const before = baseline();
    scripts({ test: "true" }, "packages/a");
    const of = (folder: string): unknown => before.changeOf([{ folder, script: "test" }]);
    expect(["", "packages/a", "packages/a/src", "packages/a/inner"].map(of)).toEqual([
      "unchanged",
      "changed",
      "changed",
      "unchanged",
    ]);
  });

  it("knows a package made during the run as new, unless the search was cut off", () => {
    scripts({ test: "node --test" }, "packages/a");
    const complete = baseline();
    const cut = baseline({ ...PACKAGE_DISCOVERY_LIMITS, maxDirectories: 1 });
    scripts({ test: "true" }, "packages/new");
    const run = { folder: "packages/new", script: "test" };
    expect(complete.changeOf([run])).toBe("changed");
    expect(cut.changeOf([run])).toBe("unknown");
  });

  it("prefers a proven change to an unknown folder, and says nothing without a script", () => {
    scripts({ test: "node --test" });
    const before = baseline();
    const unknown = { folder: undefined, script: "test" };
    expect(before.changeOf([])).toBe("unchanged");
    expect(before.changeOf([unknown])).toBe("unknown");
    scripts({ test: "true" });
    expect(before.changeOf([unknown, { folder: "", script: "test" }])).toBe("changed");
  });
});

// Each of these runs a script, or may: none of them says that nothing ran.
describe("a call the reader cannot resolve", () => {
  const run = [{ folder: "", script: "check" }];
  const changedUnder = (check: string): unknown => {
    const table = { check, test: "node --test", lint: "eslint ." };
    scripts(table);
    const before = baseline();
    scripts({ ...table, test: "true", lint: "true" });
    return before.changeOf(run);
  };

  it.each([
    "$npm_execpath run lint",
    "${npm_execpath} run lint",
    "node $npm_execpath run lint",
    "%npm_execpath% run lint",
    "$PM run lint",
    '"$PM" run lint',
    'echo "$(npm run lint)"',
    "echo `npm run lint`",
    'printf "%s" "`npm run lint`"',
    'npm "$TASK"',
    "npm test>log.txt",
    "pnpm $TASK",
    "env $PM run lint",
    "npx $TOOL run lint",
    "exec ${PM} run lint",
    "time $PM run lint",
    "! $PM run lint",
    "cross-env CI=1 $PM lint",
    "npm ru lint",
    "npm install-t",
    "npm pack",
  ])("claims nothing for %s", (check) => {
    expect(changedUnder(check)).toBe("unknown");
  });

  it.each([
    "npm it",
    "npm cit",
    "npm sit",
    "npm install-test",
    "npm install-ci-test",
    "npm clean-install-test",
    "pnpm install-test",
    "npm rum test",
    "npm urn test",
  ])("counts the test script that %s runs", (check) => {
    expect(changedUnder(check)).toBe("changed");
  });

  it.each([
    'echo "npm run lint"',
    "npm ci",
    "npm install",
    "npm audit --omit=dev",
    "npm ls",
    "$HOME/.bun/bin/bun test",
    "$JAVA_HOME/bin/java -version",
    "tsc --outDir $OUT",
  ])("runs no script in %s", (check) => {
    expect(changedUnder(check)).toBe("unchanged");
  });

  it.each(["false && \nnpm run lint", "false || \t\n\n npm run lint"])(
    "keeps a call behind a broken line conditional in %j",
    (check) => {
      expect(changedUnder(check)).toBe("unknown");
    },
  );

  it("claims nothing for npm restart in a package without a restart script", () => {
    const table = { check: "npm restart", start: "node a.js" };
    scripts(table);
    const before = baseline();
    scripts({ ...table, start: "node b.js" });
    expect(before.changeOf(run)).toBe("unknown");
  });

  it("still sees a restart script that was removed", () => {
    scripts({ check: "npm restart", restart: "node a.js" });
    const before = baseline();
    scripts({ check: "npm restart" });
    expect(before.changeOf(run)).toBe("changed");
  });
});

describe("a workspace without a root package.json", () => {
  const run = [{ folder: "", script: "test" }];

  it("claims nothing, as the manager searches above the workspace", () => {
    expect(baseline().changeOf(run)).toBe("unknown");
  });

  it("still sees a root package.json that was added or removed", () => {
    const before = baseline();
    scripts({ test: "true" });
    expect(before.changeOf(run)).toBe("changed");
    const withRoot = baseline();
    rmSync(join(root, "package.json"));
    expect(withRoot.changeOf(run)).toBe("changed");
  });
});

it("reports a manifest it cannot read while it takes the baseline", () => {
  scripts({ test: "true" });
  const failure = new Error("denied");
  const fail = (): never => {
    throw failure;
  };
  const fs: WorkspaceFs = {
    ...nodeWorkspaceFs,
    readFileUtf8SameDescriptor: fail,
    readFileBytes: fail,
  };
  const reported: unknown[] = [];
  takePackageScriptBaseline(workspace(), fs, PACKAGE_DISCOVERY_LIMITS, (error) => {
    reported.push(error);
  });
  expect(reported).not.toEqual([]);
});
