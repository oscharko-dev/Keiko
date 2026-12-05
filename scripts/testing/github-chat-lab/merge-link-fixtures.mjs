import { Buffer } from "node:buffer";
import { URLSearchParams } from "node:url";
import { randomUUID } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readLabJson, requireLab } from "./lab-session.mjs";
import { expectGitHub } from "./lab-api.mjs";

const MODES = ["governed-assist", "supervised-coding", "autonomous-delivery", "dual-link"];

export function mergeFixtureSuffix(generation) {
  if (generation === undefined) return "";
  requireLab(/^[a-z0-9][a-z0-9-]{0,31}$/u.test(generation), "merge-fixture-generation-invalid");
  return `-${generation}`;
}

/** Bind all fixture refs to a private per-session generation. Retries reuse their owned PR. */
function fixturePrefix(session, repo, generation) {
  const planName = `release-2-4613-merge-link-fixtures${mergeFixtureSuffix(generation)}.json`;
  const path = join(session.directory, planName);
  if (!existsSync(path))
    writeFileSync(path, JSON.stringify({ repositoryId: repo.id, id: randomUUID() }), {
      mode: 0o600,
      flag: "wx",
    });
  const plan = readLabJson(session.directory, planName, "merge-fixture-generation-missing");
  requireLab(
    plan.repositoryId === repo.id && /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/u.test(plan.id),
    "merge-fixture-generation-mismatch",
  );
  return `keiko-4613-merge-${plan.id}`;
}

async function ensureRef(api, root, ref, sha) {
  const existing = await api(`${root}/git/ref/heads/${ref}`);
  if (existing.status === 200) return existing.value.object.sha;
  requireLab(existing.status === 404, "merge-fixture-ref-unavailable");
  const created = expectGitHub(
    await api(`${root}/git/refs`, { method: "POST", data: { ref: `refs/heads/${ref}`, sha } }),
    201,
    "merge-fixture-ref-create-refused",
  );
  requireLab(
    created.ref === `refs/heads/${ref}` && created.object.sha === sha,
    "merge-fixture-ref-readback-mismatch",
  );
  return sha;
}

async function fixtureChange(api, root, branch, stem) {
  const file = `qualification/${stem}.txt`;
  const content = Buffer.from(`Synthetic release 2 qualification: ${stem}\n`).toString("base64");
  const current = await api(`${root}/contents/${file}?ref=${branch}`);
  if (current.status === 200) {
    requireLab(
      current.value?.content.replaceAll("\n", "") === content,
      "merge-fixture-content-mismatch",
    );
    return;
  }
  requireLab(current.status === 404, "merge-fixture-content-unavailable");
  expectGitHub(
    await api(`${root}/contents/${file}`, {
      method: "PUT",
      data: { branch, content, message: "Add synthetic connector merge fixture" },
    }),
    201,
    "merge-fixture-commit-refused",
  );
}

export async function advanceMergeFixtureBase(api, target, phase) {
  const { root, base } = target;
  const read = async () =>
    expectGitHub(await api(`${root}/git/ref/heads/${base}`), 200, "merge-fixture-base-unavailable")
      .object.sha;
  const before = await read();
  await fixtureChange(api, root, base, `${base}-${phase}`);
  const after = await read();
  const commit = expectGitHub(
    await api(`${root}/git/commits/${after}`),
    200,
    "merge-fixture-base-commit-unavailable",
  );
  requireLab(
    after !== before &&
      commit.sha === after &&
      commit.parents.length === 1 &&
      commit.parents[0].sha === before,
    "merge-fixture-base-did-not-advance-once",
  );
}

export async function mergeLinkFixture(session, repo, api, mode, generation) {
  requireLab(MODES.includes(mode), "merge-fixture-mode-invalid");
  const stem = `${fixturePrefix(session, repo, generation)}-${mode}`;
  const base = `${stem}-base`;
  const head = `${stem}-head`;
  const root = `/repos/${repo.full_name}`;
  const upstream = expectGitHub(
    await api(`${root}/git/ref/heads/${encodeURIComponent(repo.default_branch)}`),
    200,
    "merge-fixture-origin-unavailable",
  );
  const start = await ensureRef(api, root, base, upstream.object.sha);
  await ensureRef(api, root, head, start);
  await fixtureChange(api, root, head, stem);
  const title = `Synthetic connector qualification ${mode}`;
  const query = new URLSearchParams({ state: "all", head: `${repo.owner.login}:${head}`, base });
  const found = expectGitHub(
    await api(`${root}/pulls?${query}`),
    200,
    "merge-fixture-list-unavailable",
  );
  requireLab(Array.isArray(found) && found.length <= 1, "merge-fixture-pull-ambiguous");
  const pull =
    found[0] ??
    expectGitHub(
      await api(`${root}/pulls`, {
        method: "POST",
        data: { title, base, head, body: "Synthetic connector qualification." },
      }),
      201,
      "merge-fixture-pull-create-refused",
    );
  requireLab(
    pull.base.ref === base &&
      pull.head.ref === head &&
      pull.base.repo.id === repo.id &&
      pull.head.repo.id === repo.id &&
      pull.title === title,
    "merge-fixture-pull-mismatch",
  );
  return { root, number: pull.number, head: pull.head.sha, base, mode };
}
