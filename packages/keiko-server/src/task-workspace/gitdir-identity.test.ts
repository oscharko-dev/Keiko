// Deterministic pins for the managed-worktree identity (#3347 follow-up).
//
// The filesystem-level pin in workspace-root-access.test.ts stages a real delete-and-recreate and
// asks the OS for the outcome. That makes its verdict depend on whether the filesystem happens to
// hand out a fresh inode: ext4/overlayfs reuses the number (measured 50/50 on Linux), APFS does
// not. The pin therefore PASSED on macOS while the product accepted a replaced worktree on Linux,
// and the hole stayed invisible to every local run until CI on dev went red.
//
// These pins take the filesystem out of the verdict. They drive the real production entry point,
// `inspectManagedGitdirIdentity`, through an injected port whose stat values are written by hand,
// so "the inode was reused" is an input rather than something the test hopes for.
import { dirname, join, normalize, relative, resolve, sep } from "node:path";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import type {
  WorkspaceDescriptorReadCompleteness,
  WorkspaceDescriptorUtf8Read,
  WorkspaceDirEntry,
  WorkspaceFs,
  WorkspaceHardLinkPolicy,
  WorkspaceStat,
} from "@oscharko-dev/keiko-workspace/internal/fs";
import {
  forwardWorkspaceFs,
  nodeWorkspaceFs,
  WorkspaceDescriptorReadError,
} from "@oscharko-dev/keiko-workspace/internal/fs";

import {
  classifyWorkspaceReconciliation,
  type WorkspaceReconciliationFacts,
} from "@oscharko-dev/keiko-contracts/runtime/task-workspace";
import {
  inspectManagedGitdirIdentity,
  inspectManagedGitdirIdentityOutcome,
  liveManagedIdentityDrift,
  managedIdentityDriftFor,
  managedIdentityDriftMarker,
  managedIdentityDriftMessage,
  parseGitdirPointerTarget,
  type ManagedGitdirIdentityInspection,
  type ManagedIdentityDrift,
} from "./gitdir-identity.js";

// #4068 W7: a planted pointer must not make Keiko reach an SMB host or a device. On Windows a
// pointer that names anything but a local drive path is no pointer at all.
describe.runIf(process.platform === "win32")("Windows gitdir pointers", () => {
  it("refuses UNC, device and stream pointers and keeps local and relative ones", () => {
    for (const target of [
      String.raw`\\server\share\repo\.git\worktrees\task`,
      String.raw`\\?\C:\repo\.git\worktrees\task`,
      String.raw`\\.\pipe\keiko`,
      String.raw`C:\repo\.git\worktrees\task:stream`,
      String.raw`C:\repo\.git\worktrees\CON`,
    ]) {
      expect(parseGitdirPointerTarget(`gitdir: ${target}\n`), target).toBeUndefined();
    }
    expect(parseGitdirPointerTarget(String.raw`gitdir: C:\repo\.git\worktrees\task` + "\n")).toBe(
      String.raw`C:\repo\.git\worktrees\task`,
    );
    expect(
      parseGitdirPointerTarget("gitdir: ../repo/.git/worktrees/task\n", String.raw`C:\work\task`),
    ).toBe(String.raw`C:\work\repo\.git\worktrees\task`);
    expect(
      parseGitdirPointerTarget(String.raw`gitdir: ..\..\..\server\share` + "\n", String.raw`\\h`),
    ).toBeUndefined();
  });
});

// Keys are built with the same `node:path` API the production code uses. Spelling them as POSIX
// literals would make the fixture Unix-only: on Windows `join(WORKTREE_ROOT, ".git")` yields a
// backslash path this Map could not resolve, so even the authentic tree would read as unproven and
// this file would silently stop guarding the identity boundary on a platform Keiko ships.
const REPOSITORY_ROOT = resolve(sep, "repo");
const COMMON_DIRECTORY = join(REPOSITORY_ROOT, ".git");
const WORKTREES_DIRECTORY = join(COMMON_DIRECTORY, "worktrees");
const ADMIN_DIRECTORY = join(WORKTREES_DIRECTORY, "ws");
const WORKTREE_ROOT = resolve(sep, "work", "ws");
const WORKTREE_POINTER = join(WORKTREE_ROOT, ".git");
const ADMIN_BACKPOINTER = join(ADMIN_DIRECTORY, "gitdir");

interface Node {
  readonly kind: "directory" | "file";
  identity: string;
  birthtimeNs: string | undefined;
  ctimeNs: string | undefined;
  text: string;
  // A symlink is reported the way `lstat` reports it: the link itself, never its target. Without
  // this field the fixture could not represent one, and the three `isSymbolicLink` guards in the
  // production file were untestable here — removing all three left this suite green (review).
  symlink?: boolean;
}

function directory(identity: string): Node {
  return { kind: "directory", identity, birthtimeNs: "500", ctimeNs: "1000", text: "" };
}

function file(identity: string, birthtimeNs: string | undefined, text: string): Node {
  return { kind: "file", identity, birthtimeNs, ctimeNs: "1000", text };
}

// One authentic linked worktree: /work/ws points at /repo/.git/worktrees/ws, which points back.
function authenticTree(): Map<string, Node> {
  return new Map<string, Node>([
    [REPOSITORY_ROOT, directory("1:10")],
    [COMMON_DIRECTORY, directory("1:11")],
    [WORKTREES_DIRECTORY, directory("1:12")],
    [ADMIN_DIRECTORY, directory("1:13")],
    [ADMIN_BACKPOINTER, file("1:14", "104", `${WORKTREE_POINTER}\n`)],
    [WORKTREE_ROOT, directory("1:15")],
    [WORKTREE_POINTER, file("1:16", "106", `gitdir: ${ADMIN_DIRECTORY}\n`)],
  ]);
}

function statOf(node: Node): WorkspaceStat {
  return {
    size: node.text.length,
    isFile: node.symlink === true ? false : node.kind === "file",
    isDirectory: node.symlink === true ? false : node.kind === "directory",
    isSymbolicLink: node.symlink === true,
    hardLinkCount: 1,
    fileIdentity: node.identity,
    mtimeNs: node.ctimeNs,
    ...(node.ctimeNs === undefined ? {} : { ctimeNs: node.ctimeNs }),
    ...(node.birthtimeNs === undefined ? {} : { birthtimeNs: node.birthtimeNs }),
  };
}

// Absence has to arrive the way the real port reports it — a Node `Error` carrying `code`. The
// production classifier reads that code to tell "the component is not there" (deterministic,
// `unproven`) from "the proof could not run" (retryable, `failed`); a fake that threw a bare Error
// would make the ENOENT verdict untestable here and this file would stop guarding it.
function absent(path: string): Error {
  return Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
}

function portFor(tree: Map<string, Node>): WorkspaceFs {
  const nodeAt = (path: string): Node => {
    const node = tree.get(path);
    if (node === undefined) throw absent(path);
    return node;
  };
  return {
    readFileUtf8: (path: string): string => nodeAt(path).text,
    stat: (path: string): WorkspaceStat => statOf(nodeAt(path)),
    readDir: (): readonly WorkspaceDirEntry[] => [],
    realPath: (path: string): string => path,
    exists: (path: string): boolean => tree.has(path),
    readFileUtf8WithinRootSameDescriptor: (
      _canonicalRoot: string,
      absolutePath: string,
    ): WorkspaceDescriptorUtf8Read => {
      const node = nodeAt(absolutePath);
      return { rawText: node.text, sizeBytes: node.text.length, stat: statOf(node) };
    },
  };
}

