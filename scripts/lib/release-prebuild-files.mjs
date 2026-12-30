// ADR-0178 D10: every file a release pull request built is named with its SHA-256 in one list, and
// that list is attested by the pull request's run. The stable tag build takes the files only when
// the attestation names that pull request's merge ref, the merge commit it names is the merge of the
// released head into reviewed code, and the downloaded files are exactly the listed ones.
//
// The run's name, jobs and artifacts are written by whatever workflow file the run used, and a
// second pull request from the same head into another branch runs another file. Only the signed
// identity of the run says which ref, and so which code, produced the list.

import { createHash } from "node:crypto";
import { createReadStream, lstatSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative, sep } from "node:path";

import { inOrder } from "./ci-local/in-order.mjs";

import { readFound } from "./github-api.mjs";

export const DIGEST_ARTIFACT_NAME = "release-file-digests";

const WORKFLOW_PATH = ".github/workflows/portable-assets.yml";
const COMMIT_SHA = /^[0-9a-f]{40}$/u;

function filesUnder(root, directory = root) {
  return readdirSync(directory).flatMap((name) => {
    const path = join(directory, name);
    const entry = lstatSync(path);
    if (entry.isDirectory()) return filesUnder(root, path);
    if (!entry.isFile()) throw new Error(`${relative(root, path)} is not a regular file`);
    return [relative(root, path).split(sep).join("/")];
  });
}

async function sha256Of(path) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

/** One `<sha256>  <path>` line per file under `root`, sorted by path. */
async function fileDigestList(root) {
  // One file at a time: release files are large, and there are many.
  const lines = await inOrder(
    filesUnder(root).sort(),
    async (path) => `${await sha256Of(join(root, path))}  ${path}`,
  );
  if (lines.length === 0) throw new Error("there is no release file to list");
  return `${lines.join("\n")}\n`;
}

export async function writeFileDigestList(root, listPath) {
  writeFileSync(listPath, await fileDigestList(root));
}

/** Refuses a changed, added or missing file. */
export async function assertFilesMatchList(root, listPath) {
  if ((await fileDigestList(root)) !== readFileSync(listPath, "utf8")) {
    throw new Error("the downloaded files are not the ones the pull request's run listed");
  }
}

// The certificate names the run that signed. Another run can copy the files and the list, but the
// manifests inside them name the run that built them.
function verifiedCertificates({ runGh, repository, listPath, number }) {
  const result = runGh([
    "attestation",
    "verify",
    listPath,
    "--repo",
    repository,
    "--signer-workflow",
    `${repository}/${WORKFLOW_PATH}`,
    "--source-ref",
    `refs/pull/${String(number)}/merge`,
    "--format",
    "json",
  ]);
  if (result?.status !== 0) {
    throw new Error("the file list carries no attestation of the pull request's run");
  }
  return JSON.parse(String(result.stdout)).map(
    (entry) => entry?.verificationResult?.signature?.certificate,
  );
}

function attestedMergeCommits(selected) {
  const { repository, runId, runAttempt } = selected;
  const signer = `https://github.com/${repository}/actions/runs/${String(runId)}/attempts/${String(runAttempt)}`;
  return verifiedCertificates(selected)
    .filter((certificate) => certificate?.runInvocationURI === signer)
    .map((certificate) => certificate.sourceRepositoryDigest);
}

/** For an audit long after the upload expired: the bytes themselves must carry the attestation. */
export function assertRootAttested({ runGh, repository, path, number, headSha, releasedSha }) {
  const certificates = verifiedCertificates({ runGh, repository, listPath: path, number });
  const proven = certificates.some((certificate) =>
    mergesHeadIntoReleasedCode({
      runGh,
      repository,
      mergeSha: certificate?.sourceRepositoryDigest,
      headSha,
      releasedSha,
    }),
  );
  if (!proven)
    throw new Error("the attested run did not merge the released head into reviewed code");
}

// A pull_request run takes its workflow file from the merge commit, so that commit has to merge the
// released head into code that is already part of the released commit: its first parent is never a
// branch somebody prepared.
function mergesHeadIntoReleasedCode({ runGh, repository, mergeSha, headSha, releasedSha }) {
  if (!COMMIT_SHA.test(String(mergeSha))) return false;
  const commit = readFound(runGh, `repos/${repository}/commits/${mergeSha}`, "the merge commit");
  const [base, head, ...rest] = (commit?.parents ?? []).map((parent) => parent?.sha);
  if (head !== headSha || rest.length > 0 || !COMMIT_SHA.test(String(base))) return false;
  const path = `repos/${repository}/compare/${base}...${releasedSha}`;
  return readFound(runGh, path, "the base of the merge commit")?.merge_base_commit?.sha === base;
}

/** Throws unless the list was attested by the selected run of the released pull request. */
export function assertListAttested(selected) {
  const { runGh, repository, headSha, releasedSha } = selected;
  const commits = attestedMergeCommits(selected);
  const proven = commits.some((mergeSha) =>
    mergesHeadIntoReleasedCode({ runGh, repository, mergeSha, headSha, releasedSha }),
  );
  if (!proven) {
    throw new Error("the attested run did not merge the released head into reviewed code");
  }
}
