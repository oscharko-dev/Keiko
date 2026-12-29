// The operator owns the tree and archive. Emulate only the remote, transport,
// disposable machine and signing destination. The production plan and verifier
// run normally and consume real signed bytes made by a private test key.
import { afterEach, beforeEach, it, expect, vi } from "vitest";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { parse } from "yaml";
import { sha256FileChunked } from "../lib/digest.mjs";
import { signedReleaseFixture } from "./support/release-mac-fixture.mjs";
import { qualify } from "../run-mac-release-proof.mjs";
import { releaseSignature } from "../lib/mac-proof/release.mjs";

const host = vi.hoisted(() => ({}));
const gitCommit = "c".repeat(40);
const source = "d".repeat(40);

vi.mock("node:child_process", async (original) => {
  const actual = await original();
  return {
    ...actual,
    execFileSync: (tool, args, options) => {
      if (tool !== "fake-transfer") return actual.execFileSync(tool, args, options);
      host.uploads.push({
        archive: readFileSync(options.stdio[0], "utf8"),
        destination: args.at(-1),
      });
      return "";
    },
  };
});

vi.mock("../lib/mac-proof/guest.mjs", () => ({
  Guest: class {
    constructor({ directory }) {
      this.id = directory.split(/[/\\]/u).at(-1);
    }
    start() {
      host.boots.push(this.id);
    }
    stop() {
      host.stops.push(this.id);
    }
    sshArguments() {
      return ["guest", "/bin/bash", "-s"];
    }
    run(script) {
      if (script.includes("sudo -n")) return { code: host.admin };
      return { code: host.receiptCode, output: JSON.stringify(host.receipt) };
    }
  },
}));
vi.mock("../lib/mac-proof/yaml.mjs", () => ({
  pinnedParser: ({ lockfile }) => {
    if (lockfile !== host.hostLock) throw new Error("untrusted parser lock");
    return parse;
  },
}));
vi.mock("../sign-mac-proof.mjs", async (original) => {
  const actual = await original();
  host.signText = actual.signText;
  return {
    ...actual,
    signText: (...args) => {
      // The fixture signs before a test has its lists.
      host.signed?.push({ text: args[0], printed: host.printed.join("\n") });
      return host.signText(...args);
    },
    storeCommit: (_cwd, files) => {
      host.published.push(files);
      return gitCommit;
    },
    pushRefs: (_cwd, refs) => {
      host.refs = Object.keys(refs);
    },
  };
});
vi.mock("../run-mac-proof.mjs", () => ({
  confined: (_flag, path) => path,
  options: (args) => ({ ...host.values, sign: !args.includes("--no-sign") }),
  fetchHead: () => ({ dev: source, landed: host.landed }),
  git: (_cwd, op, ...args) => {
    if (op === "status") return host.dirty;
    if (op === "remote") return "https://github.com/example/project.git";
    if (args[0] === "HEAD") return source;
    return host.headTree;
  },
  file: (_cwd, spec) => host.source(spec),
  mergeTree: () => host.tree,
  publicAddress: (url) => url,
  setUp: () => ({ merge: gitCommit, guest: { macos: host.macos } }),
  runSteps: (_vm, plan) => ({
    steps: plan.steps.map((step) => ({ name: step.name, outcome: host.outcome })),
  }),
  outputFolder: () => {
    const out = join(host.directory, "journeys");
    mkdirSync(out);
    return out;
  },
  TOOLS: { running: () => host.busy, release: () => ({}), ssh: "fake-transfer" },
  SIGNALS: ["SIGINT"],
}));

function trustedFile(spec) {
  const [authority, path] = spec.split(":");
  if (path === "docs/qa/mac-proof.json")
    return JSON.stringify(host.register) + (host.replaced && authority === host.tree ? " " : "");
  if (path === "package-lock.json") return authority === source ? host.hostLock : "reviewed lock";
  return (
    readFileSync(path, "utf8") + (authority === host.tree && path === host.edit ? "# change" : "")
  );
}

beforeEach(() => {
  const directory = mkdtempSync(join(tmpdir(), "release-operator-"));
  const archive = join(directory, "keiko-root.tgz");
  writeFileSync(archive, "reviewed bytes");
  const sha256 = sha256FileChunked(archive);
  const tree = "b".repeat(40);
  const receipt = {
    commit: gitCommit,
    productSha256: sha256,
    target: "macos-arm64",
    productOrigin: "staged-release",
    admission: "succeeded",
  };
  const bundle = signedReleaseFixture(directory, tree, sha256, {}, receipt);
  Object.assign(host, {
    directory,
    tree,
    headTree: tree,
    receipt,
    hostLock: "trusted dev lock",
    source: trustedFile,
    register: bundle.register,
    macos: bundle.register.releaseChecks[0].macos + "1",
    dirty: "",
    landed: false,
    admin: 0,
    receiptCode: 0,
    outcome: "success",
    busy: false,
    replaced: false,
    edit: undefined,
    signed: [],
    printed: [],
    boots: [],
    stops: [],
    uploads: [],
    published: [],
    refs: [],
    values: { head: gitCommit, key: bundle.signer, archive, sha256 },
  });
});
afterEach(() => rmSync(host.directory, { recursive: true, force: true }));

it("measures three independent guests but transfers only the two installed-product archives", async () => {
  await qualify([]);
  expect(host.boots).toHaveLength(3);
  expect(host.stops).toStrictEqual(host.boots);
  expect(host.uploads.map((value) => value.archive)).toStrictEqual([
    "reviewed bytes",
    "reviewed bytes",
  ]);
  expect(host.refs).toHaveLength(3);
  for (const name of host.refs) expect(name).toContain(host.tree);
  for (const entry of host.published) expect(JSON.parse(entry["proof.json"]).tree).toBe(host.tree);
});