function inspect(tree: Map<string, Node>): ManagedGitdirIdentityInspection | undefined {
  return inspectManagedGitdirIdentity(WORKTREE_ROOT, REPOSITORY_ROOT, portFor(tree));
}

function identityOf(tree: Map<string, Node>): string | undefined {
  return inspect(tree)?.identity;
}

function mutate(tree: Map<string, Node>, path: string, change: Partial<Node>): Map<string, Node> {
  const node = tree.get(path);
  if (node === undefined) throw new Error(`fixture has no node at ${path}`);
  tree.set(path, { ...node, ...change });
  return tree;
}

describe("inspectManagedGitdirIdentity — a reused inode no longer replays an identity", () => {
  it("derives an identity for an authentic linked worktree", () => {
    expect(identityOf(authenticTree())).toEqual(expect.any(String));
  });

  it("is stable when nothing about the worktree changes", () => {
    expect(identityOf(authenticTree())).toBe(identityOf(authenticTree()));
  });

  // The defect this file exists for. The worktree root and its `.git` pointer both keep their exact
  // inode — the replacement won the slot back, which is the ordinary case on ext4/overlayfs — and
  // the pointer bytes are copied verbatim.
  it("separates a same-path replacement that reuses the inode and copies the pointer bytes", () => {
    const authentic = identityOf(authenticTree());
    const replaced = authenticTree();
    mutate(replaced, WORKTREE_ROOT, { birthtimeNs: "900" });
    mutate(replaced, WORKTREE_POINTER, { birthtimeNs: "901" });

    expect(authentic).toBeDefined();
    expect(identityOf(replaced)).not.toBe(authentic);
  });

  // The RELOCATION attack, reported by review against the pointer-only version of this guard and
  // reproduced on Linux before this pin was written. The attacker never creates a pointer: they move
  // the original `.git` out, recreate the directory until the inode is handed back, then move the
  // same file in again. `rename` preserves both the inode and the birthtime, so every pointer
  // component still matches and only the ROOT DIRECTORY's creation time betrays the new generation.
  it("separates a replacement that moves the ORIGINAL pointer back into a recreated root", () => {
    const authentic = identityOf(authenticTree());
    // Pointer untouched — same inode, same birthtime, same bytes, exactly as `rename` leaves it.
    const relocated = mutate(authenticTree(), WORKTREE_ROOT, { birthtimeNs: "900" });

    expect(relocated.get(WORKTREE_POINTER)).toEqual(authenticTree().get(WORKTREE_POINTER));
    expect(identityOf(relocated)).not.toBe(authentic);
  });

  it("separates a replaced admin directory through its recreated backpointer", () => {
    const authentic = identityOf(authenticTree());
    const replaced = mutate(authenticTree(), ADMIN_BACKPOINTER, { birthtimeNs: "900" });

    expect(identityOf(replaced)).not.toBe(authentic);
  });

  // Availability, not just integrity. Padding the pointer with whitespace leaves the target it
  // names unchanged; it is an in-place rewrite, so the inode and the creation time both survive.
  // Binding to ctime instead would let anyone able to write one byte into the pointer force every
  // workspace into recovery — a denial of service dressed as an integrity check.
  it("keeps the identity when the pointer is rewritten in place", () => {
    const authentic = identityOf(authenticTree());
    const padded = mutate(authenticTree(), WORKTREE_POINTER, {
      text: `gitdir:${" ".repeat(64)}${ADMIN_DIRECTORY}\n`,
      ctimeNs: "999999",
    });

    expect(identityOf(padded)).toBe(authentic);
  });

  // Inode binding is kept, not replaced: a replacement that does NOT win the old inode back is
  // still caught by the component it always was.
  it.each([
    { label: "the worktree root", path: WORKTREE_ROOT },
    { label: "the Git common directory", path: COMMON_DIRECTORY },
    { label: "the Git admin directory", path: ADMIN_DIRECTORY },
    { label: "the worktree .git pointer", path: WORKTREE_POINTER },
  ])("separates a replacement of $label that takes a fresh inode", ({ path }) => {
    const authentic = identityOf(authenticTree());
    const replaced = mutate(authenticTree(), path, { identity: "9:99" });

    expect(identityOf(replaced)).not.toBe(authentic);
  });

  // The false-denial guard, and the reason DIRECTORIES are not bound to a timestamp. A directory's
  // ctime and mtime move whenever an entry is created or removed inside it, so binding a long-lived
  // worktree root to either would refuse every healthy workspace the moment a user saved a file at
  // its root. The pointer FILES are safe to bind because nothing rewrites them in normal operation.
  it.each([
    { label: "the worktree root", path: WORKTREE_ROOT },
    { label: "the Git common directory", path: COMMON_DIRECTORY },
    { label: "the Git admin directory", path: ADMIN_DIRECTORY },
  ])("keeps the identity when ordinary writes move $label's ctime", ({ path }) => {
    const authentic = identityOf(authenticTree());
    const written = mutate(authenticTree(), path, { ctimeNs: "999999" });

    expect(identityOf(written)).toBe(authentic);
  });

  // A port that cannot stamp its pointer files must not be served a weaker identity silently: that
  // is exactly the inode-only comparison this change removed.
  it.each([
    { label: "worktree root", path: WORKTREE_ROOT },
    { label: "worktree .git pointer", path: WORKTREE_POINTER },
    { label: "Git admin directory", path: ADMIN_DIRECTORY },
    { label: "admin gitdir backpointer", path: ADMIN_BACKPOINTER },
    { label: "Git common directory", path: COMMON_DIRECTORY },
  ])("fails closed when the $label reports no creation time", ({ path }) => {
    const unstamped = mutate(authenticTree(), path, { birthtimeNs: undefined });

    expect(identityOf(unstamped)).toBeUndefined();
  });

  // Anti-vacuity guard. If a pointer rule and the ctime requirement could both refuse, a filesystem
  // that failed the second would make every pointer rule stop being tested while still looking
  // green. This pins that a malformed pointer is refused on its own merits, ctime available.
  //
  // A RELATIVE target is no longer malformed by itself — Git writes one under
  // `worktree.useRelativePaths` and the parse resolves it against the worktree root (see the
  // relative-pointer describe below). This one is refused for its SHAPE: resolved, it names
  // `<worktree>/relative/admin-dir`, whose parent is not a `worktrees` directory.
  it("refuses a malformed pointer on its own merits, not for a missing stamp", () => {
    const malformed = mutate(authenticTree(), WORKTREE_POINTER, {
      text: `gitdir: ${join("relative", "admin-dir")}\n`,
    });

    expect(identityOf(malformed)).toBeUndefined();
    expect([...malformed.values()].every((node) => node.birthtimeNs !== undefined)).toBe(true);
  });
});

