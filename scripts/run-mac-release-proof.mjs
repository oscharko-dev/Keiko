#!/usr/bin/env node
// Run from the trusted dev checkout. The operator supplies the reviewed PR
// artifact and its separately checked SHA-256. No guest receives a signing key.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { openSync, closeSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { Guest } from "./lib/mac-proof/guest.mjs";
import { pinnedParser } from "./lib/mac-proof/yaml.mjs";
import { releasePlan } from "./lib/mac-proof/release-plan.mjs";
import {
  RELEASE_MAC_CHECKS,
  RELEASE_NAMESPACE,
  releaseDefinition,
  requireReleaseContent,
  requireReleaseProofs,
} from "./lib/mac-proof/release.mjs";
import { sha256FileChunked } from "./lib/digest.mjs";
import { isMainModule } from "./lib/is-main-module.mjs";
import {
  confined,
  options,
  fetchHead,
  git,
  file,
  mergeTree,
  publicAddress,
  setUp,
  runSteps,
  TOOLS,
  outputFolder,
  SIGNALS,
} from "./run-mac-proof.mjs";
import { REGISTER_PATH, proofRef } from "./verify-mac-proof.mjs";
import { storeCommit, pushRefs, signText } from "./sign-mac-proof.mjs";

// The release key lives in the Secure Enclave of the release owner's Mac. macOS reaches it through
// this library, and ssh-keygen says on stderr when it waits for the owner.
const ENCLAVE = "/usr/lib/ssh-keychain.dylib";

export function reviewedRelease(cwd, head) {
  const { dev, landed } = fetchHead(cwd, head);
  if (git(cwd, "rev-parse", "HEAD") !== dev || git(cwd, "status", "--porcelain") !== "")
    throw new Error("use a clean checkout of current dev");
  const base = landed ? head : dev;
  const tree = mergeTree(cwd, base, head);
  if (!landed && tree !== git(cwd, "rev-parse", head + "^{tree}"))
    throw new Error("update the release PR to current dev before qualifying its artifact");
  const read = (path) => file(cwd, tree + ":" + path);
  const register = JSON.parse(file(cwd, dev + ":" + REGISTER_PATH));
  if (read(REGISTER_PATH) !== file(cwd, dev + ":" + REGISTER_PATH))
    throw new Error("release authority differs from dev");
  for (const check of register.releaseChecks) {
    const definition = releaseDefinition(check, read);
    // Manifest and lock are reviewed data. Their actual PR bytes are part
    // of the statement. Only the trusted dev lock may supply host code.
    const authority = (path) =>
      path === "package.json" || path === "package-lock.json"
        ? read(path)
        : file(cwd, dev + ":" + path);
    if (definition !== releaseDefinition(check, authority))
      throw new Error("merge qualification inputs into dev before signing");
  }
  return {
    base,
    head,
    tree,
    register,
    read,
    hostLock: file(cwd, dev + ":package-lock.json"),
    url: publicAddress(git(cwd, "remote", "get-url", "origin")),
  };
}

function transfer(guest, archive) {
  const destination = 'umask 077; cat > "$HOME/keiko-proof/tmp/keiko-root.tgz"';
  const descriptor = openSync(archive, "r");
  try {
    execFileSync(TOOLS.ssh, [...guest.sshArguments().slice(0, -2), destination], {
      stdio: [descriptor, "ignore", "pipe"],
      timeout: 600000,
    });
  } finally {
    closeSync(descriptor);
  }
}

async function nativeReceipt(guest) {
  const receipt = await guest.run('cat "$HOME/keiko-proof/tmp/npm-runtime-receipt.json"', {
    timeoutMs: 60000,
  });
  if (receipt.code !== 0) throw new Error("no fresh native receipt");
  return JSON.parse(receipt.output);
}

async function measure(guest, input, check, out) {
  const { prepared, parse, sha, archive } = input;
  const plan = releasePlan({ check, read: prepared.read, parse, sha });
  await guest.start();
  if (check.purpose === "native-boundary") {
    const admin = await guest.run(
      "set -eu\nsudo -n /usr/bin/true\n! id keikoqa >/dev/null 2>&1 || exit 1\ntest ! -e /Users/keikoqa",
      { timeoutMs: 20000 },
    );
    if (admin.code !== 0)
      throw new Error(
        "the disposable guest needs passwordless sudo and no existing keikoqa account",
      );
  }
  const host = await setUp(guest, prepared, TOOLS.release(), out);
  if (!host.guest.macos.startsWith(check.macos))
    throw new Error("unexpected guest operating system");
  if (check.product === "staged-root") transfer(guest, archive);
  const env = { GITHUB_SHA: host.merge, GITHUB_EVENT_NAME: "workflow_dispatch" };
  const { steps } = await runSteps(guest, plan, { out, env });
  if (steps.some((step) => step.outcome !== "success")) throw new Error(check.id + " did not pass");
  const result = {
    schema: 3,
    check: check.id,
    tree: prepared.tree,
    definition: releaseDefinition(check, prepared.read),
    at: input.at,
    guestCommit: host.merge,
    guest: { ...host.guest, platform: "darwin", arch: "arm64" },
    result: "success",
    steps,
  };
  if (check.product === "staged-root") result.productSha256 = sha;
  if (check.purpose === "fresh-npm-runtime") result.receipt = await nativeReceipt(guest);
  return result;
}

