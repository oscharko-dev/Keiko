import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PROFILES, readCustomerProfile, releaseIdentity } from "./customer-receipts.mjs";
import { customerTagReceipt } from "./customer-tag-evidence.mjs";

function profileTimings(profiles, lane) {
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
    const expectedPrefix =
      lane === "staged"
        ? "Customer environment release gate"
        : process.env.GITHUB_REF_TYPE === "tag"
          ? "Customer environment reference controls"
          : "Calibrate customer environment controls";
    const matches = jobs.filter(({ name }) => name === expectedPrefix + " / " + label);
    const [job] = matches;
    const elapsed = Date.parse(job?.completed_at) - Date.parse(job?.started_at);
    if (matches.length !== 1 || job.conclusion !== "success" || !(elapsed > 0)) {
      throw new Error(`missing successful runner timing for ${profile}`);
    }
    return `| ${profile} | ${(elapsed / 60_000).toFixed(2)} | ${Math.ceil(elapsed / 60_000)} |`;
  });
}

const [directory, stagedSha256, stagedArtifactId] = process.argv.slice(2);
const profiles = Object.keys(PROFILES);
const identity = releaseIdentity();
const stage =
  stagedSha256 === undefined || stagedSha256 === ""
    ? undefined
    : {
        sha256: stagedSha256,
        version: JSON.parse(readFileSync("package.json", "utf8")).version,
      };
const lane = stage === undefined ? "controls" : "staged";
const expectedFolders = profiles.map(
  (profile) => `customer-${lane}-${identity.attempt}-${profile}`,
);
const folders = readdirSync(directory);
if (
  folders.length !== expectedFolders.length ||
  expectedFolders.some((folder) => !folders.includes(folder))
) {
  throw new Error("missing or extra customer environment profile artifacts");
}
const receipts = profiles.flatMap((profile, index) =>
  readCustomerProfile(join(directory, expectedFolders[index]), profile, identity, stage),
);
const report = [
  "## Customer environment release gate",
  "",
  `Lab version \`${identity.labVersion}\``,
  "",
  "| Profile | Artifact | Version | Observed verdict | Installed case elapsed minutes |",
  "| --- | --- | --- | --- | ---: |",
  ...receipts.map(
    (row) =>
      `| ${row.profile} | ${row.file} | ${row.version} | ${row.verdict} | ${(row.elapsedMs / 60_000).toFixed(2)} |`,
  ),
  "",
  "| Profile | GitHub job minutes | Rounded runner minutes |",
  "| --- | ---: | ---: |",
  ...profileTimings(profiles, lane),
  "",
].join("\n");
appendFileSync(process.env.GITHUB_STEP_SUMMARY, report);
process.stdout.write(report);

if (stage !== undefined) {
  const proof = customerTagReceipt(identity, stage.version, stagedArtifactId, stage.sha256);
  writeFileSync(join(process.env.RUNNER_TEMP, "qualified-npm-root.json"), JSON.stringify(proof), {
    flag: "wx",
  });
}