it("can observe the landed squash without publishing anything", async () => {
  host.landed = true;
  await qualify(["--no-sign"]);
  expect(host.stops).toHaveLength(3);
  expect(host.refs).toHaveLength(0);
});

it.each([
  ["dirty", { dirty: " M scripts/release-publish.mjs" }, "clean checkout"],
  ["different PR tree", { headTree: "a".repeat(40) }, "update the release PR"],
  ["foreign authority", { replaced: true }, "authority differs"],
  ["unreviewed commands", { edit: ".github/workflows/release.yml" }, "before signing"],
  ["occupied guest", { busy: true }, "still running"],
  ["non-disposable guest", { admin: 1 }, "passwordless sudo"],
  ["wrong operating system", { macos: "14.1" }, "guest operating system"],
  ["red guest", { outcome: "failure" }, "did not pass"],
  ["unreadable receipt", { receiptCode: 1 }, "fresh native receipt"],
  [
    "foreign installed archive",
    { receipt: { productSha256: "f".repeat(64) } },
    "exact staged release",
  ],
])(
  "refuses %s, destroys all started guests, transports no reference",
  async (_case, edit, message) => {
    Object.assign(host, edit);
    await expect(qualify([])).rejects.toThrow(message);
    expect(host.stops).toStrictEqual(host.boots);
    expect(host.refs).toHaveLength(0);
    expect(host.published).toHaveLength(0);
  },
);
it("refuses a second archive before the first guest boots", async () => {
  writeFileSync(host.values.archive, "replacement");
  await expect(qualify([])).rejects.toThrow("reviewed npm digest differs");
  expect(host.boots).toStrictEqual([]);
});

// The agent that measures holds no release key: the key holder signs the measured results later.
const signing = () => {
  const { head, archive, sha256, key } = host.values;
  const folder = join(host.directory, "journeys");
  const flags = { "sign-results": folder, head, archive, sha256, key };
  return Object.entries(flags).flatMap(([name, value]) => ["--" + name, value]);
};

it("signs the results of an unsigned run as the release, without starting a guest", async () => {
  await qualify(["--no-sign"]);
  await qualify(signing());
  expect(host.boots).toHaveLength(3);
  expect(host.refs).toHaveLength(3);
  for (const entry of host.published) {
    const proof = { text: entry["proof.json"], signature: entry["proof.json.sig"] };
    expect(releaseSignature(host.register, proof)).toBe(true);
  }
});

it.each([
  ["another tree", { tree: "a".repeat(40) }],
  ["another package", { productSha256: "a".repeat(64) }],
])("asks for no signature when a result names %s", async (_name, change) => {
  await qualify(["--no-sign"]);
  const file = join(host.directory, "journeys", "release-mac-customer-shape", "result.json");
  const result = JSON.parse(readFileSync(file, "utf8"));
  writeFileSync(file, JSON.stringify({ ...result, ...change }));
  await expect(qualify(signing())).rejects.toThrow("another tree or package");
  expect(host.published).toHaveLength(0);
});

it.each([
  ["a failed result", { result: "failure" }],
  ["a failed step", { steps: [{ name: "build", outcome: "failure" }] }],
  ["an old measurement", { at: "2020-01-01T00:00:00.000Z" }],
])("asks for no signature at all over %s", async (_name, change) => {
  await qualify(["--no-sign"]);
  const file = join(host.directory, "journeys", "release-mac-runtime-arm64", "result.json");
  const result = JSON.parse(readFileSync(file, "utf8"));
  writeFileSync(file, JSON.stringify({ ...result, ...change }));
  await expect(qualify(signing())).rejects.toThrow("release-mac-runtime-arm64");
  expect(host.signed).toHaveLength(0);
});

it("asks for no signature when a result is missing", async () => {
  await qualify(["--no-sign"]);
  rmSync(join(host.directory, "journeys", "release-mac-native-boundary", "result.json"));
  await expect(qualify(signing())).rejects.toThrow("release-mac-native-boundary");
  expect(host.signed).toHaveLength(0);
});

it("shows version, commit and each result before the first signature, then signs those bytes", async () => {
  vi.spyOn(console, "log").mockImplementation((line) => host.printed.push(line));
  await qualify(["--no-sign"]);
  await qualify(signing());
  const [first] = host.signed;
  const { version } = JSON.parse(readFileSync("package.json", "utf8"));
  expect(first.printed).toContain(`Keiko ${version}, commit ${host.values.head}`);
  expect(first.printed).toContain(`npm SHA-256 ${host.values.sha256}`);
  expect(host.signed).toHaveLength(3);
  for (const { text } of host.signed) {
    const { check } = JSON.parse(text);
    const digest = createHash("sha256").update(text).digest("hex");
    expect(first.printed).toMatch(new RegExp(`${check}: success, .*SHA-256 ${digest}`, "u"));
  }
});

it("prints the time of a measurement as a time, never as the text it was written as", async () => {
  vi.spyOn(console, "log").mockImplementation((line) => host.printed.push(line));
  await qualify(["--no-sign"]);
  const file = join(host.directory, "journeys", "release-mac-runtime-arm64", "result.json");
  const result = JSON.parse(readFileSync(file, "utf8"));
  const at = `${new Date(result.at).toUTCString()} (\u001b[2K)`;
  writeFileSync(file, JSON.stringify({ ...result, at }));
  await qualify(signing());
  expect(host.printed.join("\n")).not.toContain("\u001b");
});
