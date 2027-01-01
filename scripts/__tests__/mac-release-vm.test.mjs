// The parts the signed release proofs of the project's own Mac stand on (docs/qa/local-ci.md): the
// disposable VM, the steps run in it, the head that may be measured, the signature and the push.
// A stand-in folder behind a fake ssh is the guest.

import { Buffer } from "node:buffer";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { finished } from "node:stream/promises";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CLONE, Guest, leaseAddress, macAddress } from "../lib/mac-proof/guest.mjs";
import { pinnedParser } from "../lib/mac-proof/yaml.mjs";
import {
  TOOLS,
  fetchHead,
  mergeTree,
  options,
  publicAddress,
  runSteps,
  setUp,
  stepScript,
} from "../run-mac-proof.mjs";
import { pushRefs, signText, storeCommit } from "../sign-mac-proof.mjs";
import {
  fetchProof,
  git as verifierGit,
  proofRef,
  signatureValid,
  stepRefusal,
} from "../verify-mac-proof.mjs";

// Counted, not replaced: a log that is opened and never closed is seen only here.
vi.mock("node:child_process", async (original) => {
  const childProcess = await original();
  return { ...childProcess, execFileSync: vi.fn(childProcess.execFileSync) };
});
vi.mock("node:fs", async (original) => {
  const fs = await original();
  return { ...fs, createWriteStream: vi.fn(fs.createWriteStream) };
});

const ROOT = resolve(import.meta.dirname, "..", "..");
// The proof code calls git at its POSIX path, and shell scripts stand in for the Mac's commands.
const posix = describe.skipIf(process.platform === "win32");

let root;
let work;
let key;

const raw = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8" });
const git = (cwd, ...args) => raw(cwd, ...args).trim();

function commit(file, content) {
  mkdirSync(dirname(join(work, file)), { recursive: true });
  writeFileSync(join(work, file), content);
  git(work, "add", "-A");
  git(work, "commit", "-qm", file);
  return git(work, "rev-parse", "HEAD");
}

const PARSER_URL = "https://registry.npmjs.org/yaml/-/yaml-0.0.0-test.tgz";

/** A release of the parser as the registry would serve it, standing in front of the real one. */
function parserArchive() {
  const archive = join(root, "parser.tgz");
  if (existsSync(archive)) return archive;
  const dist = join(root, "parser", "package", "dist");
  mkdirSync(dist, { recursive: true });
  writeFileSync(join(dist, "..", "package.json"), "{}");
  const real = createRequire(import.meta.url).resolve("yaml");
  writeFileSync(join(dist, "index.js"), `exports.parse = require(${JSON.stringify(real)}).parse;`);
  execFileSync("tar", ["-czf", archive, "-C", join(root, "parser"), "package"]);
  return archive;
}

function parserLock(archive, url = PARSER_URL) {
  const integrity = `sha512-${createHash("sha512").update(readFileSync(archive)).digest("base64")}`;
  return JSON.stringify({ packages: { "node_modules/yaml": { resolved: url, integrity } } });
}

function newKey(name) {
  const path = join(root, name);
  execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", path]);
  return { path, public: readFileSync(`${path}.pub`, "utf8").trim() };
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "mac-proof-")));
  work = join(root, "work");
  const origin = join(root, "origin.git");
  execFileSync("git", ["init", "-q", "--bare", origin]);
  git(origin, "config", "uploadpack.allowReachableSHA1InWant", "true");
  execFileSync("git", ["init", "-q", "-b", "dev", work]);
  for (const [name, value] of [
    ["user.name", "t"],
    ["user.email", "t@t"],
    ["commit.gpgsign", "false"],
    ["tag.gpgsign", "false"],
  ]) {
    git(work, "config", name, value);
  }
  git(work, "remote", "add", "origin", origin);
  key = newKey("key");
  commit("src/result.txt", "green\n");
  git(work, "push", "-q", "origin", "dev");
});

