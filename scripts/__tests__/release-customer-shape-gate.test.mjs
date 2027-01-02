import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { parse, stringify } from "yaml";
import {
  fixtureLine,
  fixtureProcess,
  segmentIdentity,
  writeFixtureSegment,
} from "../../tests/support/activity-log-segments.ts";
import { admitNpmRuntime } from "../testing/qualify-coding-workbench-customer-shape.mjs";
import { CUSTOMER_SHAPE_MODEL } from "../lib/customer-shape-litellm-twin.mjs";
import { EXPECTED_NODE_BASELINE } from "../check-runtime-toolchain.mjs";
import {
  assertNpmQualificationRun,
  assertNpmReleaseRun,
  activityLogLines,
  assertCustomerShapeModelActivation,
  assertNpmReleaseReceipts,
  assertNpmRuntimeAdmission,
  assertNpmRuntimeReadiness,
  assertNpmRuntimeRunStart,
  npmRuntimeCandidateIdentity,
  npmRuntimeInstalledPath,
  npmWorkspaceSelectionPost,
  NPM_WORKSPACE_SELECTION_ERROR_CODES,
  qualifiedNpmArtifactSet,
  stagedNpmRootArtifact,
  closedNpmStartFailure,
  withNpmRuntimeFailureEvidence,
} from "../lib/customer-shape-evidence.mjs";
import { CODING_RUNTIME_RELEASES_FILE, reviewedRelease } from "../lib/coding-runtime-releases.mjs";
import {
  platformRuntimePackageName,
  platformRuntimePackages,
  requiredPlatformRuntimePackageNames,
} from "../release-workspace-policy.mjs";

const workflowPath = resolve(
  import.meta.dirname,
  "..",
  "..",
  ".github",
  "workflows",
  "release.yml",
);
const workflow = readFileSync(workflowPath, "utf8");
const pullRequestWorkflow = readFileSync(
  resolve(
    import.meta.dirname,
    "..",
    "..",
    ".github",
    "workflows",
    "coding-workbench-customer-shape.yml",
  ),
  "utf8",
);
const portableWorkflow = readFileSync(
  resolve(import.meta.dirname, "..", "..", ".github", "workflows", "portable-assets.yml"),
  "utf8",
);
const qualifierPath = resolve(
  import.meta.dirname,
  "..",
  "testing",
  "qualify-coding-workbench-customer-shape.mjs",
);
const qualifier = readFileSync(qualifierPath, "utf8");

const register = JSON.parse(readFileSync(CODING_RUNTIME_RELEASES_FILE, "utf8"));
const product = { name: "@oscharko-dev/keiko", version: "1.5.15" };
const productIntegrity = "sha512-test-package";

function npmRuntimeFixture(entry) {
  const { name, target, integrity, opencodeVersion } = entry;
  const version = "1.1.11";
  const pin = { [name]: version };
  const runtimePath = `node_modules/${name}`;
  const productPath = `node_modules/${product.name}`;
  const packageName = name.split("/").at(-1);
  const record = {
    version,
    integrity,
    resolved: `https://registry.npmjs.org/${name}/-/${packageName}-${version}.tgz`,
  };
  return {
    target,
    manifest: { optionalDependencies: pin },
    lockfile: {
      packages: {
        "": { optionalDependencies: pin },
        [runtimePath]: record,
      },
    },
    installed: {
      packages: {
        [productPath]: { ...product, integrity: productIntegrity, optionalDependencies: pin },
        [runtimePath]: { ...record },
      },
    },
    runtimePath,
    productPath,
    runtime: { name, version, integrity, opencodeVersion },
    register,
  };
}

function artifactForRun(run, id, name) {
  return {
    id,
    name,
    size_in_bytes: 100,
    expired: false,
    digest: `sha256:${"f".repeat(64)}`,
    workflow_run: {
      id: run.id,
      head_sha: run.head_sha,
      head_branch: run.head_branch,
      repository_id: run.repository.id,
      head_repository_id: run.repository.id,
    },
  };
}

function nativeArtifactFixture() {
  const run = {
    event: "push",
    id: 101,
    run_attempt: 1,
    head_sha: "a".repeat(40),
    head_branch: "v1.5.15",
    repository: { id: 7 },
  };
  const names = ["macos-arm64", "macos-x64", "windows-x64"];
  // #4931: the stable tag build validates, stages and natively qualifies the npm root; the release
  // dispatch authorizes the tag and runs the customer-shape and native-boundary qualifications.
  const jobs = [
    "Validate the release inputs once",
    "Stage the single root npm tarball",
    ...names.map(
      (name) =>
        `Qualify the selected npm runtimes on their native targets / Qualify fresh npm runtime admission on ${name}`,
    ),
  ].map((name) => ({
    name,
    run_id: run.id,
    run_attempt: 1,
    head_sha: run.head_sha,
    status: "completed",
    conclusion: "success",
  }));
  const stage = artifactForRun(run, 60, "npm-root-release-1");
  const receipts = names.map((name, index) =>
    artifactForRun(run, 61 + index, `npm-runtime-release-60-1-${name}`),
  );
  const releaseRun = { ...run, id: 202, event: "workflow_dispatch" };
  const releaseJobs = [
    "Authorize the publish of this tag",
    "Qualify staged Coding Workbench on customer shape",
    "Prove the macOS native boundary / macOS native boundary from the model's shell",
  ].map((name) => ({
    name,
    run_id: releaseRun.id,
    run_attempt: 1,
    head_sha: run.head_sha,
    status: "completed",
    conclusion: "success",
  }));
  return { run, jobs, stage, receipts, release: { releaseRun, releaseJobs } };
}

const ADMISSION_TIMESTAMP = Date.parse("2026-12-16T03:05:31Z");
const ADMISSION_RUN_ID = "run-qualification-fixture";
const ADMISSION_TARGET = "macos-arm64";

function writeNativeAdmissionLog(stateDir, target = ADMISSION_TARGET) {
  const process = fixtureProcess(4242, "aabbccdd");
  const activation = fixtureLine(process, ADMISSION_TIMESTAMP, {
    op: "coding-runtime.dev-lane.activated",
    correlationId: "discovery-qualification-fixture",
    fields: {
      lane: "npm-runtime-package",
      target,
      evidenceClass: "functional-not-platform-qualified",
    },
  });
  const settlement = fixtureLine(process, ADMISSION_TIMESTAMP + 1, {
    op: "coding-runtime.run.settled",
    correlationId: ADMISSION_RUN_ID,
    fields: {
      runId: ADMISSION_RUN_ID,
      state: "succeeded",
      revision: 5,
      requestedMode: "supervised-coding",
      terminal: true,
      runtimeSource: "keiko-sidecar",
      modelSource: "keiko-model-gateway",
    },
  });
  writeFixtureSegment(stateDir, segmentIdentity(process, ADMISSION_TIMESTAMP, 1), [
    activation,
    settlement,
  ]);
}

function failureOutputFixture() {
  const root = mkdtempSync(join(tmpdir(), "keiko-npm-runtime-failure-test-"));
  const stateDir = join(root, "transient-state");
  const logs = join(stateDir, "logs");
  mkdirSync(logs, { recursive: true });
  return {
    root,
    stateDir,
    log: join(logs, "activity-20261212T194412527Z-8259-1ecb712c-000001.active.jsonl"),
    receiptPath: join(root, "npm-runtime-receipt.json"),
    diagnosticPath: join(root, "npm-runtime-failure.json"),
    target: "windows-x64",
    report: vi.fn(),
  };
}

