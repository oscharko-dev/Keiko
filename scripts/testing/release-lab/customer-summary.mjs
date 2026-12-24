import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  profileDirectories,
  readCustomerProfile,
  releaseIdentity,
  selectedProfiles,
  summaryLane,
} from "./customer-receipts.mjs";
import { customerTagReceipt } from "./customer-tag-evidence.mjs";

function profileTimings(profiles, caller) {
  const attempts = execFileSync(
    "gh",
    [
      "api",
      "--paginate",
      "--slurp",
      `repos/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}/attempts/${process.env.GITHUB_RUN_ATTEMPT}/jobs?per_page=100`,
    ],
    { encoding: "utf8" },
  );
  const jobs = JSON.parse(attempts).flatMap(({ jobs: entries }) => entries);
  return profiles.map((profile) => {
    const label = `Customer case (${profile})`;
    const matches = jobs.filter(({ name }) => name === `${caller} / ${label}`);
    const [job] = matches;
    const elapsed = Date.parse(job?.completed_at) - Date.parse(job?.started_at);
    if (matches.length !== 1 || job.conclusion !== "success" || !(elapsed > 0)) {
      throw new Error(`missing successful runner timing for ${profile}`);
    }
    return `| ${profile} | ${(elapsed / 60_000).toFixed(2)} | ${Math.ceil(elapsed / 60_000)} |`;
  });
}

const [directory, stagedSha256 = "", stagedArtifactId] = process.argv.slice(2);
const profiles = selectedProfiles(process.env.CUSTOMER_PROFILE_SELECTION);
const identity = releaseIdentity();
const candidateCommit = process.env.CUSTOMER_CANDIDATE_COMMIT ?? "";
const { lane, caller } = summaryLane({
  stagedSha256,
  candidateCommit,
  selection: process.env.CUSTOMER_PROFILE_SELECTION,
  refType: process.env.GITHUB_REF_TYPE,
});
// A candidate names its own version; a release takes the version of the tagged checkout.
const version =
  lane === "candidate"
    ? process.env.CUSTOMER_CANDIDATE_VERSION
    : JSON.parse(readFileSync("package.json", "utf8")).version;
// The commit the archive was packed from: the candidate's own, or the tag's.
const buildCommit = lane === "candidate" ? candidateCommit : identity.commit;
const stage = lane === "controls" ? undefined : { sha256: stagedSha256, version, buildCommit };
const artifactLane = lane === "controls" ? "controls" : "staged";
const directories = profileDirectories(directory, profiles, artifactLane, identity.attempt);
const receipts = profiles.flatMap((profile, index) =>
  readCustomerProfile(directories[index], profile, identity, stage),
);
const source =
  process.env.CUSTOMER_CANDIDATE_PUBLISHED === "true"
    ? "Bytes published by npm for release commit"
    : "Packed by this run from commit";
const heading =
  lane === "candidate"
    ? [
        "## Customer environment candidate",
        "",
        `${source} \`${candidateCommit}\`, archive SHA-256 \`${stagedSha256}\`. This run approves nothing for publication.`,
      ]
    : ["## Customer environment release gate"];
const report = [
  ...heading,
  "",
  `Lab version \`${identity.labVersion}\``,
  "",
  "| Profile | Case | Version | Installed archive SHA-256 | Built from | Observed verdict | Installed case elapsed minutes |",
  "| --- | --- | --- | --- | --- | --- | ---: |",
  ...receipts.map(
    (row) =>
      `| ${row.profile} | ${row.file} | ${row.version} | \`${row.tarballSha256}\` | \`${row.buildCommit}\` | ${row.verdict} | ${(row.elapsedMs / 60_000).toFixed(2)} |`,
  ),
  "",
  "| Profile | GitHub job minutes | Rounded runner minutes |",
  "| --- | ---: | ---: |",
  ...profileTimings(profiles, caller),
  "",
].join("\n");
appendFileSync(process.env.GITHUB_STEP_SUMMARY, report);
process.stdout.write(report);

// Only a release's own tag build may approve an archive for publication.
if (lane === "staged") {
  const proof = customerTagReceipt(identity, stage.version, stagedArtifactId, stage.sha256);
  writeFileSync(join(process.env.RUNNER_TEMP, "qualified-npm-root.json"), JSON.stringify(proof), {
    flag: "wx",
  });
}
