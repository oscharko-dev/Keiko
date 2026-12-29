#!/usr/bin/env node
import { Buffer } from "node:buffer";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { sha256FileChunked } from "./lib/digest.mjs";
import { isMainModule } from "./lib/is-main-module.mjs";
import { checkStagedRoot, RELEASE_MAC_CHECKS } from "./lib/mac-proof/release.mjs";
import { stagedNpmRootArtifact } from "./lib/staged-npm-root.mjs";
import { git, fetchProof, proofRef } from "./verify-mac-proof.mjs";

export function collectMacProofs(root, proofPath, archive) {
  const read = (args) => git(args, root);
  const tree = read(["rev-parse", "HEAD^{tree}"]).trim();
  if (!/^[a-f0-9]{40}$/u.test(tree)) throw new Error("invalid release tree");
  if (process.env.PROOF_TOKEN) {
    const value = Buffer.from("x-access-token:" + process.env.PROOF_TOKEN).toString("base64");
    process.env.GIT_CONFIG_COUNT = "1";
    process.env.GIT_CONFIG_KEY_0 = "http.https://github.com/.extraheader";
    process.env.GIT_CONFIG_VALUE_0 = "AUTHORIZATION: basic " + value;
  }
  const proofs = {};
  for (const id of RELEASE_MAC_CHECKS) proofs[id] = fetchProof(proofRef(tree, id), root);
  writeFileSync(proofPath, JSON.stringify(proofs), { mode: 0o600, flag: "wx" });
  if (archive)
    checkStagedRoot({ git: read, root, productSha256: sha256FileChunked(archive), proofPath });
}

export function stagedArtifact(runId, repository, gh) {
  if (!/^[1-9]\d*$/u.test(runId) || !/^[-.a-z0-9_]+\/[-.a-z0-9_]+$/iu.test(repository))
    throw new Error("expected the authorized staging run");
  const path = "repos/" + repository + "/actions/runs/" + runId;
  const run = JSON.parse(gh(["api", path]));
  if (String(run.id) !== runId) throw new Error("stage run changed");
  const pages = JSON.parse(gh(["api", "--paginate", "--slurp", path + "/artifacts?per_page=100"]));
  return stagedNpmRootArtifact(
    pages.flatMap((page) => page.artifacts),
    run,
  );
}

if (isMainModule(import.meta.url)) {
  const [output, archive] = process.argv.slice(2);
  if (!output || process.argv.length > 5)
    throw new Error("provide the proof destination and optional staged archive");
  if (output === "--stage") {
    const gh = (args) => execFileSync("/usr/bin/gh", args, { encoding: "utf8" });
    const selected = stagedArtifact(archive, process.env.GITHUB_REPOSITORY, gh);
    console.log("artifact-id=" + String(selected.id));
  } else {
    collectMacProofs(process.cwd(), resolve(output), archive);
  }
}