describe("legacy identity — recognises a superseded registration without trusting it", () => {
  // An EXTERNAL anchor, not a restatement: this constant was produced by the retired v2 algorithm
  // itself (git show <pre-fix>:…/gitdir-identity.ts — the `identityFor` that hashed
  // [schema, adminDir, commonPath, commonIdentity, worktree, pointer, admin, backpointer]) run over
  // this fixture's inode values. If the legacy composition ever drifts from what v2 actually wrote,
  // the schema-retired classification silently stops firing and every upgrading operator is told
  // their worktree was replaced. Only a value derived outside this file can catch that.
  // Recomputed here with the retired v2 algorithm, transcribed verbatim, over this platform's own
  // path spelling — a hard-coded hash would be tied to POSIX and would fail on Windows for the
  // spelling rather than for a real drift. This is still an EXTERNAL anchor: it is the old formula,
  // not a call into the new one.
  const V2_GOLDEN_IDENTITY = createHash("sha256")
    .update(
      JSON.stringify([
        "managed-linked-worktree-v2",
        ADMIN_DIRECTORY,
        COMMON_DIRECTORY,
        "1:11",
        "1:15",
        "1:16",
        "1:13",
        "1:14",
      ]),
      "utf8",
    )
    .digest("hex")
    .slice(0, 32);

  it("reproduces the retired v2 composition exactly", () => {
    expect(inspect(authenticTree())?.legacyIdentity).toBe(V2_GOLDEN_IDENTITY);
  });

  it("is not the identity that grants access", () => {
    const inspection = inspect(authenticTree());

    expect(inspection?.legacyIdentity).toEqual(expect.any(String));
    expect(inspection?.legacyIdentity).not.toBe(inspection?.identity);
  });

  // The property that lets it recognise a pre-v3 record: it is blind to the pointer stamps, exactly
  // as the retired composition was. If it ever started tracking them it would stop matching the
  // persisted values it exists to identify, and the upgrade diagnosis would vanish.
  it("is unchanged by the pointer stamps that the current identity binds", () => {
    const replaced = mutate(authenticTree(), WORKTREE_POINTER, { birthtimeNs: "900" });

    expect(inspect(replaced)?.legacyIdentity).toBe(inspect(authenticTree())?.legacyIdentity);
    expect(inspect(replaced)?.identity).not.toBe(inspect(authenticTree())?.identity);
  });

  it("still tracks the inodes the retired composition did bind", () => {
    const replaced = mutate(authenticTree(), WORKTREE_ROOT, { identity: "9:99" });

    expect(inspect(replaced)?.legacyIdentity).not.toBe(inspect(authenticTree())?.legacyIdentity);
  });
});

describe("pointer-text identity — recognises a registration made before the identity rule", () => {
  // EXTERNAL anchor: the composition every workspace provisioned before #3367 carries, transcribed
  // from the retired `gitdirIdentity` in provisioning.ts (`git show bbfe47b13^:…/provisioning.ts`):
  // the `.git` pointer's target text, trimmed, hashed bare — no schema string, no inode, no
  // creation time. Two real workspaces registered on 2026-08-23 carried exactly this value and were
  // reported as REPLACED worktrees on every start after the upgrade, with an operator-repair hint
  // that no strategy could execute. If this composition ever drifts from what the old code wrote,
  // the migration diagnosis silently stops firing again; only a value derived outside the
  // production file can catch that.
  const V1_GOLDEN_IDENTITY = createHash("sha256")
    .update(ADMIN_DIRECTORY, "utf8")
    .digest("hex")
    .slice(0, 32);

  it("reproduces the retired pointer-text composition exactly", () => {
    expect(inspect(authenticTree())?.legacyPointerIdentity).toBe(V1_GOLDEN_IDENTITY);
  });

  it("is neither the identity that grants access nor the v2 composition", () => {
    const inspection = inspect(authenticTree());

    expect(inspection?.legacyPointerIdentity).toEqual(expect.any(String));
    expect(inspection?.legacyPointerIdentity).not.toBe(inspection?.identity);
    expect(inspection?.legacyPointerIdentity).not.toBe(inspection?.legacyIdentity);
  });

  // The property that lets it recognise a pre-#3367 record: it is blind to every filesystem
  // component, exactly as the retired rule was.
  it("ignores every inode and creation time the current identity binds", () => {
    const tree = authenticTree();
    for (const path of tree.keys()) {
      mutate(tree, path, { identity: `7:${String(path.length)}`, birthtimeNs: "999" });
    }

    expect(inspect(tree)?.legacyPointerIdentity).toBe(V1_GOLDEN_IDENTITY);
    expect(inspect(tree)?.identity).not.toBe(inspect(authenticTree())?.identity);
  });

  it("hashes the target text as written, whitespace trimmed", () => {
    const padded = mutate(authenticTree(), WORKTREE_POINTER, {
      text: `gitdir:   ${ADMIN_DIRECTORY}   \n`,
    });

    expect(inspect(padded)?.legacyPointerIdentity).toBe(V1_GOLDEN_IDENTITY);
  });

  it("is recognised as a retired registration, not as a replaced worktree", () => {
    const inspection = inspect(authenticTree());
    if (inspection === undefined) throw new Error("fixture produced no identity");

    expect(
      managedIdentityDriftFor({ kind: "identified", inspection }, inspection.legacyPointerIdentity),
    ).toBe("schema-retired");
  });
});