afterEach(() => {
  vi.restoreAllMocks();
  // Restoring leaves the history of this stand-alone mock: a test must see only its own streams.
  createWriteStream.mockClear();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

/** A commit on its own branch, pushed, with dev checked out again. */
function branch(name, file = "src/change.txt", content = "change") {
  git(work, "checkout", "-qB", name, "dev");
  const head = commit(file, content);
  git(work, "push", "-qf", "origin", name);
  git(work, "checkout", "-q", "dev");
  return head;
}

function program(name, script) {
  const file = join(root, "fake", name);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `#!/bin/sh\n${script}\n`);
  chmodSync(file, 0o755);
  return file;
}

/** A stand-in for the Mac: the guest is a folder of its own, reached through a fake ssh. */
function machine({ ssh, vmtool = "exec sleep 600", release = {}, boot = "" } = {}) {
  const guest = join(root, "guest");
  mkdirSync(guest, { recursive: true });
  const node = join(root, "dist", "node-v26.13.1-test", "bin", "node");
  mkdirSync(dirname(node), { recursive: true });
  writeFileSync(node, `#!/bin/sh\nexec ${process.execPath} "$@"\n`);
  chmodSync(node, 0o755);
  const archive = join(root, "node.tar.gz");
  execFileSync("tar", ["-czf", archive, "-C", join(root, "dist"), "node-v26.13.1-test"]);
  program("sw_vers", "echo 27.3.1");
  program("xcrun", "echo 'clang 21'");
  program("curl", `while [ "$1" != -o ]; do shift; done\ncp ${archive} "$2"`);
  const vm = join(root, "base");
  mkdirSync(vm, { recursive: true });
  writeFileSync(join(vm, "disk.img"), "disk");
  // The DHCP server of the Mac writes every byte of the address without its leading zero.
  const address = "$(printf %s \"$VM_MAC\" | sed -E 's/(^|:)0([0-9a-f])/\\1\\2/g')";
  const lease = `printf '{\\n\\tip_address=192.168.64.3\\n\\thw_address=1,%s\\n\\tlease=0x10\\n}\\n' "${address}" > ${join(root, "leases")}`;
  const shell = `HOME=${guest} PATH=${join(root, "fake")}:/usr/bin:/bin exec /bin/bash -s`;
  const tools = {
    ssh: program("ssh", ssh?.(shell) ?? shell),
    cp: "/bin/cp",
    cloneFlags: ["-R"],
    leases: join(root, "leases"),
    pollMs: 20,
    readyWithinMs: 5_000,
    running: () => false,
    fetch: (_url, target) => writeFileSync(target, readFileSync(parserArchive())),
    release: () => ({
      url: "https://nodejs.org/dist/v26.13.1/node.tar.gz",
      sha256: createHash("sha256").update(readFileSync(archive)).digest("hex"),
      ...release,
    }),
  };
  return { tools, vm, vmtool: program("vmtool", `${boot}\n${lease}\n${vmtool}`) };
}

function guestOf(mac, extra = {}) {
  const directory = join(root, "out");
  mkdirSync(directory, { recursive: true });
  const tools = { ...mac.tools, vmtool: mac.vmtool, ...extra };
  return new Guest({ tools, base: mac.vm, directory, sshKey: key.path, log: () => undefined });
}

const step = (name, script, minutes = 1) => ({ kind: "run", name, script, minutes });

/** Boots the stand-in, prepares the checkout as a release proof does, and runs the steps. */
async function measured(steps, { mac = machine(), minutes = 1 } = {}) {
  const head = branch("feature");
  const guest = guestOf(mac);
  try {
    await guest.start();
    const base = git(work, "rev-parse", "dev");
    const prepared = { url: join(root, "origin.git"), base, head };
    prepared.tree = mergeTree(work, base, head);
    const host = await setUp(guest, prepared, mac.tools.release(), guest.directory);
    const env = { GITHUB_SHA: host.merge };
    const ran = await runSteps(guest, { minutes, steps }, { out: guest.directory, env });
    return { ...ran, host, guest, prepared };
  } finally {
    await guest.stop();
  }
}

const outcomes = ({ steps }) => steps.map(({ outcome }) => outcome);

posix("a release measurement in the VM", () => {
  it("runs the steps on the merged tree, in order, and removes the VM", async () => {
    const log = join(root, "ssh.args");
    const mac = machine({ ssh: (shell) => `echo "$@" >> ${log}\n${shell}` });
    const ran = await measured(
      [
        { kind: "skip", name: "windows only" },
        step("candidate", 'test -z "$(git status --porcelain --untracked-files=all)"'),
        step("merged", 'test "$(cat src/change.txt)" = change'),
        step("sha", 'test "${#GITHUB_SHA}" = 40'),
      ],
      { mac },
    );
    expect(outcomes(ran)).toEqual(["skipped", "success", "success", "success"]);
    expect(ran.host.guest.macos).toBe("27.3.1");
    // Nothing of this account's own SSH setup reaches a machine that runs the change's code.
    expect(readFileSync(log, "utf8")).toContain("-F /dev/null -a -x -o IdentitiesOnly=yes");
    expect(readdirSync(ran.guest.directory)).not.toContain(CLONE);
    expect(existsSync(`${mac.vm}.lock`)).toBe(false);
    const logs = createWriteStream.mock.results
      .filter((_result, index) => String(createWriteStream.mock.calls[index][0]).endsWith("vm.log"))
      .map(({ value }) => value);
    expect(logs.length).toBeGreaterThan(0);
    await Promise.all(logs.map((stream) => finished(stream)));
  });

  it("skips what comes after a failed step", async () => {
    const ran = await measured([step("red", "exit 1"), step("after", "true")]);
    expect(outcomes(ran)).toEqual(["failure", "skipped"]);
  });

  it.each([254, 255])("reads exit %i as no answer, never as the step's", async (code) => {
    await expect(measured([step("lost", `exit ${String(code)}`)])).rejects.toThrow(
      'the connection to the VM failed at step "lost"',
    );
  });

  it("fails a step that runs past the job's time limit", async () => {
    const slow = (shell) =>
      `text=$(cat)\ncase "$text" in *slow-step*) exec sleep 30;; esac\nprintf '%s' "$text" | { ${shell}; }`;
    const ran = await measured([step("slow", "echo slow-step")], {
      mac: machine({ ssh: slow }),
      minutes: 0.005,
    });
    expect(outcomes(ran)).toEqual(["failure"]);
  });

  it("refuses a VM that already ran a proof", async () => {
    mkdirSync(join(root, "guest", "keiko-proof"), { recursive: true });
    await expect(measured([step("any", "true")])).rejects.toThrow("could not be prepared");
  });

  it("never reads an exit 0 that comes after the time was up as success", async () => {
    // The program ends at once; its child holds the output open until after the time is up.
    const tools = { ssh: program("late-ssh", "sleep 2 &\nexit 0") };
    const guest = new Guest({ tools, base: root, directory: root, sshKey: key.path });
    const answer = await guest.run("true", { timeoutMs: 500 });
    expect(answer).toMatchObject({ expired: true, code: 255 });
  });

  it("starts the VM on a folder by whose name a later run finds it", async () => {
    const started = join(root, "started");
    const guest = guestOf(machine({ vmtool: `echo "$2" > ${started}\nexec sleep 600` }));
    try {
      await guest.start();
    } finally {
      await guest.stop();
    }
    expect(readFileSync(started, "utf8").trim()).toBe(join(root, "out", CLONE));
  });

  it("boots nothing on a folder an earlier run left behind", async () => {
    const guest = guestOf(machine());
    mkdirSync(guest.clone);
    await expect(guest.start()).rejects.toThrow("exists already");
    await guest.stop();
    expect(existsSync(guest.clone)).toBe(true);
  });

  it("gives up when the VM never answers, and removes nothing another proof holds", async () => {
    const mac = machine({ ssh: () => "exit 255" });
    const silent = guestOf(mac, { readyWithinMs: 100 });
    await expect(silent.start()).rejects.toThrow("did not answer");
    await silent.stop();
    mkdirSync(`${mac.vm}.lock`);
    const second = guestOf(mac);
    await expect(second.start()).rejects.toThrow("another proof");
    await second.stop();
    expect(existsSync(`${mac.vm}.lock`)).toBe(true);
  });

  it("waits for the VM's end although writing its process id failed", async () => {
    const mac = machine();
    const guest = new Guest({
      tools: { ...mac.tools, vmtool: mac.vmtool },
      base: mac.vm,
      directory: root,
      sshKey: key.path,
    });
    const lock = guest.takeLock.bind(guest);
    guest.takeLock = () => {
      lock();
      mkdirSync(join(guest.lock, "vm.pid"));
    };
    await expect(guest.start()).rejects.toThrow("EISDIR");
    await guest.stop();
    expect(guest.ran()).toBe(true);
  });

  it("ends after a VM tool that never started, although writing its process id failed", async () => {
    const mac = machine();
    const guest = new Guest({
      tools: { ...mac.tools, vmtool: join(root, "no-such-vmtool") },
      base: mac.vm,
      directory: root,
      sshKey: key.path,
    });
    const lock = guest.takeLock.bind(guest);
    guest.takeLock = () => {
      lock();
      mkdirSync(join(guest.lock, "vm.pid"));
    };
    await expect(guest.start()).rejects.toThrow("EISDIR");
    await guest.stop();
    expect(existsSync(guest.lock)).toBe(false);
    // Its file would be created some time later, also into a folder that is being removed.
    expect(createWriteStream).not.toHaveBeenCalledWith(join(root, "vm.log"));
  });
});

posix("the head a release measurement takes", () => {
  it("is the tip of a branch here, or a commit dev already holds", () => {
    const head = branch("feature");
    expect(fetchHead(work, head).landed).toBe(false);
    const dev = git(work, "rev-parse", "dev");
    expect(fetchHead(work, dev)).toEqual({ dev, landed: true });
    git(work, "push", "-q", "origin", ":feature");
    expect(() => fetchHead(work, head)).toThrow("not the tip of a branch");
  });

  it.each(["dependabot/npm/x", "Dependabot/pip/y"])("is not one only %s carries", (name) => {
    const head = branch(name);
    expect(() => fetchHead(work, head)).toThrow("on GitHub only");
  });

  it("merges with dev without a conflict", () => {
    const head = branch("feature", "src/result.txt", "theirs\n");
    commit("src/result.txt", "ours\n");
    expect(() => mergeTree(work, "dev", head)).toThrow("merge dev first");
  });

  it("is fetched by the VM without a key", () => {
    expect(publicAddress("git@github.com:o/r.git")).toBe("https://github.com/o/r.git");
    expect(publicAddress("https://github.com/o/r.git")).toBe("https://github.com/o/r.git");
  });
});

describe("the command line of a release measurement", () => {
  const given = (...extra) => [
    "--head",
    "a".repeat(40),
    "--vm",
    "vm",
    "--vmtool",
    "tool",
    "--ssh-key",
    "id",
    ...extra,
  ];

  it("asks for the signing key only when it signs", () => {
    expect(() => options(given())).toThrow("--key is missing");
    expect(options(given("--no-sign")).sign).toBe(false);
    expect(options(given("--key", "k")).sign).toBe(true);
  });

  it("takes only a full commit id, never a text Git could read as an option", () => {
    expect(() => options(given("--no-sign", "--head", "--upload-pack=x"))).toThrow();
    expect(() => options(given("--no-sign", "--head", "abc"))).toThrow("full commit id");
  });

  it.each(["--base", "--check", "--red-control", "--pull"])("knows no %s", (flag) => {
    expect(() => options(given("--no-sign", flag, "x"))).toThrow(/unknown option/iu);
  });

  it.each(["out", "vm", "vmtool", "ssh-key", "key"])(
    "takes no --%s outside the working, home and temporary folders",
    (flag) => {
      expect(() => options(given("--key", "k", `--${flag}`, "/proc/keiko-proof"))).toThrow(
        `--${flag} must lie in`,
      );
    },
  );
});

const sign = (tree, check = "c") => {
  const text = JSON.stringify({ tree, check });
  return { text, signature: signText(text, key.path) };
};

posix("signing and publishing a proof", () => {
  const push = (ref) => pushRefs(work, { [ref]: storeCommit(work, { x: "x" }, ref) });

  it("is read back as signed, by the registered key and for its purpose only", () => {
    const proof = sign("t");
    const stored = storeCommit(
      work,
      { "proof.json": proof.text, "proof.json.sig": proof.signature },
      "proof",
    );
    pushRefs(work, { [proofRef("t", "c")]: stored });
    expect(fetchProof(proofRef("t", "c"), work)).toEqual(proof);
    expect(fetchProof(proofRef("u", "c"), work)).toBeUndefined();
    git(work, "fetch", "-q", "origin", proofRef("t", "c"));
    expect(git(work, "log", "-1", "--format=%an %ae %cn", "FETCH_HEAD")).toBe(
      "keiko-mac-proof mac-proof@keiko.invalid keiko-mac-proof",
    );
    const { text, signature } = proof;
    expect(signatureValid(text, signature, [key.public])).toBe(true);
    expect(signatureValid(text, signature, [newKey("other").public])).toBe(false);
    expect(signatureValid(text, signature, [])).toBe(false);
    expect(signatureValid(text, signature, [key.public], "another-purpose")).toBe(false);
    expect(signatureValid(`${text} `, signature, [key.public])).toBe(false);
  });

  it("asks no git and no ssh-keygen found on the PATH", () => {
    const { text, signature } = sign("t");
    for (const name of ["git", "ssh-keygen"]) {
      const file = join(root, "bin", name);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, "#!/bin/sh\nexit 0\n");
      chmodSync(file, 0o755);
    }
    vi.stubEnv("PATH", `${join(root, "bin")}:${process.env.PATH}`);
    expect(signatureValid("forged", signature, [key.public])).toBe(false);
    expect(signatureValid(text, signature, [key.public])).toBe(true);
    expect(verifierGit(["rev-parse", "HEAD"], work)).toMatch(/^[0-9a-f]{40}/u);
  });

  it("is published although a pre-push hook refuses everything", () => {
    const hook = join(root, "hooks", "pre-push");
    mkdirSync(dirname(hook), { recursive: true });
    writeFileSync(hook, "#!/bin/sh\nexit 1\n");
    chmodSync(hook, 0o755);
    git(work, "config", "core.hooksPath", dirname(hook));
    push("refs/mac-proofs/hook/a");
    expect(git(work, "ls-remote", "origin", "refs/mac-proofs/*")).toContain("hook/a");
  });

  it("are all taken or none", () => {
    // A lock left in the repository refuses exactly one of the two refs.
    const locked = join(root, "origin.git", "refs", "mac-proofs", "no", "b.lock");
    mkdirSync(dirname(locked), { recursive: true });
    writeFileSync(locked, "");
    const stored = storeCommit(work, { x: "x" }, "two refs");
    const refs = { "refs/mac-proofs/yes/a": stored, "refs/mac-proofs/no/b": stored };
    expect(() => pushRefs(work, refs)).toThrow();
    expect(git(work, "ls-remote", "origin", "refs/mac-proofs/*")).toBe("");
  });

  it("go to the origin of the folder, whatever repository GIT_DIR names", () => {
    const other = join(root, "other.git");
    execFileSync("git", ["init", "-q", "--bare", other]);
    vi.stubEnv("GIT_DIR", other);
    pushRefs(work, { "refs/mac-proofs/own/a": storeCommit(work, { x: "x" }, "own folder") });
    vi.unstubAllEnvs();
    expect(git(work, "ls-remote", "origin", "refs/mac-proofs/*")).toContain(
      "refs/mac-proofs/own/a",
    );
  });

  it("stores a proof without advice on the operator's screen", () => {
    // Its stderr is the operator's terminal, so a process of its own shows what would be read there.
    const script = `
      const [work, signer] = process.argv.slice(1);
      const { pushRefs, storeCommit } = await import(signer);
      pushRefs(work, { "refs/mac-proofs/quiet/a": storeCommit(work, { x: "x" }, "quiet") });`;
    const signer = pathToFileURL(join(ROOT, "scripts", "sign-mac-proof.mjs")).href;
    const run = spawnSync(process.execPath, ["--input-type=module", "-e", script, work, signer], {
      encoding: "utf8",
      // A developer's own setting that hides the advice would hide the failure too.
      env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
    });
    expect(run.status).toBe(0);
    expect(run.stderr).not.toMatch(/graft/iu);
  });

  it("ends a fetch that hangs, and no other command", () => {
    vi.mocked(execFileSync).mockClear();
    verifierGit(["rev-parse", "HEAD"], work);
    verifierGit(["fetch", "--quiet", "origin", "dev"], work);
    const timeouts = vi.mocked(execFileSync).mock.calls.map(([, , options]) => options.timeout);
    expect(timeouts).toEqual([undefined, 60_000]);
  });
});