describe("customer-shaped live model activation", () => {
  const modelId = "fixture-model";
  const chat = { name: "chat", status: "passed" };

  it.each([
    ["ready", [chat]],
    ["partial", [chat, { name: "streaming", status: "failed" }]],
  ])("accepts a matching %s report with its passed chat probe", async (overallStatus, probes) => {
    await expect(
      assertCustomerShapeModelActivation(200, modelId, () => ({ modelId, overallStatus, probes })),
    ).resolves.toBeUndefined();
  });

  it.each([
    { modelId, overallStatus: "failed", probes: [{ name: "chat", status: "failed" }] },
    { modelId, overallStatus: "partial", probes: [{ name: "chat", status: "skipped" }] },
    { modelId, overallStatus: "ready", probes: [] },
    { modelId, overallStatus: "ready", probes: [chat, chat] },
    { modelId: "other-model", overallStatus: "ready", probes: [chat] },
    undefined,
  ])("refuses a success-status response without the exact live chat proof", async (report) => {
    await expect(assertCustomerShapeModelActivation(200, modelId, () => report)).rejects.toThrow(
      /^the synthetic model did not activate$/u,
    );
  });

  it("says why the installed server did not start, without paths or credentials", async () => {
    const f = failureOutputFixture();
    const secret = "a1".repeat(32);
    writeFileSync(f.log, `${JSON.stringify({ op: "synthetic.unregistered", note: secret })}\n`);
    const spawnFailure = Object.assign(new Error("spawnSync node ETIMEDOUT"), {
      code: "ETIMEDOUT",
      signal: "SIGTERM",
      status: null,
      stdout: `Keiko is still starting.\nkey ${secret} at /Users/runner/work/state\n`,
      stderr: "see http://127.0.0.1:1983/?pairing=x\n",
    });
    try {
      await expect(
        withNpmRuntimeFailureEvidence(f, async (progress) => {
          progress.startFailure = closedNpmStartFailure(spawnFailure, 120_004.4, [secret]);
          throw spawnFailure;
        }),
      ).rejects.toThrow(/^the installed npm runtime did not qualify$/u);
      const evidence = readFileSync(f.diagnosticPath, "utf8");
      expect(JSON.parse(evidence)).toMatchObject({
        stage: "server-start",
        start: {
          timedOut: true,
          signal: "SIGTERM",
          durationMs: 120_004,
          stdoutTail: ["Keiko is still starting.", "key <secret> at <path>"],
          stderrTail: ["see <url>"],
        },
        logTail: [{ op: "[redacted]" }],
      });
      expect(evidence).not.toContain(secret);
      expect(evidence).not.toContain("runner");
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  });

  it.each([
    ["state C:\\Users\\Jane Doe\\AppData\\Local\\keiko", "state <path>"],
    ["open '/Users/Jane Doe/keiko/state' failed", "open '<path>"],
    ["listen 10.1.2.3:8080 refused", "listen <host> refused"],
    ["getaddrinfo ENOTFOUND proxy.corp.example", "getaddrinfo ENOTFOUND <host>"],
    ["connect [fe80::1ff:fe23:4567:890a]:443", "connect <host>"],
    ["connect localhost:1983", "connect <host>"],
    ["Authorization: Bearer abc.def", "<credential>"],
    ["sent Bearer abc.def", "sent <credential>"],
    ["proxy password=hunter2 rejected", "proxy <credential>"],
    ["KEIKO_API_KEY: short", "<credential>"],
    ["user jane@corp.example", "user <address>"],
    ["user jane@corp@other denied", "user <address> denied"],
  ])("keeps nothing private of the start output line %j", (line, expected) => {
    const error = Object.assign(new Error("failed"), { status: 1, stdout: line });

    expect(closedNpmStartFailure(error, 1, []).stdoutTail).toEqual([expected]);
  });

  it("keeps a failed fresh npm activation in its original phase and withholds report content", async () => {
    const f = failureOutputFixture();
    const privateText = "synthetic-private-model-activation";
    const proceed = vi.fn();
    try {
      await expect(
        withNpmRuntimeFailureEvidence(f, async (progress) => {
          progress.stage = "model-activation";
          await assertCustomerShapeModelActivation(200, modelId, () => {
            throw new Error(privateText);
          });
          progress.stage = "run-start";
          proceed();
        }),
      ).rejects.toThrow(/^the installed npm runtime did not qualify$/u);
      expect(proceed).not.toHaveBeenCalled();
      const evidence = readFileSync(f.diagnosticPath, "utf8");
      expect(JSON.parse(evidence)).toMatchObject({
        stage: "model-activation",
        runState: "unobserved",
      });
      expect(evidence).not.toContain(privateText);
      expect(JSON.stringify(f.report.mock.calls)).not.toContain(privateText);
      expect(existsSync(f.receiptPath)).toBe(false);
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  });
});

const REGISTRY_TEST_CORRELATION = "synthetic-registry-start-request";
const REGISTRY_TEST_VERSION = "2.5.1";
const REGISTRY_TEST_RUN = "synthetic-registry-run";

function registrySnapshot(state, extra = {}) {
  return {
    schemaVersion: "1",
    state,
    revision: 1,
    updatedAt: "2026-12-16T15:00:00.000Z",
    ...extra,
  };
}

function writeRegistryFailureActivity(f) {
  const process = fixtureProcess(4242, "aabbccdd");
  const log = (correlationId, reason) =>
    fixtureLine(process, ADMISSION_TIMESTAMP, {
      op: "coding-runtime.workbench-slot.refused",
      level: "warn",
      correlationId,
      fields: { reason },
    });
  writeFixtureSegment(f.stateDir, segmentIdentity(process, ADMISSION_TIMESTAMP, 1), [
    log(REGISTRY_TEST_CORRELATION, "not-open"),
    log("synthetic-unrelated-start-request", "run-owner-closed"),
  ]);
}

function replyRegistryStart(response, start) {
  if (start === undefined) {
    response.destroy();
    return;
  }
  response.writeHead(start.status, {
    "Content-Type": "application/json",
    "X-Keiko-Correlation-Id": REGISTRY_TEST_CORRELATION,
    ...(start.interrupt ? { "Content-Length": "1024", Connection: "close" } : {}),
  });
  if (start.interrupt) {
    response.flushHeaders();
    response.end('{"message":"synthetic-private-partial');
  } else {
    response.end(JSON.stringify(start.body));
  }
}

async function startRegistryFixture(start, selection = {}) {
  const requests = [];
  const server = createServer((request, response) => {
    requests.push(request.url);
    request.resume();
    if (Object.hasOwn(selection, request.url)) {
      replyRegistryStart(response, selection[request.url]);
      return;
    }
    switch (request.url) {
      case "/api/coding-workbench/app-session/pair":
        response.setHeader("Set-Cookie", "keiko_coding_app_session=synthetic-test");
        response.end("{}");
        return;
      case "/api/coding-workbench/runtime/readiness?requestedMode=supervised-coding":
        response.end(
          JSON.stringify({
            runtimeAvailable: true,
            runtimeEvidenceClass: "functional-not-platform-qualified",
            runtimeVersion: {
              origin: "npm-runtime-package",
              opencode: REGISTRY_TEST_VERSION,
              pinned: REGISTRY_TEST_VERSION,
            },
          }),
        );
        return;
      case "/api/gateway/readiness":
        response.end(
          JSON.stringify({
            modelId: CUSTOMER_SHAPE_MODEL,
            overallStatus: "ready",
            probes: [{ name: "chat", status: "passed" }],
          }),
        );
        return;
      case "/api/projects":
      case "/api/task-workspaces/local":
        response.end("{}");
        return;
      case "/api/coding-workbench/runtime/runs":
        replyRegistryStart(response, start);
        return;
      case `/api/coding-workbench/runtime/runs/${REGISTRY_TEST_RUN}`:
        response.end(JSON.stringify(start.body));
        return;
      default:
        response.writeHead(404);
        response.end(JSON.stringify({ state: "failed" }));
    }
  });
  await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  return {
    port: server.address().port,
    requests,
    close: () => new Promise((resolveClose) => server.close(resolveClose)),
  };
}

describe("fresh npm runtime Start evidence", () => {
  it.each([
    ["no response", undefined, { kind: "no-response" }],
    [
      "interrupted success body",
      { status: 200, interrupt: true },
      { kind: "invalid-snapshot", status: 200 },
    ],
    [
      "interrupted refusal body",
      { status: 409, interrupt: true },
      { kind: "http-rejection", status: 409 },
    ],
    [
      "missing run identity",
      { status: 200, body: registrySnapshot("running") },
      { kind: "invalid-snapshot", status: 200 },
    ],
    [
      "unsafe run identity",
      { status: 200, body: registrySnapshot("running", { runId: "../private" }) },
      { kind: "invalid-snapshot", status: 200 },
    ],
    [
      "expired session",
      { status: 401, body: { error: { code: "BROWSER_SESSION_REQUIRED" } } },
      { kind: "http-rejection", status: 401, code: "BROWSER_SESSION_REQUIRED" },
    ],
    [
      "unavailable slot",
      { status: 409, body: { error: { code: "WORKBENCH_SLOT_UNAVAILABLE" } } },
      { kind: "http-rejection", status: 409, code: "WORKBENCH_SLOT_UNAVAILABLE" },
    ],
  ])("retains exactly the closed outcome for %s", async (_label, start, runStartFailure) => {
    const f = failureOutputFixture();
    const fixture = await startRegistryFixture(start);
    try {
      mkdirSync(join(f.root, ".git"));
      writeRegistryFailureActivity(f);
      await expect(
        withNpmRuntimeFailureEvidence(f, (progress) =>
          admitNpmRuntime(
            fixture.port,
            "a".repeat(32),
            f.root,
            { opencodeVersion: REGISTRY_TEST_VERSION },
            progress,
          ),
        ),
      ).rejects.toThrow(/^the installed npm runtime did not qualify$/u);
      expect(fixture.requests.at(-1)).toBe("/api/coding-workbench/runtime/runs");
      const output = readFileSync(f.diagnosticPath, "utf8");
      expect(output).not.toContain(REGISTRY_TEST_CORRELATION);
      expect(output).not.toContain("../private");
      expect(output).not.toContain("synthetic-private-partial");
      expect(JSON.parse(output)).toMatchObject({
        stage: "run-start",
        runStartFailure,
        timeline:
          start === undefined
            ? []
            : [{ op: "coding-runtime.workbench-slot.refused", reason: "not-open" }],
      });
      expect(output).not.toContain("run-owner-closed");
    } finally {
      await fixture.close();
      rmSync(f.root, { recursive: true, force: true });
    }
  });

  it.each(["succeeded", "failed"])(
    "keeps a valid %s snapshot in admitted run observation",
    async (state) => {
      const f = failureOutputFixture();
      const snapshot = registrySnapshot(state, { runId: REGISTRY_TEST_RUN });
      const fixture = await startRegistryFixture({ status: 200, body: snapshot });
      const progress = {};
      try {
        mkdirSync(join(f.root, ".git"));
        const admission = admitNpmRuntime(
          fixture.port,
          "a".repeat(32),
          f.root,
          { opencodeVersion: REGISTRY_TEST_VERSION },
          progress,
        );
        if (state === "succeeded") await expect(admission).resolves.toBe(REGISTRY_TEST_RUN);
        else await expect(admission).rejects.toThrow(/^the installed runtime did not succeed$/u);
        expect(progress).toEqual({ stage: "run-observation", runId: REGISTRY_TEST_RUN, snapshot });
        expect(fixture.requests.at(-1)).toBe(
          `/api/coding-workbench/runtime/runs/${REGISTRY_TEST_RUN}`,
        );
      } finally {
        await fixture.close();
        rmSync(f.root, { recursive: true, force: true });
      }
    },
  );
});

describe("fresh npm workspace selection evidence", () => {
  const refusal = (status, code) => ({
    status,
    body: { error: { code, message: "synthetic-private-partial" } },
  });

  function writeSelectionActivity(f) {
    const process = fixtureProcess(4243, "aabbccde");
    const log = (correlationId, failureKind) =>
      fixtureLine(process, ADMISSION_TIMESTAMP, {
        op: "task-workspace.lifecycle",
        level: "warn",
        correlationId,
        fields: { operation: "activate", outcome: "retry-required", failureKind },
      });
    writeFixtureSegment(f.stateDir, segmentIdentity(process, ADMISSION_TIMESTAMP, 1), [
      log(REGISTRY_TEST_CORRELATION, "IDENTITY_PROOF_FAILED"),
      log("synthetic-unrelated-selection", "LOCK_CONTENTION"),
    ]);
  }

  it.each([
    [
      "registration",
      true,
      { "/api/projects": refusal(403, "FORBIDDEN_CSRF") },
      {
        operation: "project-registration",
        kind: "http-rejection",
        status: 403,
        code: "FORBIDDEN_CSRF",
      },
    ],
    [
      "Local selection",
      true,
      { "/api/task-workspaces/local": refusal(503, "IDENTITY_PROOF_FAILED") },
      {
        operation: "local-selection",
        kind: "http-rejection",
        status: 503,
        code: "IDENTITY_PROOF_FAILED",
      },
    ],
    [
      "Local selection with an unknown code",
      true,
      { "/api/task-workspaces/local": refusal(503, "synthetic-private-code") },
      { operation: "local-selection", kind: "http-rejection", status: 503, code: "[redacted]" },
    ],
    [
      "Local selection without an answer",
      true,
      { "/api/task-workspaces/local": undefined },
      { operation: "local-selection", kind: "no-response" },
    ],
    [
      "Folder reservation without a token",
      false,
      { "/api/task-workspaces/folder/attempt": { status: 201, body: {} } },
      { operation: "folder-reservation", kind: "unexpected-answer", status: 201 },
    ],
    [
      "Folder selection",
      false,
      {
        "/api/task-workspaces/folder/attempt": {
          status: 201,
          body: { attemptToken: "t".repeat(43) },
        },
        "/api/task-workspaces/folder": refusal(503, "REPOSITORY_UNREACHABLE"),
      },
      {
        operation: "folder-selection",
        kind: "http-rejection",
        status: 503,
        code: "REPOSITORY_UNREACHABLE",
      },
    ],
  ])("names the closed refusal of %s", async (_label, checkout, selection, failure) => {
    const f = failureOutputFixture();
    const fixture = await startRegistryFixture(undefined, selection);
    try {
      if (checkout) mkdirSync(join(f.root, ".git"));
      writeSelectionActivity(f);
      await expect(
        withNpmRuntimeFailureEvidence(f, (progress) =>
          admitNpmRuntime(
            fixture.port,
            "a".repeat(32),
            f.root,
            { opencodeVersion: REGISTRY_TEST_VERSION },
            progress,
          ),
        ),
      ).rejects.toThrow(/^the installed npm runtime did not qualify$/u);
      const output = readFileSync(f.diagnosticPath, "utf8");
      expect(JSON.parse(output)).toMatchObject({
        stage: "workspace-selection",
        workspaceSelectionFailure: failure,
        timeline:
          failure.kind === "no-response"
            ? []
            : [
                {
                  op: "task-workspace.lifecycle",
                  operation: "activate",
                  outcome: "retry-required",
                  failureKind: "IDENTITY_PROOF_FAILED",
                },
              ],
      });
      expect(JSON.parse(output).workspaceSelectionFailure).toEqual(failure);
      for (const privateText of [
        REGISTRY_TEST_CORRELATION,
        "synthetic-private",
        "LOCK_CONTENTION",
        f.root,
      ])
        expect(output).not.toContain(privateText);
    } finally {
      await fixture.close();
      rmSync(f.root, { recursive: true, force: true });
    }
  });

  it("keeps an unknown selection path out of the receipt", async () => {
    const f = failureOutputFixture();
    try {
      writeSelectionActivity(f);
      await expect(
        withNpmRuntimeFailureEvidence(f, async (progress) => {
          progress.stage = "workspace-selection";
          const post = npmWorkspaceSelectionPost(progress, async () => ({
            status: 503,
            requestId: null,
            readBody: () => refusal(503, "LOCK_CONTENTION").body,
          }));
          await post("/api/synthetic-private-path", {});
          throw new Error("refused");
        }),
      ).rejects.toThrow(/^the installed npm runtime did not qualify$/u);
      const output = readFileSync(f.diagnosticPath, "utf8");
      expect(output).not.toContain("synthetic-private");
      expect(JSON.parse(output)).toMatchObject({
        workspaceSelectionFailure: { operation: "[redacted]", status: 503 },
        timeline: [],
      });
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  });

  it("knows every refusal code of the task-workspace routes", () => {
    const source = readFileSync(
      resolve(import.meta.dirname, "../../packages/keiko-server/src/task-workspace/errors.ts"),
      "utf8",
    );
    const codes = [...source.matchAll(/^ {2}([A-Z_]+): \{ status: \d+/gmu)].map(([, code]) => code);
    expect(codes.length).toBeGreaterThan(15);
    expect(codes.filter((code) => !NPM_WORKSPACE_SELECTION_ERROR_CODES.has(code))).toEqual([]);
  });
});

describe("npm runtime admission failure evidence", () => {
  it.each([
    ["CODING_RUNTIME_MODEL_UNAVAILABLE", "CODING_RUNTIME_MODEL_UNAVAILABLE"],
    ["synthetic-private-refusal-code", "[redacted]"],
  ])("keeps only closed pre-run npm rejection fields", async (received, projected) => {
    const f = failureOutputFixture();
    const privateText = "synthetic-private-start-body";
    try {
      await expect(
        withNpmRuntimeFailureEvidence(f, async (progress) => {
          progress.stage = "run-start";
          await assertNpmRuntimeRunStart(
            async () => ({
              status: 409,
              requestId: null,
              readBody: () => ({
                error: { code: received, message: privateText, correlationId: privateText },
              }),
            }),
            (failure) => {
              progress.runStartFailure = failure;
            },
          );
        }),
      ).rejects.toThrow(/^the installed npm runtime did not qualify$/u);
      const evidence = readFileSync(f.diagnosticPath, "utf8");
      expect(JSON.parse(evidence)).toMatchObject({
        stage: "run-start",
        runState: "unobserved",
        runStartFailure: { kind: "http-rejection", status: 409, code: projected },
      });
      expect(evidence).not.toContain(privateText);
      expect(evidence).not.toContain("synthetic-private-refusal-code");
      expect(JSON.stringify(f.report.mock.calls)).not.toContain(privateText);
      expect(existsSync(f.receiptPath)).toBe(false);
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  });

  it("does not record a valid admitted snapshot as a pre-Start failure", async () => {
    const snapshot = registrySnapshot("running", { runId: REGISTRY_TEST_RUN });
    const readBody = vi.fn(() => snapshot);
    const record = vi.fn();

    await expect(
      assertNpmRuntimeRunStart(async () => ({ status: 200, requestId: null, readBody }), record),
    ).resolves.toEqual(snapshot);
    expect(readBody).toHaveBeenCalledOnce();
    expect(record).not.toHaveBeenCalled();
  });

  it("captures already-failed start evidence before scratch cleanup without serializing bodies", async () => {
    const f = failureOutputFixture();
    const privateText = "synthetic-private-log-value";
    const runId = "synthetic-native-run";
    try {
      const expected = [
        {
          op: "coding-runtime.readiness.failed",
          phase: "gateway-challenge",
          transportCode: "ECONNREFUSED",
        },
        {
          op: "coding-runtime.workbench-activation",
          outcome: "refused",
          reason: "gateway-service-unqualified",
        },
        { op: "coding-runtime.run.settled", state: "failed", failureCode: "runtime-failed" },
        { op: "runtime.confinement.failed", launchPhase: "[redacted]" },
      ];
      const process = fixtureProcess(8259, "1ecb712c");
      const [readiness, ...otherEvents] = expected;
      const readinessRecord = JSON.parse(
        fixtureLine(process, ADMISSION_TIMESTAMP, {
          op: readiness.op,
          correlationId: runId,
          fields: { phase: readiness.phase, transportCode: readiness.transportCode },
        }),
      );
      const lines = [
        { ...readinessRecord, extra: { phase: "endpoint", transportCode: privateText } },
        ...otherEvents.map(({ op, ...fields }) => ({
          ...fields,
          op,
          correlationId: runId,
          instanceId: privateText,
          message: privateText,
          launchPhase: fields.launchPhase === undefined ? undefined : privateText,
          path: privateText,
        })),
        { op: privateText, reason: privateText },
      ];
      writeFileSync(f.log, lines.map((line) => JSON.stringify(line)).join("\n"));
      await expect(
        withNpmRuntimeFailureEvidence(f, (progress) => {
          progress.stage = "run-observation";
          progress.runId = runId;
          progress.snapshot = {
            state: "failed",
            failureCode: "runtime-failed",
            message: privateText,
          };
          return Promise.reject(new Error(privateText));
        }),
      ).rejects.toThrow("the installed npm runtime did not qualify");
      rmSync(f.stateDir, { recursive: true, force: true });
      const json = readFileSync(f.diagnosticPath, "utf8");
      expect(JSON.parse(json)).toMatchObject({
        schemaVersion: 1,
        target: "windows-x64",
        status: "failed",
        stage: "run-observation",
        runState: "failed",
        failureCode: "runtime-failed",
        activityLog: "read",
        timeline: expected,
      });
      expect(json).not.toContain(privateText);
      expect(json).not.toContain(runId);
      expect(f.report).toHaveBeenCalledOnce();
      expect(f.report.mock.calls[0][0]).not.toContain(privateText);
      expect(existsSync(f.receiptPath)).toBe(false);
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  });

  it("retains the attested Windows root exit DWORD only for the failed run", async () => {
    const f = failureOutputFixture();
    const runId = "synthetic-failed-windows-run";
    const op = "runtime.confinement.tree-reaped";
    const rootExitCode = 0xe04b0002;
    const privateText = "synthetic-private-exit-detail";
    try {
      const reaped = JSON.parse(
        fixtureLine(fixtureProcess(8259, "1ecb712c"), ADMISSION_TIMESTAMP, {
          op,
          correlationId: runId,
          fields: { backend: "windows-appcontainer", rootExitCode },
        }),
      );
      const lines = [
        { ...reaped, message: privateText, path: privateText },
        { ...reaped, correlationId: "unrelated-runtime", rootExitCode: 0xe04b0001 },
        { ...reaped, rootExitCode: 0x1_0000_0000 },
        { ...reaped, rootExitCode: -1 },
        { ...reaped, rootExitCode: String(rootExitCode) },
        { ...reaped, backend: "unrecognized-runtime" },
        { ...reaped, op: "runtime.confinement.failed", rootExitCode: 0xe04b0001 },
      ];
      writeFileSync(f.log, lines.map((line) => JSON.stringify(line)).join("\n"));

      await expect(
        withNpmRuntimeFailureEvidence(f, (progress) => {
          progress.stage = "run-observation";
          progress.runId = runId;
          progress.snapshot = { state: "failed", failureCode: "runtime-failed" };
          return Promise.reject(new Error(privateText));
        }),
      ).rejects.toThrow("the installed npm runtime did not qualify");

      const json = readFileSync(f.diagnosticPath, "utf8");
      expect(JSON.parse(json).timeline).toEqual([
        { op, runRelated: true, rootExitCode },
        { op, runRelated: false },
        { op, runRelated: true },
        { op, runRelated: true },
        { op, runRelated: true },
        { op, runRelated: true },
        { op: "runtime.confinement.failed", runRelated: true },
      ]);
      expect(json).not.toContain(privateText);
      expect(json).not.toContain(runId);
      expect(existsSync(f.receiptPath)).toBe(false);
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  });

  it("keeps closed startup diagnostics only on the failed runtime's exit record", async () => {
    const f = failureOutputFixture();
    const runId = "synthetic-failed-start";
    const source = "coding-runtime-manager.exit";
    const op = "server.diagnostic.failure";
    const diagnosticOperation = "coding-runtime.exit";
    const runtimeStartupFailure = "filesystem-access-denied";
    const runtimeStartupPhase = "awaiting-sidecar-readiness";
    const runtimeStartupErrno = "EACCES";
    const privateText = "synthetic-unregistered-startup-field";
    const runtimeStartupFsOperation = "mkdir";
    const runtimeStartupPathRole = "run-state";
    const event = {
      op,
      correlationId: runId,
      source,
      diagnosticOperation,
      runtimeStartupFailure,
      runtimeStartupPhase,
      runtimeStartupErrno,
      runtimeStartupFsOperation,
      runtimeStartupPathRole,
    };
    const runtimeStartupPathDisposition = "outside-known-roots";
    const unmatched = {
      ...event,
      runtimeStartupPathRole: undefined,
      runtimeStartupPathDisposition,
    };
    try {
      const lines = [
        { ...event, message: privateText, path: privateText, runtimeStartupPathDisposition },
        unmatched,
        { ...unmatched, runtimeStartupPathDisposition: privateText },
        { ...unmatched, correlationId: "another-start" },
        {
          ...event,
          runtimeStartupPhase: privateText,
          runtimeStartupErrno: privateText,
          runtimeStartupFsOperation: privateText,
          runtimeStartupPathRole: privateText,
        },
        { ...event, runtimeStartupFailure: privateText },
        {
          ...event,
          runtimeStartupFailure: "filesystem-path-missing",
          runtimeStartupErrno: "ENOENT",
        },
        { ...event, runtimeStartupFailure: "module-load-failed", runtimeStartupErrno: "EACCES" },
        { ...event, source: "another-producer" },
        { ...event, diagnosticOperation: "coding-runtime.handshake" },
      ];
      writeFileSync(f.log, lines.map((line) => JSON.stringify(line)).join("\n"));
      await expect(
        withNpmRuntimeFailureEvidence(f, (progress) => {
          progress.stage = "run-observation";
          progress.runId = runId;
          progress.snapshot = { state: "failed", failureCode: "runtime-failed" };
          return Promise.reject(new Error(privateText));
        }),
      ).rejects.toThrow("the installed npm runtime did not qualify");

      const json = readFileSync(f.diagnosticPath, "utf8");
      expect(JSON.parse(json).timeline).toEqual([
        {
          op,
          diagnosticOperation,
          runRelated: true,
          runtimeStartupFailure,
          runtimeStartupPhase,
          runtimeStartupErrno,
          runtimeStartupFsOperation,
          runtimeStartupPathRole,
        },
        {
          op,
          diagnosticOperation,
          runRelated: true,
          runtimeStartupFailure,
          runtimeStartupPhase,
          runtimeStartupErrno,
          runtimeStartupFsOperation,
          runtimeStartupPathDisposition,
        },
        {
          op,
          diagnosticOperation,
          runRelated: true,
          runtimeStartupFailure,
          runtimeStartupPhase,
          runtimeStartupErrno,
          runtimeStartupFsOperation,
        },
        { op, diagnosticOperation, runRelated: false },
        {
          op,
          diagnosticOperation,
          runRelated: true,
          runtimeStartupFailure,
          runtimeStartupPhase: "[redacted]",
          runtimeStartupErrno: "[redacted]",
          runtimeStartupFsOperation: "[redacted]",
        },
        { op, diagnosticOperation, runRelated: true, runtimeStartupFailure: "[redacted]" },
        {
          op,
          diagnosticOperation,
          runRelated: true,
          runtimeStartupFailure: "filesystem-path-missing",
          runtimeStartupPhase,
          runtimeStartupErrno: "ENOENT",
        },
        {
          op,
          diagnosticOperation,
          runRelated: true,
          runtimeStartupFailure: "module-load-failed",
          runtimeStartupPhase,
        },
        { op, diagnosticOperation, runRelated: true },
        { op, diagnosticOperation: "coding-runtime.handshake", runRelated: true },
      ]);
      expect(json).not.toContain(privateText);
      expect(json).not.toContain(runId);
      expect(existsSync(f.receiptPath)).toBe(false);
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  });

  it("reports unavailable Activity Log evidence and preserves the qualification failure", async () => {
    const f = failureOutputFixture();
    try {
      rmSync(f.stateDir, { recursive: true, force: true });
      await expect(
        withNpmRuntimeFailureEvidence(f, () => Promise.reject(new Error("private"))),
      ).rejects.toThrow("the installed npm runtime did not qualify");
      const evidence = JSON.parse(readFileSync(f.diagnosticPath, "utf8"));
      expect(evidence).not.toHaveProperty("workerOutcome");
      expect(evidence).toMatchObject({
        status: "failed",
        stage: "server-start",
        runState: "unobserved",
        activityLog: "unavailable",
        timeline: [],
      });
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  });

  it("keeps the captured run failure when server stop and twin close also fail", async () => {
    const f = failureOutputFixture();
    const privateText = "synthetic-private-cleanup-details";
    const snapshot = { state: "failed", failureCode: "runtime-failed" };
    let evidenceBeforeScratchRemoval;
    const stop = vi.fn(() => {
      throw new Error(privateText + "-stop");
    });
    const close = vi.fn(() => Promise.reject(new Error(privateText + "-twin")));
    try {
      await expect(
        withNpmRuntimeFailureEvidence(f, (progress, deferCleanup) => {
          deferCleanup("scratch-cleanup", () => {
            evidenceBeforeScratchRemoval = readFileSync(f.diagnosticPath, "utf8");
            rmSync(f.stateDir, { recursive: true, force: true });
          });
          deferCleanup("twin-close", close);
          deferCleanup("server-stop", stop);
          progress.stage = "run-observation";
          progress.snapshot = snapshot;
          return Promise.reject(new Error(privateText + "-run"));
        }),
      ).rejects.toThrow(/^the installed npm runtime did not qualify$/u);
      expect(stop).toHaveBeenCalledOnce();
      expect(close).toHaveBeenCalledOnce();
      expect(existsSync(f.stateDir)).toBe(false);
      const evidence = readFileSync(f.diagnosticPath, "utf8");
      expect(evidence).toBe(evidenceBeforeScratchRemoval);
      expect(JSON.parse(evidence)).toMatchObject({
        stage: "run-observation",
        runState: "failed",
        failureCode: "runtime-failed",
      });
      expect(f.report.mock.calls.slice(1).flat()).toEqual([
        "npm runtime qualification cleanup failed: server-stop",
        "npm runtime qualification cleanup failed: twin-close",
      ]);
      expect(JSON.stringify(f.report.mock.calls)).not.toContain(privateText);
      expect(existsSync(f.receiptPath)).toBe(false);
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  });

  it("rejects a cleanup-only error with closed evidence and no success receipt", async () => {
    const f = failureOutputFixture();
    const privateText = "synthetic-private-close-details";
    const removeScratch = vi.fn();
    try {
      await expect(
        withNpmRuntimeFailureEvidence(f, async (progress, deferCleanup) => {
          progress.stage = "admission-evidence";
          progress.snapshot = { state: "succeeded" };
          deferCleanup("scratch-cleanup", removeScratch);
          deferCleanup("twin-close", () => Promise.reject(new Error(privateText)));
          return "run-admitted";
        }),
      ).rejects.toThrow(/^the installed npm runtime cleanup failed$/u);
      expect(removeScratch).toHaveBeenCalledOnce();
      expect(JSON.parse(readFileSync(f.diagnosticPath, "utf8"))).toMatchObject({
        status: "failed",
        stage: "twin-close",
        runState: "succeeded",
      });
      expect(JSON.stringify(f.report.mock.calls)).not.toContain(privateText);
      expect(existsSync(f.receiptPath)).toBe(false);
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  });

  it("does not publish a failure artifact when native admission succeeds", async () => {
    const f = failureOutputFixture();
    try {
      await expect(
        withNpmRuntimeFailureEvidence(f, () => Promise.resolve("run-admitted")),
      ).resolves.toBe("run-admitted");
      expect(f.report).not.toHaveBeenCalled();
      expect(existsSync(f.diagnosticPath)).toBe(false);
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  });
});

describe("native npm runtime qualification", () => {
  it("gates the tag on Windows, the signed Mac and the same staged root", () => {
    // #4931: the stable tag build qualifies the staged root, and release-advance starts the publish
    // only after that build succeeded; release-publish.mjs re-derives every receipt from it.
    const tagBuild = parse(
      readFileSync(
        resolve(import.meta.dirname, "../../.github/workflows/npm-qualification.yml"),
        "utf8",
      ),
    );
    expect(tagBuild.jobs["qualify-npm-runtime"]).toMatchObject({
      needs: ["release-inputs", "stage-npm-root"],
      permissions: { contents: "read" },
      uses: "./.github/workflows/coding-workbench-customer-shape.yml",
      with: { qualify_npm_runtime: true },
    });
    expect(tagBuild.jobs["qualify-npm-runtime"].if).toContain(
      "needs.stage-npm-root.result == 'success'",
    );
    expect(tagBuild.jobs["qualify-npm-runtime"].if).toContain("!contains(github.ref_name, '-')");
    const release = parse(workflow);
    expect(release.jobs["qualify-npm-runtime"]).toBeUndefined();
    expect(release.jobs["stage-npm-root"]).toBeUndefined();
    const native = parse(pullRequestWorkflow).jobs["qualify-npm-runtime"];
    expect(native.permissions).toEqual({ contents: "read" });
    expect(native.environment).toBeUndefined();
    const variants = Array.from(native.strategy.matrix.include.matchAll(/'(\[[^']+\])'/gu), (m) =>
      JSON.parse(m[1]),
    );
    expect(variants[0]).toStrictEqual([
      { runner: "windows-2025", target: "windows-x64", platform: "win32", arch: "x64" },
    ]);
    expect(native.strategy.matrix.include).toContain("inputs.qualify_npm_runtime");
    expect(variants[1]).toEqual([
      { runner: "macos-26", target: "macos-arm64", platform: "darwin", arch: "arm64" },
      { runner: "macos-15-intel", target: "macos-x64", platform: "darwin", arch: "x64" },
      { runner: "windows-2025", target: "windows-x64", platform: "win32", arch: "x64" },
    ]);
    const packages = variants[1].map(({ target }) => platformRuntimePackageName(target));
    expect(packages.toSorted()).toEqual(requiredPlatformRuntimePackageNames.toSorted());
    expect(native.steps.at(-1)?.with?.["if-no-files-found"]).toBe("error");
  });

  it("retains a failed qualification separately from the success-only receipt", () => {
    const { steps } = parse(pullRequestWorkflow).jobs["qualify-npm-runtime"];
    const admission = steps.find(
      (step) =>
        step.name === "Install and admit the npm runtime from the reviewed registry artifact",
    );
    const diagnostic = steps.find(
      (step) => step.name === "Retain the closed npm runtime failure evidence",
    );
    const receipt = steps.find(
      (step) => step.name === "Retain the identity and admission evidence",
    );
    expect(admission.id).toBe("native-admission");
    expect(diagnostic).toMatchObject({
      if: "${{ failure() && steps.native-admission.outcome == 'failure' }}",
      with: {
        name: "${{ format('npm-runtime-failure-{0}-{1}', github.run_attempt, matrix.target) }}",
        path: "${{ runner.temp }}/npm-runtime-failure.json",
        "if-no-files-found": "warn",
      },
    });
    expect(steps.indexOf(diagnostic)).toBeGreaterThan(steps.indexOf(admission));
    expect(receipt.if).toBeUndefined();
    expect(receipt.with.path).toBe("${{ runner.temp }}/npm-runtime-receipt.json");
  });

  it("does not accept failed native attempts even when they published diagnostics", () => {
    const { run, jobs, stage, receipts, release } = nativeArtifactFixture();
    const diagnostic = artifactForRun(run, 99, "npm-runtime-failure-1-windows-x64");
    const input = {
      ...release,
      run,
      jobs,
      stage,
      artifactId: stage.id,
      artifacts: [stage, ...receipts, diagnostic],
      archiveLimit: 10_000,
      receiptLimit: 10_000,
    };
    expect(qualifiedNpmArtifactSet(input).receipts.map(({ artifact }) => artifact.name)).toEqual(
      receipts.map((receipt) => receipt.name),
    );
    expect(() =>
      qualifiedNpmArtifactSet({
        ...input,
        artifacts: input.artifacts.filter(
          (artifact) => !artifact.name.endsWith("release-60-1-windows-x64"),
        ),
      }),
    ).toThrow("no unique successful native receipt for windows-x64");
    expect(() =>
      qualifiedNpmArtifactSet({
        ...input,
        jobs: jobs.map((job) =>
          job.name.endsWith("windows-x64") ? { ...job, conclusion: "failure" } : job,
        ),
      }),
    ).toThrow("no unique successful native receipt for windows-x64");
  });

  // #4804: "Re-run failed jobs" copies each job that already succeeded into the new attempt with its
  // original times, while its artifacts keep the attempt that executed it (1.5.16 run 49995429997).
  // GitHub is the producer of this shape, so the fixture restates it from that run's jobs payload.
  function partialRerunFixture({ restageInSecondAttempt = false } = {}) {
    const { run, jobs, stage, receipts, release } = nativeArtifactFixture();
    const executed = jobs.map((job, index) => ({
      ...job,
      id: 1_000 + index,
      started_at: `2026-12-17T06:5${String(index)}:00Z`,
      completed_at: `2026-12-17T07:0${String(index)}:00Z`,
    }));
    const failedTarget = (job) => job.name.endsWith("macos-x64");
    const restaged = (job) =>
      restageInSecondAttempt && job.name === "Stage the single root npm tarball";
    const firstAttempt = executed.map((job) =>
      failedTarget(job) ? { ...job, conclusion: "failure" } : job,
    );
    const secondAttempt = executed.map((job, index) =>
      failedTarget(job) || restaged(job)
        ? {
            ...job,
            id: 2_000 + index,
            run_attempt: 2,
            started_at: "2026-12-17T07:14:47Z",
            completed_at: "2026-12-17T07:19:45Z",
          }
        : { ...job, id: 2_000 + index, run_attempt: 2 },
    );
    const rerunReceipt = artifactForRun(run, 70, "npm-runtime-release-60-2-macos-x64");
    return {
      ...release,
      run: { ...run, run_attempt: 2 },
      jobs: [...firstAttempt, ...secondAttempt],
      stage,
      artifactId: stage.id,
      artifacts: [
        stage,
        ...receipts.filter((receipt) => !receipt.name.endsWith("macos-x64")),
        rerunReceipt,
      ],
      archiveLimit: 10_000,
      receiptLimit: 10_000,
    };
  }

  it("publishes the tarball staged by an earlier attempt after a partial re-run", () => {
    const input = partialRerunFixture();
    expect(qualifiedNpmArtifactSet(input).receipts.map(({ artifact }) => artifact.name)).toEqual([
      "npm-runtime-release-60-1-macos-arm64",
      "npm-runtime-release-60-2-macos-x64",
      "npm-runtime-release-60-1-windows-x64",
    ]);
  });

  it("binds every artifact to the attempt that executed its job after a partial re-run", () => {
    expect(() =>
      qualifiedNpmArtifactSet(partialRerunFixture({ restageInSecondAttempt: true })),
    ).toThrow("the stable tag build did not validate and stage its npm root");
    const input = partialRerunFixture();
    expect(() =>
      qualifiedNpmArtifactSet({
        ...input,
        artifacts: input.artifacts.map((artifact) =>
          artifact.name.endsWith("60-1-windows-x64")
            ? { ...artifact, name: "npm-runtime-release-60-2-windows-x64" }
            : artifact,
        ),
      }),
    ).toThrow("no unique successful native receipt for windows-x64");
    expect(() =>
      qualifiedNpmArtifactSet({
        ...input,
        jobs: input.jobs.map((job) =>
          job.run_attempt === 1 && job.name.endsWith("windows-x64")
            ? { ...job, completed_at: "2026-12-17T07:09:59Z" }
            : job,
        ),
      }),
    ).toThrow("no unique successful native receipt for windows-x64");
  });

  it("follows a copy only to a successful execution of the same job, run and times", () => {
    const input = partialRerunFixture();
    const stagedOriginal = (job) =>
      job.run_attempt === 1 && job.name === "Stage the single root npm tarball";
    const withOriginal = (change) => ({
      ...input,
      jobs: input.jobs.map((job) => (stagedOriginal(job) ? change(job) : job)),
    });
    const refusal = "the stable tag build did not validate and stage its npm root";
    for (const change of [
      (job) => ({ ...job, started_at: "2026-12-17T06:50:59Z" }),
      (job) => ({ ...job, conclusion: "failure" }),
      (job) => ({ ...job, run_id: 202 }),
      (job) => ({ ...job, head_sha: "b".repeat(40) }),
    ]) {
      expect(() => qualifiedNpmArtifactSet(withOriginal(change))).toThrow(refusal);
    }
    const untimed = {
      ...input,
      jobs: input.jobs.map((job) =>
        job.name === "Stage the single root npm tarball" ? { ...job, started_at: null } : job,
      ),
    };
    expect(() => qualifiedNpmArtifactSet(untimed)).toThrow(refusal);
  });

  it("follows a chain of partial re-runs back to the executing attempt", () => {
    const input = partialRerunFixture();
    const thirdAttempt = input.jobs
      .filter((job) => job.run_attempt === 2)
      .map((job) => ({ ...job, id: job.id + 1_000, run_attempt: 3 }));
    const set = qualifiedNpmArtifactSet({
      ...input,
      run: { ...input.run, run_attempt: 3 },
      jobs: [...input.jobs, ...thirdAttempt],
    });
    expect(set.receipts.map(({ artifact }) => artifact.name)).toEqual([
      "npm-runtime-release-60-1-macos-arm64",
      "npm-runtime-release-60-2-macos-x64",
      "npm-runtime-release-60-1-windows-x64",
    ]);
  });

  // #4804: the release skips a macOS qualification the nightly run proved on the publication commit. The
  // publisher accepts that skip only for a job its own fresh derivation names as proven.
  it("accepts a skipped macOS qualification only when the publisher proved it on the publication commit", () => {
    const { run, jobs, stage, receipts, release } = nativeArtifactFixture();
    const boundary =
      "Prove the macOS native boundary / macOS native boundary from the model's shell";
    const customer = "Qualify staged Coding Workbench on customer shape";
    const input = (change, treeProvenJobs) => ({
      run,
      jobs,
      releaseRun: release.releaseRun,
      releaseJobs: release.releaseJobs.flatMap((job) =>
        [boundary, customer].includes(job.name) ? change(job) : [job],
      ),
      stage,
      artifactId: stage.id,
      artifacts: [stage, ...receipts],
      archiveLimit: 10_000,
      receiptLimit: 10_000,
      ...(treeProvenJobs === undefined ? {} : { treeProvenJobs }),
    });
    const skipped = (job) => [{ ...job, conclusion: "skipped" }];
    const caller = (conclusion) => (job) =>
      job.name === boundary
        ? [{ ...job, name: "Prove the macOS native boundary", conclusion }]
        : skipped(job);
    const both = new Set([boundary, customer]);
    let reads = 0;
    const prove = () => {
      reads += 1;
      return both;
    };
    expect(qualifiedNpmArtifactSet(input((job) => [job], prove)).receipts).toHaveLength(3);
    expect(reads).toBe(0);
    expect(qualifiedNpmArtifactSet(input(skipped, prove)).receipts).toHaveLength(3);
    expect(reads).toBe(1);
    const refused = "the tagged release qualification did not succeed";
    for (const change of [skipped, caller("skipped")]) {
      expect(qualifiedNpmArtifactSet(input(change, both)).receipts).toHaveLength(3);
      for (const proofs of [undefined, new Set([customer]), [boundary, customer]]) {
        expect(() => qualifiedNpmArtifactSet(input(change, proofs))).toThrow(refused);
      }
    }
    const withoutBoundaryCaller = (job) => (job.name === boundary ? [] : skipped(job));
    const withoutCustomer = (job) => (job.name === customer ? [] : skipped(job));
    for (const change of [caller("failure"), caller("cancelled"), withoutBoundaryCaller]) {
      expect(() => qualifiedNpmArtifactSet(input(change, both))).toThrow(refused);
    }
    expect(() => qualifiedNpmArtifactSet(input(withoutCustomer, both))).toThrow(refused);
    for (const conclusion of ["failure", "cancelled", "timed_out"]) {
      expect(() => qualifiedNpmArtifactSet(input((job) => [{ ...job, conclusion }], both))).toThrow(
        refused,
      );
    }
  });

  // #4931: the qualification and the publisher are two runs; each is bound on its own facts.
  it("binds the qualification to the successful stable tag build and the publish to its release", () => {
    const { run, jobs, stage, receipts, release } = nativeArtifactFixture();
    const repository = { id: 7, full_name: "oscharko-dev/Keiko" };
    const expected = {
      runId: 101,
      releaseRunId: 202,
      tag: "v1.5.15",
      commit: run.head_sha,
      repository: repository.full_name,
    };
    const tagBuild = {
      ...run,
      repository,
      head_repository: repository,
      path: ".github/workflows/npm-qualification.yml@refs/tags/v1.5.15",
      event: "push",
      status: "completed",
      conclusion: "success",
    };
    const dispatch = {
      ...tagBuild,
      id: 202,
      path: ".github/workflows/release.yml",
      event: "workflow_dispatch",
      status: "in_progress",
      conclusion: null,
    };
    expect(() => assertNpmQualificationRun(tagBuild, expected)).not.toThrow();
    expect(() => assertNpmReleaseRun(dispatch, expected)).not.toThrow();
    for (const change of [
      { path: ".github/workflows/release.yml" },
      { event: "workflow_dispatch" },
      { status: "in_progress" },
      { conclusion: "failure" },
      { head_branch: "v1.5.14" },
      { head_sha: "b".repeat(40) },
      { id: 102 },
    ]) {
      expect(() => assertNpmQualificationRun({ ...tagBuild, ...change }, expected)).toThrow(
        "successful stable build",
      );
    }
    for (const change of [
      { path: ".github/workflows/portable-assets.yml" },
      { event: "push" },
      { id: 101 },
      { head_sha: "b".repeat(40) },
    ]) {
      expect(() => assertNpmReleaseRun({ ...dispatch, ...change }, expected)).toThrow(
        "authorized release workflow",
      );
    }
    const input = {
      ...release,
      run,
      jobs,
      stage,
      artifactId: stage.id,
      artifacts: [stage, ...receipts],
      archiveLimit: 10_000,
      receiptLimit: 10_000,
    };
    expect(qualifiedNpmArtifactSet(input).receipts).toHaveLength(3);
    const unauthorized = release.releaseJobs.map((job) =>
      job.name === "Authorize the publish of this tag" ? { ...job, conclusion: "failure" } : job,
    );
    expect(() => qualifiedNpmArtifactSet({ ...input, releaseJobs: unauthorized })).toThrow(
      "did not authorize the publish",
    );
    expect(() => qualifiedNpmArtifactSet({ ...input, releaseJobs: undefined })).toThrow(
      "no verified jobs",
    );
    const laterRelease = [...release.releaseJobs, { ...release.releaseJobs[0], run_attempt: 2 }];
    expect(() => qualifiedNpmArtifactSet({ ...input, releaseJobs: laterRelease })).toThrow(
      "release run changed attempt",
    );
    const unvalidated = jobs.map((job) =>
      job.name === "Validate the release inputs once" ? { ...job, conclusion: "skipped" } : job,
    );
    expect(() => qualifiedNpmArtifactSet({ ...input, jobs: unvalidated })).toThrow(
      "did not validate and stage",
    );
  });

  it("names the newest unexpired staged root of the tag build and refuses ambiguity", () => {
    const { run } = nativeArtifactFixture();
    const second = { ...run, run_attempt: 2 };
    const first = artifactForRun(run, 60, "npm-root-release-1");
    const restaged = artifactForRun(run, 80, "npm-root-release-2");
    const receipt = artifactForRun(run, 61, "npm-runtime-release-60-1-windows-x64");
    expect(stagedNpmRootArtifact([receipt, first], second)).toBe(first);
    expect(stagedNpmRootArtifact([first, restaged, receipt], second)).toBe(restaged);
    expect(stagedNpmRootArtifact([first, restaged], run)).toBe(first);
    expect(stagedNpmRootArtifact([first, { ...restaged, expired: true }], second)).toBe(first);
    for (const artifacts of [
      [],
      [receipt],
      [first, { ...first, id: 90 }],
      [{ ...first, name: "npm-root-release-0" }],
      [{ ...first, name: "npm-root-release-1-x" }],
      [{ ...first, id: 0 }],
      undefined,
    ]) {
      expect(() => stagedNpmRootArtifact(artifacts, second)).toThrow(
        "no unique staged npm root artifact",
      );
    }
  });

  it("uses one credential-free staged tarball for tagged native qualification and publishing", () => {
    const tagBuild = parse(
      readFileSync(
        resolve(import.meta.dirname, "../../.github/workflows/npm-qualification.yml"),
        "utf8",
      ),
    );
    const stage = tagBuild.jobs["stage-npm-root"];
    expect(stage).toMatchObject({
      needs: ["release-files", "release-inputs"],
      "runs-on": "ubuntu-latest",
      permissions: { actions: "read", contents: "read" },
    });
    expect(stage.environment).toBeUndefined();
    expect(stage.if).toContain("needs.release-inputs.result == 'success'");
    expect(stage.if).toContain("startsWith(github.ref, 'refs/tags/v')");
    const reviewed = parse(portableWorkflow).jobs["stage-npm-root"];
    expect(
      reviewed.steps.filter((step) => step.run?.includes("--stage-release-root")),
    ).toHaveLength(1);
    expect(reviewed.if).toContain("github.event_name == 'pull_request'");
    expect(
      stage.steps.find(
        (step) =>
          step.with?.["artifact-ids"] === "${{ needs.release-files.outputs.npm-artifact-id }}",
      ).with["run-id"],
    ).toBe("${{ needs.release-files.outputs.run-id }}");
    expect(stage.steps.some((step) => step.run?.includes("--stage-release-root"))).toBe(false);
    expect(tagBuild.jobs["qualify-npm-runtime"].with).toMatchObject({
      staged_root_artifact_id: "${{ needs.stage-npm-root.outputs.artifact-id }}",
      staged_root_sha256: "${{ needs.stage-npm-root.outputs.sha256 }}",
    });
    const release = parse(workflow);
    const native = parse(pullRequestWorkflow).jobs["qualify-npm-runtime"];
    const build = native.steps.find((step) => step.name === "Build the unpublished root package");
    // A pull request admits Windows from its own tree in ci.yml; release calls are unchanged.
    const unpublished = "${{ inputs.npm_runtime_candidate }}";
    expect(build.if).toBe(unpublished);
    expect(
      native.steps.find((step) => step.name === "Assemble the unpublished root package").if,
    ).toBe(unpublished);
    expect(native.if).toBe("${{ inputs.qualify_npm_runtime || inputs.npm_runtime_candidate }}");
    expect(native.strategy.matrix.include).toContain(
      "inputs.qualify_npm_runtime && vars.KEIKO_RELEASE_MAC_EVIDENCE != 'hosted'",
    );
    const pullRequest = parse(readFileSync(".github/workflows/ci.yml", "utf8")).jobs;
    expect(pullRequest["windows-npm-admission"].name).toBe(
      "Qualify fresh npm runtime admission on windows-x64",
    );
    expect(pullRequest.ci.needs).toContain("windows-npm-admission");
    expect(
      native.steps.some(
        (step) => step.with?.["artifact-ids"] === "${{ inputs.staged_root_artifact_id }}",
      ),
    ).toBe(true);
    const publish = release.jobs.publish.steps.find((step) => step.name === "Publish package");
    expect(publish.env.KEIKO_NPM_RELEASE_RUN_ID).toBe("${{ github.run_id }}");
    expect(publish.env.KEIKO_PORTABLE_ASSETS_RUN_ID).toBeUndefined();
    expect(publish.env.KEIKO_PORTABLE_ASSETS_MANIFEST).toBeUndefined();
    expect(release.jobs.publish.env.KEIKO_NPM_BUILD_RUN_ATTEMPT).toBe(
      "${{ needs.authorize.outputs.run-attempt }}",
    );
    expect(release.jobs.publish.env.KEIKO_NPM_BUILD_RUN_ID).toBe(
      "${{ needs.authorize.outputs.run-id }}",
    );
    expect(publish.env.KEIKO_NPM_PRODUCT_ARTIFACT_ID).toBeUndefined();
    // The stage digest now reaches the publisher through the receipts: each native job admits the
    // downloaded root only against the stage job's output and records it (#4931).
    expect(publish.env.KEIKO_NPM_PRODUCT_SHA256).toBeUndefined();
    const admission = native.steps.find((step) => step.id === "native-admission");
    expect(admission.env.STAGED_ROOT_SHA256).toBe("${{ inputs.staged_root_sha256 }}");
    expect(admission.run).toContain("$env:STAGED_ROOT_SHA256");
    expect(publish.env.KEIKO_NPM_PRODUCT_TARBALL).toBeUndefined();
    expect(publish.env.KEIKO_NPM_RUNTIME_RECEIPT_DIR).toBeUndefined();
  });

  it.each(reviewedRelease(register, "1.1.11"))("binds the installed $target archive", (entry) => {
    const f = npmRuntimeFixture(entry);
    expect(npmRuntimeCandidateIdentity(f)).toEqual(f.runtime);
    const install = { lockfile: f.installed, product, productIntegrity, runtime: f.runtime };
    expect(npmRuntimeInstalledPath(install)).toBe(f.runtimePath);

    f.lockfile.packages[f.runtimePath].integrity = "unexpected";
    expect(() => npmRuntimeCandidateIdentity(f)).toThrow(/reviewed registry artifact/u);
    f.installed.packages[f.runtimePath].resolved = "https://mirror.invalid/runtime.tgz";
    expect(() => npmRuntimeInstalledPath(install)).toThrow(/reviewed registry artifact/u);
    f.installed.packages[f.productPath].integrity = "different-root";
    expect(() => npmRuntimeInstalledPath(install)).toThrow(/staged Keiko tarball/u);
  });

  it("requires a receipt for every platform tied to the same staged tarball and checkout", () => {
    const fixtures = reviewedRelease(register, "1.1.11").map(npmRuntimeFixture);
    const pins = Object.assign(
      {},
      ...fixtures.map(({ manifest }) => manifest.optionalDependencies),
    );
    const lockfile = {
      packages: {
        ...Object.assign({}, ...fixtures.map(({ lockfile }) => lockfile.packages)),
        "": { optionalDependencies: pins },
      },
    };
    const source = {
      commit: "a".repeat(40),
      productSha256: "b".repeat(64),
      manifestSha256: "c".repeat(64),
      lockfileSha256: "d".repeat(64),
    };
    const receipts = fixtures.map(({ target, runtime }) => ({
      ...source,
      schemaVersion: 1,
      kind: "keiko-npm-runtime-qualification",
      productOrigin: "staged-release",
      target,
      runtime,
      platform: platformRuntimePackages[target].os,
      architecture: platformRuntimePackages[target].cpu,
      nodeVersion: EXPECTED_NODE_BASELINE,
      admission: "succeeded",
    }));
    const release = {
      ...source,
      manifest: { optionalDependencies: pins },
      lockfile,
      register,
      receipts,
    };
    expect(() => assertNpmReleaseReceipts(release)).not.toThrow();
    expect(() => assertNpmReleaseReceipts({ ...release, receipts: receipts.slice(1) })).toThrow(
      /every npm target/u,
    );
    for (const patch of [
      { productSha256: "e".repeat(64) },
      { commit: "e".repeat(40) },
      { productOrigin: "temporary-candidate" },
    ]) {
      const changed = receipts.map((receipt, index) =>
        index === 0 ? { ...receipt, ...patch } : receipt,
      );
      expect(() => assertNpmReleaseReceipts({ ...release, receipts: changed })).toThrow(
        /exact staged release/u,
      );
    }
    const otherRuntime = receipts.map((receipt, index) =>
      index === 0 ? { ...receipt, runtime: { ...receipt.runtime, integrity: "other" } } : receipt,
    );
    expect(() => assertNpmReleaseReceipts({ ...release, receipts: otherRuntime })).toThrow(
      /reviewed .* runtime/u,
    );
  });

  it("binds an upgrade run to its own activation in a shared installation log", () => {
    const f = failureOutputFixture();
    try {
      const previous = fixtureProcess(4141, "11223344");
      const time = ADMISSION_TIMESTAMP - 1000;
      const target = "windows-x64";
      writeFixtureSegment(f.stateDir, segmentIdentity(previous, time, 1), [
        fixtureLine(previous, time, {
          op: "coding-runtime.dev-lane.activated",
          correlationId: "discovery-previous",
          fields: {
            lane: "npm-runtime-package",
            target,
            evidenceClass: "functional-not-platform-qualified",
          },
        }),
      ]);
      writeNativeAdmissionLog(f.stateDir, target);
      const lines = activityLogLines(f.stateDir);
      const [old, current, settled] = lines;
      expect(lines.map((line) => line.instanceId)).toEqual(["11223344", "aabbccdd", "aabbccdd"]);
      const admit = (records) => assertNpmRuntimeAdmission(records, target, ADMISSION_RUN_ID);
      expect(() => admit(lines)).not.toThrow();
      expect(() => admit([current, old, settled])).not.toThrow();
      const duplicate = { ...settled, instanceId: old.instanceId };
      expect(() => admit([old, current, settled, duplicate])).toThrow(/native activation/u);
      expect(() => admit([old, settled])).toThrow(/native activation/u);
      expect(() => admit([old, { ...current, lane: "dev-checkout" }, settled])).toThrow(
        /native activation/u,
      );
      expect(() => admit([old, current, { ...settled, terminal: false }])).toThrow(
        /native activation/u,
      );
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  });

  it("accepts only matching activation and terminal evidence from serialized Activity Log records", () => {
    const f = failureOutputFixture();
    try {
      writeNativeAdmissionLog(f.stateDir);
      const [activation, settlement] = activityLogLines(f.stateDir);
      expect(activation.extra).toBeUndefined();
      expect(settlement.extra).toBeUndefined();
      expect(() =>
        assertNpmRuntimeAdmission([activation, settlement], ADMISSION_TARGET, ADMISSION_RUN_ID),
      ).not.toThrow();
      const differentActivation = [
        { lane: "dev-checkout" },
        { target: "windows-x64" },
        { evidenceClass: "release-qualified" },
        { instanceId: undefined },
        { lane: undefined, extra: { lane: "npm-runtime-package" } },
      ];
      const differentSettlement = [
        { instanceId: "aabbccee" },
        { correlationId: "run-other-qualification-fixture" },
        { runtimeSource: "codex-cli-adapter" },
        { modelSource: "openai-api-key-through-gateway" },
        { state: "failed" },
        { terminal: false },
        { state: undefined, extra: { state: "succeeded" } },
      ];
      const invalid = [
        [activation],
        [settlement],
        ...differentActivation.map((fields) => [{ ...activation, ...fields }, settlement]),
        ...differentSettlement.map((fields) => [activation, { ...settlement, ...fields }]),
      ];
      for (const lines of invalid) {
        expect(() => assertNpmRuntimeAdmission(lines, ADMISSION_TARGET, ADMISSION_RUN_ID)).toThrow(
          "the installed npm runtime did not produce native activation and run evidence",
        );
      }
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  });

  it("requires readiness from the npm runtime under the candidate's approved OpenCode version", () => {
    const version = "2.5.1";
    const ready = {
      status: 200,
      json: {
        runtimeAvailable: true,
        runtimeEvidenceClass: "functional-not-platform-qualified",
        runtimeVersion: { origin: "npm-runtime-package", opencode: version, pinned: version },
      },
    };
    expect(() => assertNpmRuntimeReadiness(ready, version)).not.toThrow();
    expect(() => assertNpmRuntimeReadiness(ready, "2.4.2")).toThrow();
    ready.json.runtimeVersion.origin = "portable-release";
    expect(() => assertNpmRuntimeReadiness(ready, version)).toThrow();
  });
});

// The installed qualifier must reconstruct the failed turn through its run id: the validated
// timeline of the validated private run alias must carry its typed turn failure (#3598, #3534).
function runIdLookupGate(source) {
  return (
    source.includes(
      "const correlations = customerShapeSupportReportCorrelations(machineView, evidence, runId);",
    ) &&
    /customerShapeSupportTimelineEvidence\(\s*JSON\.parse\(analyze\("--correlation-id", correlations\.runId, "--json"\)\),\s*machineView,\s*correlations\.runId,\s*"coding-sidecar\.gateway\.turn-failed",?\s*\)/u.test(
      source,
    )
  );
}

function unconditionalStep(step) {
  return (
    step.if === undefined &&
    step["continue-on-error"] === undefined &&
    step.shell === undefined &&
    step["working-directory"] === undefined
  );
}

function noRedundantBuildStep(steps) {
  return !steps.some((step) => step.name === "Build workspace packages");
}

// OpenCode's glob/grep tools run ripgrep. The staged qualification installs the npm package, whose
// runtime tree cannot carry the binary, so the qualifier hands the provisioned, digest-verified copy
// to the runtime; without this step the hand-off throws before the journey starts (#3897).
function ripgrepProvisionGate(steps, qualifyIndex) {
  const provision = steps.findIndex((step) => step.name === "Provision the pinned ripgrep runtime");
  return (
    provision >= 0 &&
    provision < qualifyIndex &&
    steps[provision].run === "npm run provision:ripgrep" &&
    unconditionalStep(steps[provision])
  );
}

function qualificationStepGate(installStep, qualifyStep, steps) {
  return (
    installStep.run === "node node_modules/playwright/cli.js install --with-deps chromium" &&
    installStep["timeout-minutes"] === 10 &&
    qualifyStep.run === "npm run qualify:coding-workbench:customer-shape" &&
    qualifyStep["timeout-minutes"] === 25 &&
    unconditionalStep(qualifyStep) &&
    noRedundantBuildStep(steps)
  );
}

function qualificationJobGate(qualification) {
  if (qualification?.["runs-on"] !== "macos-26") return false;
  if (qualification.if?.includes("pull_request") !== true) return false;
  const steps = qualification.steps;
  const index = (name) => steps.findIndex((step) => step.name === name);
  const install = index("Install Chromium for customer-shape qualification");
  const qualify = index("Run customer-shape qualification");
  if (install < 0 || qualify <= install) return false;
  const installStep = steps[install];
  const qualifyStep = steps[qualify];
  return (
    qualificationStepGate(installStep, qualifyStep, steps) && ripgrepProvisionGate(steps, qualify)
  );
}

function publishStepsGate(steps) {
  const buildIndex = steps.findIndex(
    (step) => step.name === "Build workspace packages for publisher imports",
  );
  const publishIndex = steps.findIndex((step) => step.name === "Publish package");
  const completion = steps.findIndex(
    (step) => step.run === 'npm run release:publish -- --tag "$NPM_DIST_TAG" --complete-portable',
  );
  return (
    buildIndex >= 0 &&
    publishIndex > buildIndex &&
    steps[buildIndex]?.run === "npm run build:packages" &&
    unconditionalStep(steps[buildIndex]) &&
    steps[publishIndex]?.run === 'npm run release:publish -- --tag "$NPM_DIST_TAG" --npm-first' &&
    steps.findIndex((entry) => entry.id === "portable_assets") > publishIndex &&
    completion > publishIndex &&
    unconditionalStep(steps[completion])
  );
}

function publishJobGate(publishJob) {
  if (!publishJob.needs?.includes("mac-admission")) return false;
  if (!publishJob.if?.includes("needs.mac-admission.result == 'success'")) return false;
  return publishStepsGate(publishJob.steps);
}

function executableGate(source) {
  const { jobs } = parse(source);
  const admission = jobs["mac-admission"];
  return (
    admission?.needs === "authorize" &&
    admission.steps.some(
      (step) =>
        step.run?.startsWith("node scripts/collect-release-mac-proofs.mjs ") &&
        step.run.includes("keiko-root.tgz") &&
        unconditionalStep(step),
    ) &&
    qualificationJobGate(parse(pullRequestWorkflow).jobs.qualify) &&
    publishJobGate(jobs.publish)
  );
}

function pullRequestGate(source) {
  const qualification = parse(source).jobs.qualify;
  const steps = qualification.steps;
  const qualify = steps.findIndex((step) => step.name === "Run customer-shape qualification");
  return (
    qualification["runs-on"] === "macos-26" &&
    qualify >= 0 &&
    steps[qualify].run === "npm run qualify:coding-workbench:customer-shape" &&
    ripgrepProvisionGate(steps, qualify)
  );
}

function withoutStep(source, jobName, stepName) {
  const modified = parse(source);
  const steps = modified.jobs[jobName].steps;
  const index = steps.findIndex((step) => step.name === stepName);
  if (index < 0) throw new Error(`step missing: ${stepName}`);
  steps.splice(index, 1);
  return stringify(modified);
}

function withStepChange(source, jobName, stepName, change) {
  const modified = parse(source);
  const step = modified.jobs[jobName].steps.find((candidate) => candidate.name === stepName);
  if (step === undefined) throw new Error(`step missing: ${stepName}`);
  change(step);
  return stringify(modified);
}

describe("customer-shape publish gate", () => {
  it("analyzes the failed turn by run id in the installed qualifier", () => {
    expect(runIdLookupGate(qualifier)).toBe(true);
  });

  it("rejects a qualifier that analyzes the request twice instead of the run", () => {
    const weakened = qualifier.replace(
      '"--correlation-id", correlations.runId, "--json"',
      '"--correlation-id", correlations.diagnosticId, "--json"',
    );
    expect(weakened).not.toBe(qualifier);
    expect(runIdLookupGate(weakened)).toBe(false);
  });

  it("runs the bounded staged Yarn Workbench journey on macOS before npm publication", () => {
    expect(executableGate(workflow)).toBe(true);
  });

  it("rejects an on-demand Chromium installer instead of the pinned local CLI", () => {
    const weakened = pullRequestWorkflow.replace(
      "run: node node_modules/playwright/cli.js install --with-deps chromium",
      "run: npx playwright install --with-deps chromium",
    );
    expect(weakened).not.toBe(pullRequestWorkflow);
    expect(qualificationJobGate(parse(weakened).jobs.qualify)).toBe(false);
  });

  it("rejects a comment about signed admission when the executable check is missing", () => {
    const weakened = workflow.replace(
      'run: node scripts/collect-release-mac-proofs.mjs "$RUNNER_TEMP/mac-release.json"',
      "run: echo bypassed # node scripts/collect-release-mac-proofs.mjs",
    );
    expect(executableGate(weakened)).toBe(false);
  });

  it("rejects a publish job whose clean runner never builds publisher imports", () => {
    const modified = parse(workflow);
    const step = modified.jobs.publish.steps.find(
      (candidate) => candidate.name === "Build workspace packages for publisher imports",
    );
    if (step === undefined) throw new Error("publisher build step missing");
    step.run = "echo bypassed";
    expect(executableGate(stringify(modified))).toBe(false);
  });

  it("rejects a conditional publisher build that publication could skip", () => {
    const modified = parse(workflow);
    const step = modified.jobs.publish.steps.find(
      (candidate) => candidate.name === "Build workspace packages for publisher imports",
    );
    if (step === undefined) throw new Error("publisher build step missing");
    step.if = "false";
    expect(executableGate(stringify(modified))).toBe(false);
  });

  it.each([
    ["if", "false"],
    ["continue-on-error", true],
  ])("rejects a portable completion step with a %s override", (property, value) => {
    const modified = parse(workflow);
    const step = modified.jobs.publish.steps.find(
      (candidate) => candidate.name === "Publish only the verified complete portable release",
    );
    if (step === undefined) throw new Error("portable completion step missing");
    step[property] = value;
    expect(executableGate(stringify(modified))).toBe(false);
  });

  it.each(["shell", "working-directory"])(
    "rejects a qualification step with a %s execution override",
    (property) => {
      const modified = parse(pullRequestWorkflow);
      const step = modified.jobs.qualify.steps.find(
        (candidate) => candidate.name === "Run customer-shape qualification",
      );
      if (step === undefined) throw new Error("qualification step missing");
      step[property] = property === "shell" ? 'bash -c "true" -- {0}' : "scripts";
      expect(qualificationJobGate(modified.jobs.qualify)).toBe(false);
    },
  );
});

describe("customer-shape qualification provisions the pinned ripgrep", () => {
  const PROVISION = "Provision the pinned ripgrep runtime";

  it("provisions it before the staged journey on the release and pull-request lanes", () => {
    expect(executableGate(workflow)).toBe(true);
    expect(pullRequestGate(pullRequestWorkflow)).toBe(true);
  });

  it("rejects a release qualification that never provisions it", () => {
    const weakened = withoutStep(pullRequestWorkflow, "qualify", PROVISION);
    expect(qualificationJobGate(parse(pullRequestWorkflow).jobs.qualify)).toBe(true);
    expect(qualificationJobGate(parse(weakened).jobs.qualify)).toBe(false);
  });

  it("rejects a pull-request qualification that never provisions it", () => {
    const weakened = withoutStep(pullRequestWorkflow, "qualify", PROVISION);
    expect(pullRequestGate(weakened)).toBe(false);
  });

  it("rejects a provision step that does not run the repository script", () => {
    const change = (step) => {
      step.run = "echo provisioned";
    };
    expect(
      qualificationJobGate(
        parse(withStepChange(pullRequestWorkflow, "qualify", PROVISION, change)).jobs.qualify,
      ),
    ).toBe(false);
    expect(pullRequestGate(withStepChange(pullRequestWorkflow, "qualify", PROVISION, change))).toBe(
      false,
    );
  });

  it("rejects a provision step the lane could skip", () => {
    const change = (step) => {
      step.if = "false";
    };
    expect(
      qualificationJobGate(
        parse(withStepChange(pullRequestWorkflow, "qualify", PROVISION, change)).jobs.qualify,
      ),
    ).toBe(false);
    expect(pullRequestGate(withStepChange(pullRequestWorkflow, "qualify", PROVISION, change))).toBe(
      false,
    );
  });

  it("rejects a provision step that only runs after the qualification it feeds", () => {
    for (const [source, jobName, gate] of [
      [
        pullRequestWorkflow,
        "qualify",
        (source) => qualificationJobGate(parse(source).jobs.qualify),
      ],
      [pullRequestWorkflow, "qualify", pullRequestGate],
    ]) {
      const modified = parse(source);
      const steps = modified.jobs[jobName].steps;
      const [provision] = steps.splice(
        steps.findIndex((step) => step.name === PROVISION),
        1,
      );
      steps.push(provision);
      expect(gate(stringify(modified))).toBe(false);
    }
  });
});