async function one(input, check) {
  if (TOOLS.running()) throw new Error("a proof VM is still running");
  const { values } = input;
  const out = join(input.out, check.id);
  mkdirSync(out);
  const guest = new Guest({
    tools: { ...TOOLS, vmtool: values.vmtool },
    base: values.vm,
    directory: out,
    sshKey: values["ssh-key"],
  });
  const stop = () => void guest.stop().finally(() => process.exit(2));
  for (const signal of SIGNALS) process.once(signal, stop);
  try {
    return await measure(guest, input, check, out);
  } finally {
    await guest.stop();
    for (const signal of SIGNALS) process.removeListener(signal, stop);
  }
}

/** What the key holder reads before the system asks for the signatures: it does not show the bytes. */
function announce({ prepared, sha }, proofs) {
  const { version } = JSON.parse(prepared.read("package.json"));
  console.log(`Keiko ${version}, commit ${prepared.head}`);
  console.log(`tree ${prepared.tree}, npm SHA-256 ${sha}`);
  for (const [id, { text }] of Object.entries(proofs)) {
    const { result, steps, at } = JSON.parse(text);
    const digest = createHash("sha256").update(text).digest("hex");
    // Re-written from the parsed time: the text of a result may carry control characters.
    const time = new Date(Date.parse(at)).toISOString();
    const measured = `${String(steps.length)} steps passed, measured ${time}`;
    console.log(`${id}: ${result}, ${measured}, statement SHA-256 ${digest}`);
  }
  console.log("Confirm the three signatures only if this is the release you mean.");
}

function signedChecks(input, statements) {
  const { prepared, values, sha } = input;
  const proofs = Object.fromEntries(
    statements.map((statement) => [statement.check, { text: JSON.stringify(statement) + "\n" }]),
  );
  const expected = () => ({ ...prepared, productSha256: sha, proofs, now: Date.now() });
  requireReleaseContent(expected());
  announce(input, proofs);
  for (const proof of Object.values(proofs)) {
    proof.signature = signText(proof.text, values.key, RELEASE_NAMESPACE, { provider: ENCLAVE });
  }
  requireReleaseProofs(expected());
  const refs = {};
  for (const [id, proof] of Object.entries(proofs)) {
    refs[proofRef(prepared.tree, id)] = storeCommit(
      process.cwd(),
      { "proof.json": proof.text, "proof.json.sig": proof.signature },
      "release proof " + id,
    );
  }
  pushRefs(process.cwd(), refs);
}

function reviewedArchive(values) {
  const archive = confined("archive", values.archive);
  if (!/^[a-f0-9]{64}$/u.test(values.sha256) || sha256FileChunked(archive) !== values.sha256)
    throw new Error("reviewed npm digest differs");
  return archive;
}

function measured(folder, id) {
  try {
    return JSON.parse(readFileSync(join(folder, id, "result.json"), "utf8"));
  } catch {
    throw new Error(`no measured result for ${id} in the folder`);
  }
}

/** Signs what an earlier `--no-sign` run measured, so that the measuring account needs no key. */
function signResults(argv) {
  const names = ["sign-results", "head", "archive", "sha256", "key"];
  const spec = Object.fromEntries(names.map((name) => [name, { type: "string" }]));
  const { values } = parseArgs({ args: argv, options: spec });
  const missing = names.find((name) => values[name] === undefined);
  if (missing) throw new Error(`--${missing} is missing`);
  reviewedArchive(values);
  const folder = confined("sign-results", values["sign-results"]);
  const prepared = reviewedRelease(process.cwd(), values.head);
  const statements = RELEASE_MAC_CHECKS.map((id) => measured(folder, id));
  const foreign = statements.some(
    (statement) =>
      statement.tree !== prepared.tree ||
      (statement.productSha256 ?? values.sha256) !== values.sha256,
  );
  if (foreign) throw new Error("a measured result names another tree or package");
  signedChecks(
    { prepared, values: { key: confined("key", values.key) }, sha: values.sha256 },
    statements,
  );
}

export async function qualify(argv) {
  if (argv.some((word) => word.startsWith("--sign-results"))) return signResults(argv);
  const values = options(argv, { archive: { type: "string" }, sha256: { type: "string" } });
  if (!values.archive || values.base || values["red-control"] || argv.includes("--check"))
    throw new Error("use --archive with the release head");
  const archive = reviewedArchive(values);
  const sha = values.sha256;
  const prepared = reviewedRelease(process.cwd(), values.head);
  const out = outputFolder(values.out);
  const parse = pinnedParser({ lockfile: prepared.hostLock, directory: out });
  const input = { prepared, out, values, archive, sha, parse, at: new Date().toISOString() };
  const statements = [];
  for (const id of [...RELEASE_MAC_CHECKS].reverse()) {
    const check = prepared.register.releaseChecks.find((entry) => entry.id === id);
    const statement = await one(input, check); // NOSONAR javascript:S9382 -- one disposable guest at a time
    writeFileSync(join(out, id, "result.json"), JSON.stringify(statement) + "\n", { flag: "wx" });
    statements.push(statement);
  }
  if (values.sign) signedChecks(input, statements);
  console.log(
    "Mac release checks passed for tree " +
      prepared.tree +
      " and npm SHA-256 " +
      sha +
      ", published=" +
      String(values.sign),
  );
}

if (isMainModule(import.meta.url)) await qualify(process.argv.slice(2));
