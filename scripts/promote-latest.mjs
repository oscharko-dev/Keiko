#!/usr/bin/env node
// Owner promotion of an already published `next` version to `latest`, on npm and on GitHub. It
// moves two pointers and publishes no bytes. npm is authorized by Trusted Publishing: a short-lived
// token for this workflow file, bound to "Allow npm dist-tag" (ADR-0130). The npm bundled with the
// governed Node cannot do that exchange for dist-tags, so the two registry calls are made here, the
// same ones npm 11.21 makes. Everything is checked before the first write; a second run does only
// what is left.
import { Buffer } from "node:buffer";
import { setTimeout as delay } from "node:timers/promises";
import { URL } from "node:url";

import { isMainModule } from "./lib/is-main-module.mjs";
import { parseStableVersion } from "./lib/stable-version.mjs";

const PACKAGE = "@oscharko-dev/keiko";
const ESCAPED = "@oscharko-dev%2fkeiko";
const REGISTRY = "https://registry.npmjs.org";
const GITHUB = "https://api.github.com";
const PROVENANCE = "https://slsa.dev/provenance/v1";
const TARGETS = ["macos-arm64", "macos-x64", "windows-x64"];
const REQUIRED_ASSETS = [
  "keiko-windows-x64-setup.exe",
  ...TARGETS.flatMap((target) => [
    `keiko-${target}.zip`,
    `keiko-${target}.standalone.zip`,
    `${target}-portable-manifest.json`,
    `${target}-SHA256SUMS.txt`,
  ]),
];
const VERIFY_ATTEMPTS = 30;
const VERIFY_DELAY_MS = 10_000;

async function request(context, url, init = {}) {
  const response = await context.fetch(url, {
    ...init,
    signal: globalThis.AbortSignal.timeout(30_000),
  });
  if (!response.ok)
    throw new Error(`${init.method ?? "GET"} ${new URL(url).pathname}: ${response.status}`);
  return response;
}

async function read(context, url, headers = {}) {
  return (await request(context, url, { headers })).json();
}

function githubHeaders(context) {
  return {
    accept: "application/vnd.github+json",
    authorization: `Bearer ${context.env.GITHUB_TOKEN}`,
  };
}

function api(context, path) {
  return read(context, `${GITHUB}/repos/${context.repository}${path}`, githubHeaders(context));
}

function distTags(context) {
  return read(context, `${REGISTRY}/-/package/${ESCAPED}/dist-tags`, {
    "cache-control": "no-cache",
  });
}

