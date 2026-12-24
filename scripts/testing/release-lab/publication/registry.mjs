import { Buffer } from "node:buffer";
import { fork } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { URL } from "node:url";
import { withCaseCleanup } from "../desktop/proof.mjs";
import { requireProof, single } from "../workbench/evidence.mjs";
import { workflow } from "./capture.mjs";

export function requireObservation(counts, attempts) {
  requireProof(counts.writes === 1, "registry write count");
  requireProof(counts.tags === attempts && counts.versions === attempts, "registry poll count");
}

function policyFromWorkflow() {
  const step = single(
    workflow("release.yml").jobs.publish.steps.filter((step) =>
      step.run?.startsWith("npm run release:publish "),
    ),
    "npm publish step",
  );
  const attempts = Number(step.env.KEIKO_RELEASE_VERIFY_ATTEMPTS);
  const delay = Number(step.env.KEIKO_RELEASE_VERIFY_DELAY_MS);
  requireProof(attempts === 80 && delay === 60000, "release verification policy");
  return { attempts, delay };
}

async function accepted(request, pkg) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    requireProof(size <= 1024 * 1024, "fixture size");
    chunks.push(chunk);
  }
  const doc = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  const file = single(Object.values(doc._attachments), "npm attachment");
  const bytes = Buffer.from(file.data, "base64");
  const integrity = "sha512-" + createHash("sha512").update(bytes).digest("base64");
  const version = doc.versions[pkg.version];
  requireProof(
    doc.name === pkg.name && doc["dist-tags"].latest === pkg.version,
    "npm write metadata",
  );
  requireProof(
    version.dist.integrity === integrity && bytes.length === file.length,
    "npm upload bytes",
  );
  return { name: pkg.name, "dist-tags": doc["dist-tags"], versions: doc.versions };
}

function reply(response, code, body) {
  response.writeHead(code, { "content-type": "application/json", "cache-control": "no-store" });
  response.end(JSON.stringify(body));
}

export function reportRegistryProbe(response, { versions, tags }, attempts, onProbe) {
  if (versions >= 1 && versions === tags && versions <= attempts)
    response.once("finish", () => onProbe(versions));
}

function service(pkg, counts, visible, attempts, onProbe) {
  const path = "/" + pkg.name;
  let stored;
  const missing = (response) => reply(response, 404, { error: "Not found" });
  return async (request, response) => {
    if (request.method === "PUT" && request.url === path) {
      counts.writes += 1;
      requireProof(counts.writes === 1, "duplicate publish");
      stored = await accepted(request, pkg);
      return reply(response, 201, { ok: true });
    }
    if (request.method !== "GET" || stored === undefined) return missing(response);
    if (request.url === path) {
      counts.tags += 1;
      return counts.tags < visible.tag ? missing(response) : reply(response, 200, stored);
    }
    if (request.url === path + "/" + pkg.version) {
      counts.versions += 1;
      if (onProbe) reportRegistryProbe(response, counts, attempts, onProbe);
      return counts.versions < visible.version
        ? missing(response)
        : reply(response, 200, stored.versions[pkg.version]);
    }
    return missing(response);
  };
}

export async function publisherResult(cwd, input) {
  const worker = fork(new URL("publisher.mjs", import.meta.url), [], {
    cwd,
    execArgv: [],
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
    stdio: ["ignore", "ignore", "ignore", "ipc"],
  });
  const messages = [];
  worker.on("message", (value) => messages.push(value));
  const finished = once(worker, "exit");
  worker.send(input);
  const [code] = await finished;
  requireProof(code === 0, "npm process: " + (messages[0]?.failure ?? "no diagnostic"));
  return single(messages, "publisher response");
}

async function campaign(policy, visible, missing, onProbe) {
  const name = "keiko-lab-" + randomBytes(12).toString("hex");
  const pkg = { name, version: "1.0.0", spec: name + "@1.0.0" };
  const counts = { writes: 0, tags: 0, versions: 0 };
  const handle = service(pkg, counts, visible, policy.attempts, onProbe);
  let failed = false;
  const server = createServer((request, response) => {
    void handle(request, response).catch(() => {
      failed = true;
      reply(response, 500, { error: "local fixture failed" });
    });
  });
  const scratch = mkdtempSync(join(tmpdir(), "keiko-local-registry-"));
  const qualify = async () => {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const registry = "http://127.0.0.1:" + String(server.address().port) + "/";
    const input = { registry, pkg, policy, commit: randomBytes(20).toString("hex") };
    const observed = await publisherResult(scratch, input);
    requireProof(observed.verified === (missing === undefined), "visibility verdict");
    if (missing !== undefined) {
      requireProof(observed[missing] === "missing", "delayed endpoint");
      const peer = missing === "tag" ? "version" : "tag";
      requireProof(observed[peer] === "available", "independent visibility");
      requireProof(
        (await publisherResult(scratch, { ...input, retry: true })).blocked === true,
        "restart",
      );
    }
    requireProof(!failed, "loopback service");
    requireObservation(counts, policy.attempts);
    return counts;
  };
  return withCaseCleanup(qualify(), () =>
    withCaseCleanup(closeRegistry(server), () => rmSync(scratch, { recursive: true, force: true })),
  );
}

async function closeRegistry(server) {
  if (!server.listening) return;
  const closed = once(server, "close");
  server.close();
  server.closeAllConnections();
  await closed;
}

export async function registry(root) {
  requireProof(readdirSync(root).length === 0, "fresh registry input");
  const policy = policyFromWorkflow();
  const last = policy.attempts;
  const scenarios = [
    { label: "Version appears on the final poll", visible: { tag: 1, version: last } },
    { label: "Tag appears on the final poll", visible: { tag: last, version: 1 } },
    {
      label: "Version stays missing",
      visible: { tag: last, version: last + 1 },
      missing: "version",
    },
    { label: "Tag stays missing", visible: { tag: last + 1, version: last }, missing: "tag" },
  ];
  const completed = await Promise.allSettled(
    scenarios.map(({ visible, missing }, index) =>
      campaign(policy, visible, missing, (round) => {
        process.stdout.write(
          `LAB-0130 lane ${index + 1} observed registry probe ${round}/${last}\n`,
        );
      }),
    ),
  );
  const failures = completed.flatMap((result, index) =>
    result.status === "rejected"
      ? [new Error(scenarios[index].label, { cause: result.reason })]
      : [],
  );
  if (failures.length > 0)
    throw new AggregateError(failures, "Registry visibility campaigns failed");
  return {
    registryReplay: {
      attempts: policy.attempts,
      delayMs: policy.delay,
      campaigns: completed.length,
    },
  };
}

// Local plumbing exercise only. The case dispatcher has no route to this short run.
export async function plumbing() {
  const quick = { attempts: 3, delay: 0 };
  await campaign(quick, { tag: 1, version: 3 });
  await campaign(quick, { tag: 3, version: 1 });
  await campaign(quick, { tag: 3, version: 4 }, "version");
  await campaign(quick, { tag: 4, version: 3 }, "tag");
}
