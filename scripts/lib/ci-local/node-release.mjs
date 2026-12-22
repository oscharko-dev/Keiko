// The official Node.js release the macOS jobs of the local CI run use (docs/qa/local-ci.md), as on a hosted
// runner. The developer's own Node.js can be built differently: Homebrew's keeps its code in a separate
// library, and a check that copies the program then fails here and passes on GitHub.

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { basename, join, resolve } from "node:path";

import {
  approvedNodeStageArguments,
  loadPortableRuntimeApprovals,
} from "../../portable-runtime-approvals.mjs";
import { sha256FileChunked } from "../digest.mjs";

const REPOSITORY = resolve(import.meta.dirname, "..", "..", "..");
const CURL = ["--proto", "=https", "--tlsv1.2", "--fail", "--silent", "--show-error", "--location"];

/** The archive and digest this repository approves for the portable product, the version CI pins. */
export function approvedRelease() {
  const approvals = loadPortableRuntimeApprovals(REPOSITORY);
  const approved = approvedNodeStageArguments(approvals, "macos-arm64");
  return { url: approved.nodeArchiveUrl, sha256: approved.nodeArchiveSha256 };
}

function download(url, target) {
  const stdio = ["ignore", "ignore", "pipe"];
  execFileSync("/usr/bin/curl", [...CURL, "--output", target, url], { stdio });
}

/** The folder of the release below `cache`. It is downloaded and checked once. */
export function nodeRelease(cache, { url, sha256 } = approvedRelease(), fetchFile = download) {
  const name = basename(url, ".tar.gz");
  const folder = join(cache, name);
  if (existsSync(folder)) return folder;
  mkdirSync(cache, { recursive: true });
  const partial = mkdtempSync(join(cache, "partial-"));
  try {
    const archive = join(partial, "archive.tar.gz");
    fetchFile(url, archive);
    if (sha256FileChunked(archive) !== sha256) {
      throw new Error(`${url} does not have the digest this repository approves`);
    }
    execFileSync("/usr/bin/tar", ["-xzf", archive, "-C", partial]);
    renameSync(join(partial, name), folder);
  } finally {
    rmSync(partial, { recursive: true, force: true });
  }
  return folder;
}