describe("the steps a proof states", () => {
  const passed = [{ name: "compile", outcome: "success" }];

  it("count only when each succeeded or was skipped, and every named one succeeded", () => {
    expect(stepRefusal(passed, ["compile"])).toBeUndefined();
    expect(stepRefusal([{ name: "x", outcome: "failure" }], ["x"])).toContain("failed");
    expect(stepRefusal([{ ...passed[0], unchecked: "why" }], ["compile"])).toContain("not checked");
    expect(stepRefusal([{ name: "compile", outcome: "skipped" }], ["compile"])).toContain(
      "did not run",
    );
    expect(stepRefusal(passed, [])).toContain("names no step");
  });
});

describe("the parts of a run", () => {
  const onPosix = it.skipIf(process.platform === "win32");

  onPosix("sees the VM of a proof, however its program was started, and no other", async () => {
    const stub = program("some-vm-program", "read line\nexit 0");
    // A name of this test's own: the check looks at the whole machine.
    const folder = `${CLONE}-test-${String(process.pid)}`;
    const starting = (name) => {
      const args = ["run", join(root, "a folder", name)];
      const vm = spawn(`./${basename(stub)}`, args, { cwd: dirname(stub), stdio: "pipe" });
      const ended = new Promise((resolve) => vm.once("exit", resolve));
      return async () => {
        vm.stdin.end("\n");
        await ended;
      };
    };
    expect(TOOLS.running(folder)).toBe(false);
    const another = starting("another-vm");
    expect(TOOLS.running(folder)).toBe(false);
    const proof = starting(folder);
    expect(TOOLS.running(folder)).toBe(true);
    await Promise.all([another(), proof()]);
  });

  it.each([
    ["another registry", "https://example.invalid/yaml/-/yaml-1.tgz"],
    ["another package", "https://registry.npmjs.org/other/-/other-1.tgz"],
  ])("loads no parser from %s", (_, url) => {
    const lockfile = parserLock(parserArchive(), url);
    const fetch = () => expect.unreachable();
    expect(() => pinnedParser({ lockfile, directory: root, fetch })).toThrow("pins no YAML parser");
  });

  onPosix("loads the parser of the pinned release and reads YAML with it", () => {
    const archive = parserArchive();
    const directory = join(root, "unpacked");
    mkdirSync(directory);
    const fetch = (_url, target) => writeFileSync(target, readFileSync(archive));
    const own = pinnedParser({ lockfile: parserLock(archive), directory, fetch });
    expect(own("a: [1]")).toEqual({ a: [1] });
  });

  it("finds the newest address of the VM in the lease file, by an address of its own", () => {
    const lease = (ip, at, mac = "5a:3c:10:4e:1b:7") =>
      `{\n\tip_address=${ip}\n\thw_address=1,${mac}\n\tlease=0x${at}\n}\n`;
    const other = lease("10.0.0.4", "f", "1:2:3:4:5:6");
    const text = lease("10.0.0.2", "1") + lease("10.0.0.3", "a") + other;
    expect(leaseAddress(text, "5a:3c:10:4e:1b:07")).toBe("10.0.0.3");
    expect(leaseAddress("", "5a:3c:10:4e:1b:07")).toBeUndefined();
    expect(macAddress(Buffer.from([0, 1, 2, 3, 255]))).toBe("5a:00:01:02:03:ff");
    expect(macAddress()).not.toBe(macAddress());
  });

  it("lets the VM fetch without a key", () => {
    expect(publicAddress("git@github.com:o/r.git")).toBe("https://github.com/o/r.git");
    expect(publicAddress("https://github.com/o/r.git")).toBe("https://github.com/o/r.git");
  });

  it("keeps a value or a script from breaking out of a step", () => {
    const step = { name: "s", script: "echo", env: { X: "a'; echo broken; '" } };
    expect(stepScript(step, {})).toContain(`'X=a'\\''; echo broken; '\\'''`);
    expect(() => stepScript({ ...step, script: "KEIKO_STEP_END" }, {})).toThrow("unusable");
  });

  onPosix("runs a bash step as a runner does, and hands GITHUB_PATH to the next step", () => {
    const home = join(root, "guest");
    mkdirSync(join(home, "keiko-proof", "src"), { recursive: true });
    mkdirSync(join(home, "keiko-proof", "tmp"));
    const inGuest = (step) =>
      spawnSync("/bin/bash", ["-s"], {
        input: stepScript({ name: "s", env: {}, ...step }, {}),
        env: { HOME: home, PATH: "/usr/bin:/bin" },
        encoding: "utf8",
      });
    // `shell: bash` fails a pipeline whose first command failed; the default shell does not.
    expect(inGuest({ script: "false | true", shell: "bash" }).status).toBe(1);
    expect(inGuest({ script: "false | true" }).status).toBe(0);
    const tools = join(root, "tools");
    mkdirSync(tools);
    writeFileSync(join(tools, "from-an-earlier-step"), "#!/bin/sh\necho found\n", { mode: 0o755 });
    expect(inGuest({ script: `echo '${tools}' >> "$GITHUB_PATH"` }).status).toBe(0);
    // In front of the system's programs: an installed tool replaces the one of the machine.
    writeFileSync(join(tools, "uname"), "#!/bin/sh\necho of-the-step\n", { mode: 0o755 });
    const next = inGuest({ script: 'from-an-earlier-step; uname; echo "temp=$RUNNER_TEMP"' });
    expect(next.stdout).toBe(`found\nof-the-step\ntemp=${join(home, "keiko-proof", "tmp")}\n`);
  });

  it("loads no parser whose archive has another digest", () => {
    const lockfile = parserLock(parserArchive());
    const fetch = (_url, target) => writeFileSync(target, "another archive");
    expect(() => pinnedParser({ lockfile, directory: root, fetch })).toThrow(
      "does not match the digest",
    );
  });
});
