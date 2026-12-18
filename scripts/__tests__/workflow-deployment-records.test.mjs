import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";
import { parse } from "yaml";

// A job that references an environment creates a GitHub Deployment unless it sets
// `deployment: false`. The Deployments panel is the record of what Keiko actually shipped, and
// check-release-alignment.mjs reads the npm-publish deployment to compare it with npm `latest`.
// Only a job that publishes a release artifact may therefore record one. An environment used to
// scope a credential (an App key, a read token) or a dev rehearsal keeps its secrets, branch
// policy and reviewers, but records nothing: it ran on every dev push and every release request
// and buried the real publishes under hundreds of entries.
const PUBLISHING_ENVIRONMENTS = new Map([
  ["release.yml#publish", "npm-publish"],
  ["npm-folder-publish.yml#publish", "npm-folder-publish"],
  ["coding-runtime-publish.yml#publish", "npm-runtime-publish"],
]);
const STABLE_TAG_ONLY_DEPLOYMENT = "${{ github.ref != 'refs/heads/dev' }}";

const workflowsDirectory = resolve(import.meta.dirname, "../../.github/workflows");

function environmentJobs() {
  const jobs = [];
  for (const file of readdirSync(workflowsDirectory).filter((name) => /\.ya?ml$/u.test(name))) {
    const workflow = parse(readFileSync(resolve(workflowsDirectory, file), "utf8"));
    for (const [id, job] of Object.entries(workflow?.jobs ?? {})) {
      if (job?.environment !== undefined)
        jobs.push({ key: `${file}#${id}`, environment: job.environment });
    }
  }
  return jobs;
}

describe("workflow deployment records", () => {
  const jobs = environmentJobs();

  it("finds every environment-bound job (vacuity guard)", () => {
    expect(jobs.length).toBeGreaterThanOrEqual(PUBLISHING_ENVIRONMENTS.size + 4);
    for (const key of PUBLISHING_ENVIRONMENTS.keys()) {
      expect(jobs.map((job) => job.key)).toContain(key);
    }
  });

  it("records a deployment only for a job that publishes a release artifact", () => {
    for (const { key, environment } of jobs) {
      const publishing = PUBLISHING_ENVIRONMENTS.get(key);
      if (publishing !== undefined) {
        // The plain string form keeps GitHub's deployment record; alignment reads npm-publish.
        expect(environment, key).toBe(publishing);
      } else if (key === "portable-assets.yml#stage-linux-production") {
        // The stable tag signs and ships the Linux asset; a dev push only rehearses it.
        expect(environment.deployment, key).toBe(STABLE_TAG_ONLY_DEPLOYMENT);
      } else {
        expect(environment, `${key}: set deployment: false or list it as publishing`).toMatchObject(
          {
            deployment: false,
          },
        );
        expect(typeof environment.name, key).toBe("string");
      }
    }
  });
});