// One owner for the three-way verdict. The access boundary, the provisioning resume and
// reconciliation all compare a persisted identity, and they have to agree — a site that reduces this
// to a boolean is how "registered under the old rule" gets reported as "your worktree was replaced".
describe("managedIdentityDriftFor", () => {
  const driftOf = (
    inspection: ManagedGitdirIdentityInspection | undefined,
    persisted: string,
  ): string =>
    managedIdentityDriftFor(
      inspection === undefined ? { kind: "unproven" } : { kind: "identified", inspection },
      persisted,
    );

  it("matches a current identity", () => {
    const inspection = inspect(authenticTree());
    if (inspection === undefined) throw new Error("fixture produced no identity");

    expect(driftOf(inspection, inspection.identity)).toBe("matches");
  });

  it("recognises an identity persisted under the retired rule", () => {
    const inspection = inspect(authenticTree());
    if (inspection === undefined) throw new Error("fixture produced no identity");

    expect(driftOf(inspection, inspection.legacyIdentity)).toBe("schema-retired");
  });

  it("reports a readable pointer proving a different identity as changed", () => {
    expect(driftOf(inspect(authenticTree()), "not-an-identity")).toBe("changed");
  });

  // An unreadable or unprovable worktree is never "just an old registration": with nothing to
  // compare against, the only honest verdict is the one that refuses without excusing it.
  it('throws the classified retryable proof failure with its cause, never "changed"', () => {
    const cause = new Error("EACCES: permission denied");

    for (const failed of [cause, "EIO"]) {
      let thrown: unknown;
      try {
        managedIdentityDriftFor({ kind: "failed", cause: failed }, "anything");
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toMatchObject({ code: "IDENTITY_PROOF_FAILED", outcome: "retry-required" });
      expect((thrown as Error).cause).toBe(failed);
    }
  });

  // Relocated pin: this used to expect "changed". A worktree that proves NO identity — missing,
  // malformed or non-reciprocal pointer — is refused exactly as before, but as its own verdict:
  // the contract keeps a corrupt pointer operator-guided (`pointer-stale`) and a readable
  // mismatch automatically re-linkable (`gitdir-mismatch`), and collapsing the two let one row's
  // persisted recovery hint flip between those strategies depending on which path saw it last.
  it("reports unproven when the worktree proves no identity at all", () => {
    expect(driftOf(undefined, "anything")).toBe("unproven");
  });
});

// The refusal paths (provisioning resume/completion/activation, lifecycle handoff, the active read)
// persist the marker this mapping returns; reconciliation persists the marker the contract's
// classifier returns for the same on-disk fact. They must agree, or the recovery hint a row carries
// depends on which path observed it last — the 2026-09-03 dev log showed one row alternating
// between `gitdir-mismatch` (reconcile-pointer, executable) and `pointer-stale` (operator-repair,
// nothing executable) on every provision attempt.
describe("managedIdentityDriftMarker — one marker per fact, the same one reconciliation persists", () => {
  const healthyFacts: WorkspaceReconciliationFacts = {
    lifecycleState: "active",
    pathContained: true,
    worktreeDirExists: true,
    gitPointerPresent: true,
    gitdirIdentityMatches: true,
    taskBranchPresent: true,
    headMatches: true,
    uncommittedChanges: false,
    lockPresent: false,
    lockLive: false,
    lockedByOtherActor: false,
  };
  const classifierMarker = (facts: Partial<WorkspaceReconciliationFacts>): string | undefined =>
    classifyWorkspaceReconciliation({ ...healthyFacts, ...facts }).driftMarkers[0];

  it.each([
    {
      drift: "changed",
      facts: { gitdirIdentityMatches: false },
    },
    {
      drift: "unproven",
      facts: { gitPointerPresent: false, gitdirIdentityMatches: false },
    },
    {
      drift: "schema-retired",
      facts: { gitdirIdentityMatches: false, gitdirIdentitySchemaRetired: true },
    },
    {
      drift: "unsupported",
      facts: { gitdirIdentityMatches: false, gitdirIdentityUnsupported: true },
    },
  ] satisfies readonly {
    drift: ManagedIdentityDrift;
    facts: Partial<WorkspaceReconciliationFacts>;
  }[])("persists the classifier's marker for a $drift verdict", ({ drift, facts }) => {
    expect(managedIdentityDriftMarker(drift)).toBe(classifierMarker(facts));
  });

  it("maps a readable mismatch to the executable reconcile-pointer marker, never operator-repair", () => {
    expect(managedIdentityDriftMarker("changed")).toBe("gitdir-mismatch");
    expect(managedIdentityDriftMarker("unproven")).toBe("pointer-stale");
  });

  it("tells an operator which of the two happened", () => {
    expect(managedIdentityDriftMessage("changed")).toContain("identity changed");
    expect(managedIdentityDriftMessage("unproven")).toContain("could not be proven");
    expect(managedIdentityDriftMessage("unproven")).not.toContain("changed");
  });
});

// A refusal caused by the platform and a refusal caused by a replaced worktree need different
// operator actions, so the reason has to come out of the pass that failed. An earlier version probed
// two of the five hashed objects separately and mislabelled the rest; these hold the classification
// to every component the inspection actually consults.
describe("inspectManagedGitdirIdentityOutcome", () => {
  const outcomeOf = (tree: Map<string, Node>): string =>
    inspectManagedGitdirIdentityOutcome(WORKTREE_ROOT, REPOSITORY_ROOT, portFor(tree)).kind;

  it("identifies an authentic worktree", () => {
    expect(outcomeOf(authenticTree())).toBe("identified");
  });

  it.each([
    { label: "worktree root", path: WORKTREE_ROOT },
    { label: "worktree .git pointer", path: WORKTREE_POINTER },
    { label: "Git admin directory", path: ADMIN_DIRECTORY },
    { label: "admin gitdir backpointer", path: ADMIN_BACKPOINTER },
    { label: "Git common directory", path: COMMON_DIRECTORY },
  ])("reports a platform limit when the $label reports no creation time", ({ path }) => {
    expect(outcomeOf(mutate(authenticTree(), path, { birthtimeNs: undefined }))).toBe(
      "unsupported",
    );
  });

  // The other half: a refusal that is NOT the platform's fault must not be excused as one.
  it("reports unproven for a malformed pointer while every stamp is present", () => {
    const malformed = mutate(authenticTree(), WORKTREE_POINTER, {
      text: `gitdir: ${join("relative", "admin-dir")}\n`,
    });

    expect(outcomeOf(malformed)).toBe("unproven");
  });

  it("reports unproven when the backpointer does not point back", () => {
    const broken = mutate(authenticTree(), ADMIN_BACKPOINTER, {
      text: `${join(resolve(sep, "elsewhere"), "ws", ".git")}\n`,
    });

    expect(outcomeOf(broken)).toBe("unproven");
  });
});

// A `WorkspaceFs` may be a class instance, and its methods then live on the prototype. The outcome
// classifier wraps the port to observe one pass; a `{ ...fs }` spread would copy only own enumerable
// properties — measured on a prototype-backed port: zero methods survive — and the inspection would
// throw, be swallowed by its own catch, and report an authentic worktree as unproven. That is a
// fail-closed for a reason that has nothing to do with the worktree.
describe("port shape — a prototype-backed WorkspaceFs keeps its methods", () => {
  class PrototypeBackedPort implements WorkspaceFs {
    public constructor(private readonly tree: Map<string, Node>) {}
    private nodeAt(path: string): Node {
      const node = this.tree.get(path);
      if (node === undefined) throw new Error(`ENOENT: ${path}`);
      return node;
    }
    public readFileUtf8(path: string): string {
      return this.nodeAt(path).text;
    }
    public stat(path: string): WorkspaceStat {
      return statOf(this.nodeAt(path));
    }
    public readDir(): readonly WorkspaceDirEntry[] {
      return [];
    }
    public realPath(path: string): string {
      return path;
    }
    public exists(path: string): boolean {
      return this.tree.has(path);
    }
    public readFileUtf8WithinRootSameDescriptor(
      _canonicalRoot: string,
      absolutePath: string,
    ): WorkspaceDescriptorUtf8Read {
      const node = this.nodeAt(absolutePath);
      return { rawText: node.text, sizeBytes: node.text.length, stat: statOf(node) };
    }
  }

  it("identifies an authentic worktree through a class-based port", () => {
    const port = new PrototypeBackedPort(authenticTree());

    expect(inspectManagedGitdirIdentityOutcome(WORKTREE_ROOT, REPOSITORY_ROOT, port).kind).toBe(
      "identified",
    );
  });

  it("still separates a replacement seen through a class-based port", () => {
    const authentic = new PrototypeBackedPort(authenticTree());
    const replaced = new PrototypeBackedPort(
      mutate(authenticTree(), WORKTREE_ROOT, { birthtimeNs: "900" }),
    );
    const identityOfPort = (port: WorkspaceFs): string | undefined =>
      inspectManagedGitdirIdentity(WORKTREE_ROOT, REPOSITORY_ROOT, port)?.identity;

    expect(identityOfPort(authentic)).toBeDefined();
    expect(identityOfPort(replaced)).not.toBe(identityOfPort(authentic));
  });
});

// The `lstat` view is the only one this proof may trust: a symlink at any of these positions is a
// path an attacker chooses, not an object Keiko created. Each row flips exactly one component to a
// link; removing the production guard for that component is what makes its row fail.
describe("symlinks are refused at every component", () => {
  it.each([
    { label: "the worktree root", path: WORKTREE_ROOT },
    { label: "the worktree .git pointer", path: WORKTREE_POINTER },
    { label: "the Git admin directory", path: ADMIN_DIRECTORY },
    { label: "the admin gitdir backpointer", path: ADMIN_BACKPOINTER },
    { label: "the Git common directory", path: COMMON_DIRECTORY },
  ])("refuses when $label is a symlink", ({ path }) => {
    expect(identityOf(mutate(authenticTree(), path, { symlink: true }))).toBeUndefined();
  });
});

// The two descriptor reads (the worktree `.git` pointer, then the admin `gitdir` backpointer) are
// the last time the proof looks at the bytes; everything the identity binds is re-statted once more
// at the very end. A port that swaps a component AFTER the final read models the window an earlier
// version left open: only the common directory was re-checked, so a worktree root, pointer, admin
// directory or backpointer replaced after its own stat still produced a granted, path-only identity
// (#3376 review P1). Measured by sabotage: with the final re-proof removed, the five cases in the
// first table pass as "identified"; the admin directory and its backpointer are ALSO caught by the
// backpointer read's own root/target re-stat, so they sit in a table of their own.
describe("the proof is re-checked after the last read", () => {
  const DESCRIPTOR_READS_PER_PROOF = 2;

  function portReplacingAfterLastRead(
    tree: Map<string, Node>,
    path: string,
    change: Partial<Node>,
  ): { readonly port: WorkspaceFs; readonly reads: () => number } {
    const inner = portFor(tree);
    const read = inner.readFileUtf8WithinRootSameDescriptor;
    if (read === undefined) throw new Error("fixture port lost its descriptor read");
    let reads = 0;
    return {
      reads: (): number => reads,
      port: {
        ...inner,
        readFileUtf8WithinRootSameDescriptor: (
          canonicalRoot: string,
          absolutePath: string,
          maxBytes: number,
          hardLinkPolicy: WorkspaceHardLinkPolicy,
          completeness: WorkspaceDescriptorReadCompleteness,
        ): WorkspaceDescriptorUtf8Read => {
          const result = read.call(
            inner,
            canonicalRoot,
            absolutePath,
            maxBytes,
            hardLinkPolicy,
            completeness,
          );
          reads += 1;
          if (reads === DESCRIPTOR_READS_PER_PROOF) mutate(tree, path, change);
          return result;
        },
      },
    };
  }

  it("performs exactly the two descriptor reads the swap below is timed against", () => {
    const { port, reads } = portReplacingAfterLastRead(authenticTree(), WORKTREE_ROOT, {});
    expect(inspectManagedGitdirIdentityOutcome(WORKTREE_ROOT, REPOSITORY_ROOT, port).kind).toBe(
      "identified",
    );
    expect(reads()).toBe(DESCRIPTOR_READS_PER_PROOF);
  });

  it.each([
    { label: "worktree root", path: WORKTREE_ROOT, change: { identity: "1:95" } },
    { label: "worktree .git pointer", path: WORKTREE_POINTER, change: { identity: "1:96" } },
    { label: "Git common directory", path: COMMON_DIRECTORY, change: { identity: "1:91" } },
    {
      label: "recreated worktree root (same inode)",
      path: WORKTREE_ROOT,
      change: { birthtimeNs: "777" },
    },
    { label: "worktree root turned symlink", path: WORKTREE_ROOT, change: { symlink: true } },
  ])("refuses a $label replaced after the last read", ({ path, change }) => {
    const { port } = portReplacingAfterLastRead(authenticTree(), path, change);

    expect(inspectManagedGitdirIdentityOutcome(WORKTREE_ROOT, REPOSITORY_ROOT, port).kind).toBe(
      "unproven",
    );
  });

  // The last read is the backpointer's own, so a swap of its directory or of the file itself lands
  // inside that read's root-before/after and target re-stat as well as in the final re-proof.
  it.each([
    { label: "Git admin directory", path: ADMIN_DIRECTORY, change: { identity: "1:93" } },
    { label: "admin gitdir backpointer", path: ADMIN_BACKPOINTER, change: { identity: "1:94" } },
  ])("refuses a $label replaced as its own read completes", ({ path, change }) => {
    const { port } = portReplacingAfterLastRead(authenticTree(), path, change);

    expect(inspectManagedGitdirIdentityOutcome(WORKTREE_ROOT, REPOSITORY_ROOT, port).kind).toBe(
      "unproven",
    );
  });

  // The bytes of a same-descriptor read come from the file that was open; the pathname is re-statted
  // afterwards so a pointer swapped DURING the read cannot pair authentic stale bytes with a path that
  // now points at something else.
  it("refuses a pointer replaced between its descriptor read and the re-stat", () => {
    const tree = authenticTree();
    const inner = portFor(tree);
    const read = inner.readFileUtf8WithinRootSameDescriptor;
    if (read === undefined) throw new Error("fixture port lost its descriptor read");
    const port: WorkspaceFs = {
      ...inner,
      readFileUtf8WithinRootSameDescriptor: (
        canonicalRoot: string,
        absolutePath: string,
        maxBytes: number,
        hardLinkPolicy: WorkspaceHardLinkPolicy,
        completeness: WorkspaceDescriptorReadCompleteness,
      ): WorkspaceDescriptorUtf8Read => {
        const result = read.call(
          inner,
          canonicalRoot,
          absolutePath,
          maxBytes,
          hardLinkPolicy,
          completeness,
        );
        if (absolutePath === WORKTREE_POINTER) mutate(tree, WORKTREE_POINTER, { identity: "1:97" });
        return result;
      },
    };

    expect(inspectManagedGitdirIdentityOutcome(WORKTREE_ROOT, REPOSITORY_ROOT, port).kind).toBe(
      "unproven",
    );
  });
});

// An I/O failure inside the proof (EIO, EACCES, EMFILE, a vanished path) is not a verdict about the
// worktree. It used to be swallowed into "unproven" and logged as an identity denial; the outcome now
// carries the cause so the access boundary can record a resolution failure with its frames instead.
describe("inspectManagedGitdirIdentityOutcome — I/O failures keep their cause", () => {
  it.each([
    { label: "worktree root", path: WORKTREE_ROOT },
    { label: "Git common directory", path: COMMON_DIRECTORY },
    { label: "Git admin directory", path: ADMIN_DIRECTORY },
  ])("reports failed, with the thrown cause, when the $label stat throws", ({ path }) => {
    const inner = portFor(authenticTree());
    const failure = new Error("EIO: input/output error");
    const port: WorkspaceFs = {
      ...inner,
      stat: (candidate: string): WorkspaceStat => {
        if (candidate === path) throw failure;
        return inner.stat(candidate);
      },
    };

    const outcome = inspectManagedGitdirIdentityOutcome(WORKTREE_ROOT, REPOSITORY_ROOT, port);

    expect(outcome.kind).toBe("failed");
    expect(outcome.kind === "failed" ? outcome.cause : undefined).toBe(failure);
    // The yes/no wrapper stays fail-closed for callers that only need a verdict.
    expect(inspectManagedGitdirIdentity(WORKTREE_ROOT, REPOSITORY_ROOT, port)).toBeUndefined();
  });

  // The content reads are the other I/O the proof performs; an EIO there keeps its cause the same way.
  it.each([
    { label: "worktree .git pointer", path: WORKTREE_POINTER },
    { label: "admin gitdir backpointer", path: ADMIN_BACKPOINTER },
  ])("reports failed, with the thrown cause, when the $label read throws", ({ path }) => {
    const inner = portFor(authenticTree());
    const read = inner.readFileUtf8WithinRootSameDescriptor;
    if (read === undefined) throw new Error("fixture port lost its descriptor read");
    const failure = new Error("EIO: input/output error");
    const port: WorkspaceFs = {
      ...inner,
      readFileUtf8WithinRootSameDescriptor: (canonicalRoot, absolutePath, ...rest) => {
        if (absolutePath === path) throw failure;
        return read.call(inner, canonicalRoot, absolutePath, ...rest);
      },
    };

    const outcome = inspectManagedGitdirIdentityOutcome(WORKTREE_ROOT, REPOSITORY_ROOT, port);

    expect(outcome.kind).toBe("failed");
    expect(outcome.kind === "failed" ? outcome.cause : undefined).toBe(failure);
  });

  // A descriptor-safe read REFUSING the pointer (symlink, hard link, oversized, lineage change) is a
  // deterministic verdict, not an I/O failure: unproven, never retryable (#3376 review).
  it.each([
    { label: "worktree .git pointer", path: WORKTREE_POINTER },
    { label: "admin gitdir backpointer", path: ADMIN_BACKPOINTER },
  ])("reports unproven when the $label read is refused by descriptor policy", ({ path }) => {
    const inner = portFor(authenticTree());
    const read = inner.readFileUtf8WithinRootSameDescriptor;
    if (read === undefined) throw new Error("fixture port lost its descriptor read");
    const port: WorkspaceFs = {
      ...inner,
      readFileUtf8WithinRootSameDescriptor: (canonicalRoot, absolutePath, ...rest) => {
        if (absolutePath === path) throw new WorkspaceDescriptorReadError("hard-link");
        return read.call(inner, canonicalRoot, absolutePath, ...rest);
      },
    };

    expect(inspectManagedGitdirIdentityOutcome(WORKTREE_ROOT, REPOSITORY_ROOT, port).kind).toBe(
      "unproven",
    );
  });

  // A build or a watcher writing beside the pointer moves only the folder's times. Taken for a verdict,
  // it marked a healthy worktree damaged and dropped the person's selection of it (#4931).
  it.each([
    { label: "worktree .git pointer", path: WORKTREE_POINTER },
    { label: "admin gitdir backpointer", path: ADMIN_BACKPOINTER },
  ])("never calls a worktree damaged while files come and go beside the $label", ({ path }) => {
    const inner = portFor(authenticTree());
    const read = inner.readFileUtf8WithinRootSameDescriptor;
    if (read === undefined) throw new Error("fixture port lost its descriptor read");
    const churn = new WorkspaceDescriptorReadError("directory-membership-changed");
    const port: WorkspaceFs = {
      ...inner,
      readFileUtf8WithinRootSameDescriptor: (canonicalRoot, absolutePath, ...rest) => {
        if (absolutePath === path) throw churn;
        return read.call(inner, canonicalRoot, absolutePath, ...rest);
      },
    };

    const outcome = inspectManagedGitdirIdentityOutcome(WORKTREE_ROOT, REPOSITORY_ROOT, port);

    expect(outcome).toEqual({ kind: "failed", cause: churn });
    expect(() => managedIdentityDriftFor(outcome, "persisted-identity")).toThrow(
      expect.objectContaining({ code: "IDENTITY_PROOF_FAILED", outcome: "retry-required" }),
    );
  });

  // A partially removed worktree — the tree is still there, its `.git` pointer is gone — is the
  // documented `pointer-stale` case (ADR-0088, ADR-0091), not an I/O failure. Classified `failed`
  // it left every consumer of the refusal paths (provisioning resume/activate, the active read,
  // health) answering a retryable 503 "retry" that could never succeed, and no marker was ever
  // persisted, so the row stayed `active`/`healthy` in the inventory with no Repair offer until a
  // reconcile pass happened to run (PR #3381 review P2).
  it.each([
    { label: "worktree .git pointer", path: WORKTREE_POINTER },
    { label: "admin gitdir backpointer", path: ADMIN_BACKPOINTER },
    { label: "Git admin directory", path: ADMIN_DIRECTORY },
  ])("reports unproven when the $label is absent, never a retryable failure", ({ path }) => {
    const partiallyRemoved = authenticTree();
    partiallyRemoved.delete(path);

    const outcome = inspectManagedGitdirIdentityOutcome(
      WORKTREE_ROOT,
      REPOSITORY_ROOT,
      portFor(partiallyRemoved),
    );

    expect(outcome.kind).toBe("unproven");
    // The whole chain the consumers read: no throw, the `pointer-stale` marker, and the sentence
    // that does not accuse the operator of a replaced worktree.
    const drift = managedIdentityDriftFor(outcome, "persisted-identity");
    expect(drift).toBe("unproven");
    expect(managedIdentityDriftMarker(drift)).toBe("pointer-stale");
  });

  // ENOTDIR is the same fact reached through a component whose ancestor is no longer a directory.
  it("reports unproven when a component's ancestor is not a directory", () => {
    const inner = portFor(authenticTree());
    const port: WorkspaceFs = {
      ...inner,
      stat: (candidate: string): WorkspaceStat => {
        if (candidate === ADMIN_BACKPOINTER) {
          throw Object.assign(new Error("ENOTDIR: not a directory"), { code: "ENOTDIR" });
        }
        return inner.stat(candidate);
      },
    };

    expect(inspectManagedGitdirIdentityOutcome(WORKTREE_ROOT, REPOSITORY_ROOT, port).kind).toBe(
      "unproven",
    );
  });

  // The distinction is the errno, not the shape of the error: an EACCES on the same component is
  // still the retryable failure the operator documentation promises.
  it("keeps an EACCES on the pointer a retryable failure", () => {
    const inner = portFor(authenticTree());
    const read = inner.readFileUtf8WithinRootSameDescriptor;
    if (read === undefined) throw new Error("fixture port lost its descriptor read");
    const failure = Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
    const port: WorkspaceFs = {
      ...inner,
      readFileUtf8WithinRootSameDescriptor: (canonicalRoot, absolutePath, ...rest) => {
        if (absolutePath === WORKTREE_POINTER) throw failure;
        return read.call(inner, canonicalRoot, absolutePath, ...rest);
      },
    };

    const outcome = inspectManagedGitdirIdentityOutcome(WORKTREE_ROOT, REPOSITORY_ROOT, port);

    expect(outcome.kind).toBe("failed");
    expect(outcome.kind === "failed" ? outcome.cause : undefined).toBe(failure);
  });
});

// The volume proof must observe the common git directory the identity hashed. For a repository root
// that is itself a linked worktree (or a separate-git-dir layout) `<root>/.git` is a pointer, and a
// stat of it would prove the pointer's volume instead of the gitdir's; the inspection therefore
// carries the directory it resolved, and the mint proves that one (#3376 review).
describe("the inspection carries the common directory it hashed", () => {
  it("names the real `.git` directory of an ordinary repository root", () => {
    expect(inspect(authenticTree())?.commonDirectory).toBe(COMMON_DIRECTORY);
  });

  it("follows a linked worktree's gitfile when the repository root is itself a linked worktree", () => {
    // A second linked worktree registered under the same common directory, provisioned from the
    // FIRST linked worktree as its repository root: `/work/ws/.git` is a gitfile, not the gitdir.
    const secondRoot = resolve(sep, "work", "ws2");
    const secondAdmin = join(WORKTREES_DIRECTORY, "ws2");
    const tree = authenticTree();
    tree.set(secondAdmin, directory("1:17"));
    tree.set(join(secondAdmin, "gitdir"), file("1:18", "108", `${join(secondRoot, ".git")}\n`));
    tree.set(secondRoot, directory("1:19"));
    tree.set(join(secondRoot, ".git"), file("1:20", "110", `gitdir: ${secondAdmin}\n`));

    const fs = portFor(tree);
    // The fixture itself is authentic: the second worktree is identified under the ordinary root.
    expect(inspectManagedGitdirIdentityOutcome(secondRoot, REPOSITORY_ROOT, fs)).toMatchObject({
      kind: "identified",
      inspection: { commonDirectory: COMMON_DIRECTORY },
    });

    const outcome = inspectManagedGitdirIdentityOutcome(secondRoot, WORKTREE_ROOT, fs);

    expect(outcome).toMatchObject({
      kind: "identified",
      inspection: { commonDirectory: COMMON_DIRECTORY },
    });
  });
});

// Git 2.48 added `worktree.useRelativePaths`, and `git worktree add` inherits the repository
// setting, so Keiko's own managed worktrees carry RELATIVE pointers on any repository configured
// that way. The absolute-only parse refused both of them before any identity could be computed, so
// every such workspace reconciled as `pointer-stale` with no executable repair (PR #3381 review
// P2). The pointers below are the exact shapes Git 2.50.1 wrote in the owner's reproduction.
describe("relative Git pointers (worktree.useRelativePaths)", () => {
  // The same authentic tree, spelled the way Git spells it with relative paths on: the worktree's
  // `.git` names the admin directory relative to the WORKTREE ROOT, and the admin `gitdir` file
  // names the worktree's `.git` relative to the ADMIN DIRECTORY.
  function relativePointerTree(): Map<string, Node> {
    const tree = authenticTree();
    mutate(tree, WORKTREE_POINTER, {
      text: `gitdir: ${relative(WORKTREE_ROOT, ADMIN_DIRECTORY)}\n`,
    });
    mutate(tree, ADMIN_BACKPOINTER, {
      text: `${relative(ADMIN_DIRECTORY, WORKTREE_POINTER)}\n`,
    });
    return tree;
  }

  it("spells the fixture the way Git does — both pointers relative, neither absolute", () => {
    const tree = relativePointerTree();

    expect(tree.get(WORKTREE_POINTER)?.text).toBe(
      `gitdir: ${join("..", "..", "repo", ".git", "worktrees", "ws")}\n`,
    );
    expect(tree.get(ADMIN_BACKPOINTER)?.text).toBe(
      `${join("..", "..", "..", "..", "work", "ws", ".git")}\n`,
    );
  });

  // The identity binds the RESOLVED objects — the admin directory, the common directory and the
  // five stamped descriptors — never the spelling of the pointer, so Git's choice of relative or
  // absolute paths must not change it. An absolute-only parse makes the left side `undefined`.
  it("proves the same identity whichever way Git spelled the two pointers", () => {
    expect(identityOf(relativePointerTree())).toBe(identityOf(authenticTree()));
    expect(identityOf(relativePointerTree())).toEqual(expect.any(String));
  });

  // Resolution does not loosen reciprocity: a relative backpointer that resolves to a DIFFERENT
  // worktree is still refused, exactly as an absolute one naming another worktree is.
  it("still refuses a relative backpointer that resolves to another worktree", () => {
    const foreign = join(resolve(sep, "work", "other"), ".git");
    const tree = mutate(relativePointerTree(), ADMIN_BACKPOINTER, {
      text: `${relative(ADMIN_DIRECTORY, foreign)}\n`,
    });

    expect(identityOf(tree)).toBeUndefined();
  });

  // And containment is unchanged: a relative forward pointer that resolves outside a `worktrees`
  // directory is refused for its shape, so `..` in a pointer is not an escape hatch.
  it("still refuses a relative forward pointer that resolves outside a worktrees directory", () => {
    const tree = mutate(relativePointerTree(), WORKTREE_POINTER, {
      text: `gitdir: ${join("..", "..", "elsewhere", "ws")}\n`,
    });

    expect(identityOf(tree)).toBeUndefined();
  });
});

// The fixture above states what Git writes; this states that Git actually writes it. A parse rule
// derived from documentation is worth exactly as much as the documentation, so the shapes are taken
// from a real `git worktree add` on the local Git — the reproduction the finding reported.
const GIT_RELATIVE_PATHS_MIN = { major: 2, minor: 48 } as const;

function localGitVersion(): { readonly major: number; readonly minor: number } | undefined {
  try {
    const raw = execFileSync("git", ["--version"], { encoding: "utf8" });
    const match = /(\d+)\.(\d+)/u.exec(raw);
    const major = Number(match?.[1]);
    const minor = Number(match?.[2]);
    return Number.isFinite(major) && Number.isFinite(minor) ? { major, minor } : undefined;
  } catch {
    return undefined;
  }
}

function gitSupportsRelativeWorktreePaths(): boolean {
  const version = localGitVersion();
  if (version === undefined) return false;
  return (
    version.major > GIT_RELATIVE_PATHS_MIN.major ||
    (version.major === GIT_RELATIVE_PATHS_MIN.major &&
      version.minor >= GIT_RELATIVE_PATHS_MIN.minor)
  );
}

const RELATIVE_WORKTREE_PATHS_SUPPORTED = gitSupportsRelativeWorktreePaths();

describe("real Git linked worktrees, absolute and relative pointers", () => {
  let scratch: string | undefined;

  afterEach(() => {
    if (scratch !== undefined) rmSync(scratch, { recursive: true, force: true });
    scratch = undefined;
  });

  function realRepository(): string {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-gitdir-rel-")));
    scratch = root;
    const repository = join(root, "repo");
    const run = (args: readonly string[]): void => {
      execFileSync("git", [...args], { cwd: repository, encoding: "utf8" });
    };
    execFileSync("git", ["init", "-q", "-b", "main", repository], { encoding: "utf8" });
    run(["config", "user.email", "test@keiko.example"]);
    run(["config", "user.name", "Keiko Test"]);
    run(["config", "commit.gpgsign", "false"]);
    writeFileSync(join(repository, "README.md"), "# demo\n");
    run(["add", "README.md"]);
    run(["commit", "-q", "-m", "initial"]);
    return repository;
  }

  // `worktree.useRelativePaths` is pinned EXPLICITLY for both shapes, never left to inheritance:
  // `git init` picks up the user's global configuration, so with `worktree.useRelativePaths=true`
  // set globally — or a future Git defaulting it on — the "absolute" worktree would get a relative
  // pointer too and this fixture would silently cover ONE shape while still passing (CodeRabbit,
  // PR #3381).
  function addWorktree(repository: string, name: string, relativePaths: boolean): string {
    const target = join(repository, "..", name);
    execFileSync(
      "git",
      [
        "-c",
        `worktree.useRelativePaths=${relativePaths ? "true" : "false"}`,
        "worktree",
        "add",
        "-q",
        "-b",
        `keiko/${name}`,
        target,
      ],
      { cwd: repository, encoding: "utf8" },
    );
    return realpathSync(target);
  }

  // A forward pointer Git spelled ABSOLUTELY: root-anchored on a POSIX separator, a Windows
  // separator, or a drive qualifier (`C:/…`, `C:\…`). Stated once so the positive and the negative
  // assertion below can never encode two different notions of "absolute".
  const ABSOLUTE_GITDIR_POINTER = /^gitdir: (?:[/\\]|[A-Za-z]:[/\\])/u;

  // The real-worktree assertions below only ever see the spelling of the platform they run on, so the
  // Windows half of `ABSOLUTE_GITDIR_POINTER` would be unexercised on every lane CI actually runs.
  // Pinned here directly, on every platform.
  it("treats a drive-qualified pointer as absolute and a dot-relative one as not", () => {
    for (const absolute of ["gitdir: /repo/.git/worktrees/x", "gitdir: C:/repo/.git/worktrees/x"]) {
      expect(absolute).toMatch(ABSOLUTE_GITDIR_POINTER);
    }
    expect("gitdir: C:\\repo\\.git\\worktrees\\x").toMatch(ABSOLUTE_GITDIR_POINTER);
    expect("gitdir: \\\\server\\share\\.git").toMatch(ABSOLUTE_GITDIR_POINTER);
    for (const relative of ["gitdir: ../repo/.git/worktrees/x", "gitdir: repo/.git/worktrees/x"]) {
      expect(relative).not.toMatch(ABSOLUTE_GITDIR_POINTER);
    }
  });

  it.skipIf(!RELATIVE_WORKTREE_PATHS_SUPPORTED)(
    "identifies a worktree Git created with worktree.useRelativePaths (needs Git >= 2.48)",
    () => {
      const repository = realRepository();
      const absolute = addWorktree(repository, "abs", false);
      const relativePaths = addWorktree(repository, "rel", true);

      // The fixture is real: Git wrote a relative forward pointer for the second worktree and an
      // absolute one for the first. BOTH halves are asserted by SHAPE — the absolute one anchored on
      // a ROOT, because `/^gitdir: /u` also matches `gitdir: ../../repo/.git/...` and would pass on
      // two identical relative layouts, proving nothing (CodeRabbit, PR #3381). "Root-anchored" is
      // `/`, `\`, or a drive letter: Git for Windows writes `gitdir: C:/…` for an absolute pointer,
      // which a separator-only anchor would reject on the Windows lane (CodeRabbit, PR #3381).
      expect(readFileSync(join(relativePaths, ".git"), "utf8").trim()).not.toMatch(
        ABSOLUTE_GITDIR_POINTER,
      );
      expect(readFileSync(join(absolute, ".git"), "utf8").trim()).toMatch(ABSOLUTE_GITDIR_POINTER);

      expect(inspectManagedGitdirIdentityOutcome(absolute, repository).kind).toBe("identified");
      expect(inspectManagedGitdirIdentityOutcome(relativePaths, repository).kind).toBe(
        "identified",
      );
    },
  );
});

// #4068 W7: a managed linked worktree that leaves its registered path, by `git worktree move` or by
// a folder rename that `git worktree repair` later reconciles. The registration is bound to the
// path it was proven at, so the stale path must refuse, and the proof at the new path must never
// open anything through the old one, even while Git's own backpointer still names it.
describe("real Git linked worktree moves", () => {
  let scratch: string | undefined;

  afterEach(() => {
    if (scratch !== undefined) rmSync(scratch, { recursive: true, force: true });
    scratch = undefined;
  });

  function git(cwd: string, args: readonly string[]): void {
    execFileSync("git", ["-c", "worktree.useRelativePaths=false", ...args], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  }

  function linkedWorktree(): { readonly repository: string; readonly worktree: string } {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-gitdir-move-")));
    scratch = root;
    const repository = join(root, "repo");
    execFileSync("git", ["init", "-q", "-b", "main", repository], { encoding: "utf8" });
    git(repository, ["config", "user.email", "test@keiko.example"]);
    git(repository, ["config", "user.name", "Keiko Test"]);
    git(repository, ["config", "commit.gpgsign", "false"]);
    writeFileSync(join(repository, "README.md"), "# demo\n");
    git(repository, ["add", "README.md"]);
    git(repository, ["commit", "-q", "-m", "initial"]);
    // Spaces and non-ASCII letters in every worktree spelling: Git for Windows writes both pointers
    // as forward-slash drive paths, and the proof must still recognise them as the same directory.
    const worktree = join(root, "linked wt ä");
    git(repository, ["worktree", "add", "-q", "-b", "keiko/moved", worktree]);
    return { repository, worktree: realpathSync(worktree) };
  }

  // Every path the proof touches, so a test can show the old location was never consulted.
  function recordingFs(touched: string[]): WorkspaceFs {
    const base = forwardWorkspaceFs(nodeWorkspaceFs);
    const contained = base.readFileUtf8WithinRootSameDescriptor;
    return {
      ...base,
      stat: (path): WorkspaceStat => {
        touched.push(path);
        return base.stat(path);
      },
      realPath: (path): string => {
        touched.push(path);
        return base.realPath(path);
      },
      exists: (path): boolean => {
        touched.push(path);
        return base.exists(path);
      },
      ...(contained === undefined
        ? {}
        : {
            readFileUtf8WithinRootSameDescriptor: (
              root,
              path,
              maxBytes,
              hardLinks,
              completeness,
            ): WorkspaceDescriptorUtf8Read => {
              touched.push(root, path);
              return contained(root, path, maxBytes, hardLinks, completeness);
            },
          }),
    };
  }

  function touchedBelow(touched: readonly string[], directory: string): boolean {
    const prefix = `${normalize(directory).toLowerCase()}${sep}`;
    return touched.some((path) => `${normalize(path).toLowerCase()}${sep}`.startsWith(prefix));
  }

  function identified(worktree: string, repository: string): ManagedGitdirIdentityInspection {
    const outcome = inspectManagedGitdirIdentityOutcome(worktree, repository);
    if (outcome.kind !== "identified") throw new Error(`expected an identity, got ${outcome.kind}`);
    return outcome.inspection;
  }

  it("refuses the registered path after `git worktree move` and proves the new one", () => {
    const { repository, worktree } = linkedWorktree();
    const registered = identified(worktree, repository).identity;
    const moved = join(dirname(worktree), "moved wt ö");

    git(repository, ["worktree", "move", worktree, moved]);

    expect(liveManagedIdentityDrift(worktree, repository, registered)).toBe("unproven");
    const touched: string[] = [];
    const outcome = inspectManagedGitdirIdentityOutcome(moved, repository, recordingFs(touched));
    expect(outcome.kind).toBe("identified");
    expect(touched.length).toBeGreaterThan(0);
    expect(touchedBelow(touched, worktree)).toBe(false);
  });

  it("refuses a renamed worktree until `git worktree repair` makes the pointers reciprocal", () => {
    const { repository, worktree } = linkedWorktree();
    const registered = identified(worktree, repository).identity;
    const renamed = join(dirname(worktree), "renamed wt ü");

    renameSync(worktree, renamed);

    // Git's backpointer still names the old path. Reciprocity fails at the new path, and the stale
    // path no longer exists, so neither location proves the registration.
    expect(liveManagedIdentityDrift(worktree, repository, registered)).toBe("unproven");
    const touched: string[] = [];
    expect(
      inspectManagedGitdirIdentityOutcome(renamed, repository, recordingFs(touched)).kind,
    ).toBe("unproven");
    expect(touchedBelow(touched, worktree)).toBe(false);

    git(renamed, ["worktree", "repair"]);

    expect(liveManagedIdentityDrift(worktree, repository, registered)).toBe("unproven");
    expect(inspectManagedGitdirIdentityOutcome(renamed, repository).kind).toBe("identified");
  });

  it("refuses a new worktree Git adds at the vacated path", () => {
    const { repository, worktree } = linkedWorktree();
    const registered = identified(worktree, repository).identity;

    git(repository, ["worktree", "move", worktree, join(dirname(worktree), "moved wt ö")]);
    git(repository, ["worktree", "add", "-q", "-b", "keiko/replacement", worktree]);

    // A real, reciprocal worktree now answers at the registered path, but it is a different admin
    // directory and different objects: the registration must read as changed, never as matching.
    expect(liveManagedIdentityDrift(worktree, repository, registered)).toBe("changed");
  });

  // NTFS keeps a renamed directory's file ID and creation time, and Git for Windows rewrites the
  // admin backpointer in place. The moved worktree therefore proves the same identity it was
  // registered with; it is the registered PATH that refuses (#4068 W7, 2026-11-09).
  it.runIf(process.platform === "win32")(
    "keeps a moved worktree's identity on NTFS while the registered path refuses",
    () => {
      const { repository, worktree } = linkedWorktree();
      const registered = identified(worktree, repository).identity;
      const moved = join(dirname(worktree), "moved wt ö");

      git(repository, ["worktree", "move", worktree, moved]);

      expect(identified(moved, repository).identity).toBe(registered);
      expect(liveManagedIdentityDrift(worktree, repository, registered)).toBe("unproven");
    },
  );
});
