#!/usr/bin/env node
// Post-publication monitoring only. A historical signature identifies package
// bytes for comparison, never a current admission result or a native Intel run.
import { readFileSync } from "node:fs";
import { sha256FileChunked } from "./lib/digest.mjs";
import { isMainModule } from "./lib/is-main-module.mjs";
import { git, fetchProof, proofRef, REGISTER_PATH } from "./verify-mac-proof.mjs";
import { releaseSignature } from "./lib/mac-proof/release.mjs";

const runtime = "release-mac-runtime-arm64";

export function reviewedDigest({ register, tree, proof, measured }) {
  if (!proof || !releaseSignature(register, proof))
    throw new Error("no authenticated reference for the published npm package");
  return referenceDigest(JSON.parse(proof.text), tree, measured);
}

function referenceDigest(receipt, tree, measured) {
  if (
    receipt.tree !== tree ||
    receipt.check !== runtime ||
    receipt.schema !== 3 ||
    receipt.result !== "success" ||
    receipt.productSha256 !== measured ||
    receipt.receipt?.productSha256 !== measured ||
    receipt.receipt.target !== "macos-arm64"
  )
    throw new Error("published npm bytes differ from the operator's reviewed Mac archive");
  return measured;
}

if (isMainModule(import.meta.url)) {
  const [tag, archive] = process.argv.slice(2);
  if (!/^v\d+\.\d+\.\d+$/u.test(tag)) throw new Error("expected a stable npm version");
  const root = process.cwd();
  const sha = git(["rev-parse", "--verify", "refs/tags/" + tag + "^{commit}"], root).trim();
  if (process.env.RELEASE_SHA && process.env.RELEASE_SHA !== sha)
    throw new Error("published version names another commit");
  const tree = git(["rev-parse", sha + "^{tree}"], root).trim();
  const register = JSON.parse(readFileSync(REGISTER_PATH, "utf8"));
  const proof = fetchProof(proofRef(tree, runtime), root);
  console.log(
    reviewedDigest({
      register,
      tree,
      proof,
      measured: sha256FileChunked(archive),
    }),
  );
}