function order(left, right) {
  const [a, b] = [parseStableVersion(left), parseStableVersion(right)];
  if (a === undefined || b === undefined) throw new Error(`not a stable version: ${left} ${right}`);
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

async function assertPointers(context) {
  const { version } = context;
  const tags = await distTags(context);
  const latestTag = (await api(context, "/releases/latest")).tag_name;
  if (tags.next !== version) throw new Error(`npm next is ${tags.next}, not ${version}`);
  for (const current of [tags.latest, latestTag.replace(/^v/u, "")])
    if (order(version, current) < 0)
      throw new Error(`${version} would move Latest backwards from ${current}`);
  return { npmLatest: tags.latest, latestTag };
}

async function completeRelease(context) {
  const release = await api(context, `/releases/tags/v${context.version}`);
  if (release.draft !== false || release.prerelease !== false)
    throw new Error(`v${context.version} is not a public release`);
  const uploaded = new Set(
    release.assets.filter((asset) => asset.state === "uploaded").map((asset) => asset.name),
  );
  const missing = REQUIRED_ASSETS.filter((name) => !uploaded.has(name));
  if (missing.length > 0) throw new Error(`v${context.version} is missing ${missing.join(", ")}`);
  return release;
}

async function provenanceStatement(context) {
  const { attestations } = await read(
    context,
    `${REGISTRY}/-/npm/v1/attestations/${ESCAPED}@${context.version}`,
  );
  const found = attestations.find((entry) => entry.predicateType === PROVENANCE);
  if (found === undefined) throw new Error("the package has no provenance");
  return JSON.parse(Buffer.from(found.bundle.dsseEnvelope.payload, "base64").toString("utf8"));
}

// The registry verifies the signature when it accepts a publication. This binds what it serves: the
// package bytes, this repository's release workflow, the tag and the tagged commit.
async function assertProvenance(context) {
  const { version, repository } = context;
  const { dist } = await read(context, `${REGISTRY}/${ESCAPED}/${version}`);
  const bytes = Buffer.from(String(dist.integrity).replace(/^sha512-/u, ""), "base64");
  const tag = (await api(context, `/git/ref/tags/v${version}`)).object;
  const { subject, predicate } = await provenanceStatement(context);
  const build = predicate.buildDefinition;
  const { workflow } = build.externalParameters;
  const facts = [
    [subject[0].name, `pkg:npm/%40oscharko-dev/keiko@${version}`],
    [subject[0].digest.sha512, bytes.toString("hex")],
    [workflow.repository, `https://github.com/${repository}`],
    [workflow.path, ".github/workflows/release.yml"],
    [workflow.ref, `refs/tags/v${version}`],
    [build.resolvedDependencies[0].digest.gitCommit, tag.type === "commit" ? tag.sha : ""],
  ];
  if (facts.some(([actual, expected]) => actual !== expected))
    throw new Error(`the provenance of ${PACKAGE}@${version} does not match v${version}`);
}

async function registryToken(context) {
  const url = new URL(context.env.ACTIONS_ID_TOKEN_REQUEST_URL);
  url.searchParams.set("audience", `npm:${new URL(REGISTRY).hostname}`);
  const identity = await read(context, url.href, {
    authorization: `Bearer ${context.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN}`,
  });
  const exchange = await request(
    context,
    `${REGISTRY}/-/npm/v1/oidc/token/exchange/package/${ESCAPED}`,
    { method: "POST", headers: { authorization: `Bearer ${identity.value}` } },
  );
  return (await exchange.json()).token;
}

async function moveNpmLatest(context) {
  const token = await registryToken(context);
  await request(context, `${REGISTRY}/-/package/${ESCAPED}/dist-tags/latest`, {
    method: "PUT",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(context.version),
  });
  await awaitNpmLatest(context, VERIFY_ATTEMPTS);
}

async function awaitNpmLatest(context, attempts) {
  if ((await distTags(context)).latest === context.version) return;
  if (attempts <= 1)
    throw new Error(`npm latest does not show ${context.version} yet; run the workflow again`);
  await context.wait(VERIFY_DELAY_MS);
  await awaitNpmLatest(context, attempts - 1);
}

async function moveGithubLatest(context, release, latestTag) {
  const name = release.name.replace(/ \(Next\)$/u, "");
  if (latestTag !== release.tag_name || name !== release.name)
    await request(context, `${GITHUB}/repos/${context.repository}/releases/${release.id}`, {
      method: "PATCH",
      headers: githubHeaders(context),
      body: JSON.stringify({ make_latest: "true", name }),
    });
  const shown = (await api(context, "/releases/latest")).tag_name;
  if (shown !== release.tag_name) throw new Error(`GitHub Latest is still ${shown}`);
}

export async function promoteLatest(context) {
  const { version, log } = context;
  if (parseStableVersion(version) === undefined)
    throw new Error(`not a stable version: ${version}`);
  const { npmLatest, latestTag } = await assertPointers(context);
  const release = await completeRelease(context);
  await assertProvenance(context);
  log(`PASS checks: ${version} is next, complete and built by release.yml; latest is ${npmLatest}`);
  if (npmLatest !== version) await moveNpmLatest(context);
  log(`PASS npm latest is ${version}`);
  await moveGithubLatest(context, release, latestTag);
  log(`PASS promote-latest: npm latest and GitHub Latest are ${version}`);
}

if (isMainModule(import.meta.url)) {
  try {
    await promoteLatest({
      version: process.env.PROMOTE_VERSION ?? "",
      repository: process.env.GITHUB_REPOSITORY ?? "",
      env: process.env,
      fetch: globalThis.fetch,
      wait: (ms) => delay(ms),
      log: (line) => console.log(line),
    });
  } catch (error) {
    console.error(`FAIL promote-latest: ${error.message}`);
    process.exitCode = 1;
  }
}
