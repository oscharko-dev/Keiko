import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nullSecurityLogSink } from "@oscharko-dev/keiko-security";
import { protectWindowsOwnerPrivateFile } from "@oscharko-dev/keiko-security/windows-owner-private";
import { expect, it } from "vitest";
// Load the drivers with the suite. A first import inside a case would count against its time limit.
import "../../../../scripts/testing/release-lab/files/intents.mjs";
import "../../../../scripts/testing/release-lab/files/source-limit.mjs";
import "../../../../scripts/testing/release-lab/publication/integration.mjs";
import { main as qualificationCommand } from "../../../../scripts/testing/release-lab/qualify.mjs";
import {
  check,
  failureCode,
  parsePrivateLabConfig,
  withCaseCleanup,
} from "../../../../scripts/testing/release-lab/desktop/proof.mjs";
import {
  cases,
  nativeFolderCases,
  validateInputs,
  validateReleaseSelection,
  runCases,
} from "../../../../scripts/testing/release-lab/qualification/dispatch.mjs";
import {
  holdDiagnosticSecret,
  privateFailureCapture,
  writeFailureDiagnostics,
} from "../../../../scripts/testing/release-lab/qualification/installed.mjs";
import type {
  installedWorkbenchMemoryAdmission,
  WorkbenchHostWindow,
} from "../../../../scripts/testing/release-lab/workbench/modes.mjs";

const passed = { status: "passed", negativeControl: "passed" };

it("rejects a qualification command with no receipt destination", async () => {
  await expect(qualificationCommand(["tier"])).rejects.toThrow("invalid-arguments");
});

it("refuses an occupied receipt destination before the run starts", async () => {
  const root = mkdtempSync(join(tmpdir(), "keiko-occupied-receipt-"));
  const out = join(root, "receipt.json");
  try {
    writeFileSync(out, "{}");
    await expect(qualificationCommand(["tier", "--out", out])).rejects.toThrow(
      "receipt destination unavailable",
    );
    expect(readFileSync(out, "utf8")).toBe("{}");
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

it("preserves complete Files bind arm evidence and rejects incomplete or content-bearing results", async () => {
  const ids = ["LAB-0431"];
  const bindAdmission = [
    "initial",
    "equal-root",
    "settled-retired",
    "late-compensation",
    "failed-compensation",
  ].map((arm) => ({ arm, ...passed }));
  const accepted = await runCases(ids, {}, () => Promise.resolve({ ...passed, bindAdmission }));
  expect(accepted.passed).toBe(true);
  expect(accepted.rows).toMatchObject([{ bindAdmission }, { bindAdmission }]);

  const rejected = [
    ...bindAdmission.slice(0, -1),
    {
      arm: "failed-compensation",
      status: "failed",
      negativeControl: "unproven",
      failureCode: "files-compensation-outcome",
    },
  ];
  const failure = await runCases(ids, {}, () => {
    try {
      check(false, "files-compensation-outcome");
    } catch (error) {
      throw Object.assign(error as Error, { bindAdmission: rejected });
    }
    return Promise.reject(new Error("Fixture should have failed"));
  });
  expect(failure.passed).toBe(false);
  expect(failure.rows).toMatchObject([{ bindAdmission: rejected }, { bindAdmission: rejected }]);

  for (const invalid of [
    bindAdmission.slice(1),
    [...bindAdmission.slice(1), bindAdmission[0]],
    [{ ...bindAdmission[0], unexpected: "fixture-private-details" }, ...bindAdmission.slice(1)],
  ]) {
    const report = await runCases(ids, {}, () =>
      Promise.resolve({ ...passed, bindAdmission: invalid }),
    );
    expect(report.passed).toBe(false);
    expect(report.rows.map((row) => row.failureCode)).toEqual([
      "files-bind-arm-receipt",
      "files-bind-arm-receipt",
    ]);
    expect(JSON.stringify(report)).not.toContain("fixture-private-details");
  }
});

it("keeps publication receipts bound to validated, body-free source evidence", async () => {
  const commit = "1".repeat(40);
  const runs = Array.from({ length: 5 }, (_, index) => ({ id: index + 10, attempt: 1, commit }));
  const publication = { runs, releaseCommit: commit, privateTrace: "fixture details" };
  const accepted = await runCases(["LAB-0128"], {}, () =>
    Promise.resolve({ ...passed, publication }),
  );
  expect(accepted.passed).toBe(true);
  expect(accepted.rows[0]).toMatchObject({ publication: { runs, releaseCommit: commit } });
  expect(JSON.stringify(accepted)).not.toContain(publication.privateTrace);

  for (const invalid of [
    { ...publication, releaseCommit: [commit] },
    { ...publication, runs: runs.slice(1) },
  ]) {
    const refused = await runCases(["LAB-0128"], {}, () =>
      Promise.resolve({ ...passed, publication: invalid }),
    );
    expect(refused.passed).toBe(false);
  }
});

it.each([
  ["LAB-0129", [2, 2, 1]],
  ["LAB-0132", [6, 6, 3]],
])("%s keeps the tag build and the qualifying dispatch of every release", async (id, sizes) => {
  const [runCount = 0, artifactCount = 0, packageCount = 0] = sizes;
  const publication = {
    runs: Array.from({ length: runCount }, (_, index) => ({
      id: index + 10,
      attempt: 1,
      commit: "1".repeat(40),
    })),
    artifacts: Array.from({ length: artifactCount }, (_, index) => ({
      id: index + 50,
      sha256: "2".repeat(64),
    })),
    packages: Array.from({ length: packageCount }, () => "3".repeat(64)),
    producers: [2],
  };
  const complete = await runCases([id], {}, () => Promise.resolve({ ...passed, publication }));
  expect(complete.rows).toMatchObject([{ status: "passed" }]);
  const legacy = {
    ...publication,
    artifacts: [...publication.artifacts, ...publication.artifacts],
  };
  const stale = await runCases([id], {}, () => Promise.resolve({ ...passed, publication: legacy }));
  expect(stale.rows).toMatchObject([{ failureCode: "publication-receipt-shape" }]);
  const short = { ...publication, runs: publication.runs.slice(1) };
  const missing = await runCases([id], {}, () =>
    Promise.resolve({ ...passed, publication: short }),
  );
  expect(missing.rows).toMatchObject([{ failureCode: "publication-receipt-shape" }]);
});

it("reports a skipped host whose cleanup failed as a failure", async () => {
  const skipped = (cleanup: () => void): Promise<unknown> =>
    withCaseCleanup(
      Promise.resolve().then(() => {
        check(false, "workbench-memory-skip-host-unsupported");
      }),
      () => Promise.resolve().then(cleanup),
    );
  const clean = await runCases(["LAB-0412"], {}, () => skipped(() => undefined));
  expect(clean.rows.map((row) => row.status)).toEqual(clean.rows.map(() => "skipped"));
  const leftover = await runCases(["LAB-0412"], {}, () =>
    skipped(() => {
      check(false, "desktop-process-leftover");
    }),
  );
  expect(leftover.rows.map((row) => row.status)).toEqual(leftover.rows.map(() => "failed"));
  expect(leftover.passed).toBe(false);
});

it("keeps the custom agent case red unless both real selections reached its proof", async () => {
  const selected = ["LAB-0438"];
  const complete = await runCases(selected, {}, () =>
    Promise.resolve({ ...passed, agentSelections: 2 }),
  );
  expect(complete.passed).toBe(true);
  expect(complete.rows).toHaveLength(2);
  const missing = await runCases(selected, {}, () =>
    Promise.resolve({ ...passed, agentSelections: 1 }),
  );
  expect(missing.passed).toBe(false);
  expect(missing.rows.map(({ failureCode }) => failureCode)).toEqual([
    "custom-agent-selection-count",
    "custom-agent-selection-count",
  ]);
});

it("keeps Retry qualification red when the native successor proof duplicates or omits evidence", async () => {
  const selected = ["LAB-0005"];
  const proof = {
    ...passed,
    retryRequests: 2,
    acceptedSuccessors: 1,
    retryConflicts: 1,
    nativeLeases: 1,
    terminalSuccesses: 1,
    fileEffects: 1,
  };
  const complete = await runCases(selected, {}, () => Promise.resolve(proof));
  expect(complete.passed).toBe(true);
  for (const invalid of [{ acceptedSuccessors: 2 }, { retryConflicts: 0 }, { fileEffects: 0 }]) {
    const refused = await runCases(selected, {}, () => Promise.resolve({ ...proof, ...invalid }));
    expect(refused.passed).toBe(false);
    expect(refused.rows.map(({ failureCode }) => failureCode)).toEqual([
      "workbench-retry-race-evidence",
      "workbench-retry-race-evidence",
    ]);
  }
});

it("keeps approval qualification red when a decision or reconnect witness is missing", async () => {
  const selected = ["LAB-0004"];
  const approvalReconnect = {
    decisions: 2,
    approved: 1,
    denied: 1,
    changedFiles: 1,
    reconnected: true,
  };
  const complete = await runCases(selected, {}, () =>
    Promise.resolve({ ...passed, approvalReconnect }),
  );
  expect(complete.passed).toBe(true);
  for (const invalid of [{ denied: 0 }, { changedFiles: 2 }, { reconnected: false }]) {
    const refused = await runCases(selected, {}, () =>
      Promise.resolve({
        ...passed,
        approvalReconnect: { ...approvalReconnect, ...invalid },
      }),
    );
    expect(refused.passed).toBe(false);
    expect(refused.rows.map(({ failureCode }) => failureCode)).toEqual([
      "workbench-approval-reconnect-evidence",
      "workbench-approval-reconnect-evidence",
    ]);
  }
});

it("keeps deferred qualification outside the first package but admits already proven and known-red cases", () => {
  validateReleaseSelection(["LAB-0004", "LAB-0005", "LAB-0052", "LAB-0427"]);
  expect(() => {
    validateReleaseSelection(["LAB-0004", "LAB-0412"]);
  }).toThrow("release-case-deferred-to-package-2");
  expect(() => {
    validateReleaseSelection(["LAB-0388"]);
  }).toThrow("release-case-deferred-to-package-2");
  expect(() => {
    validateInputs({ case: ["LAB-0412"] }, { release: true });
  }).toThrow("release-case-deferred-to-package-2");
  expect(() => {
    validateInputs({}, { release: true });
  }).toThrow("invalid-selection");
});

const officialMemoryReferenceIntegrity =
  "sha512-LDZkT6agAK+tbj5VeJpYq6WgWmxzlrqSH/JCxXNzsMchEWYQgn8Ec9tn/KxKmmckTWHSSAG/Kpqubg6ZpKnZnA==";
const officialMemoryCandidateIntegrity =
  "sha512-lq4CkY1yUsXItzpRmDYkaWX5NIJZob+3/VUSXy2CEQdwxb2vzAikfBJBDVxpxcmBwrd+4WwUkmCzNkOExFP9lw==";
const memoryReceiptOptions = {
  artifact: { bin: "candidate", productVersion: "1.7.1", from: "npm" },
  previousArtifact: { bin: "reference", productVersion: "1.7.0", from: "npm" },
  artifactIntegrity: officialMemoryCandidateIntegrity,
  previousArtifactIntegrity: officialMemoryReferenceIntegrity,
};

it("LAB-0033 keeps a missing grounded answer distinct and preserves the timeout cause", async () => {
  const { classifySourceTimeout } =
    (await import("../../../../scripts/testing/release-lab/files/source-limit.mjs")) as unknown as {
      classifySourceTimeout: (
        route: string | undefined,
        observations: readonly { chat: boolean; found: readonly boolean[] }[],
        error: Error,
      ) => never;
    };
  expect(cases().find(({ id }) => id === "LAB-0033")).toMatchObject({
    driver: "files-source-limit",
    model: "local-profile",
    ui: true,
  });
  const grounded = "/api/chats/messages/grounded";
  const cause = new Error("Synthetic underlying browser timeout");
  const failures = [
    [undefined, [], "files-source-limit-send-not-dispatched"],
    ["/api/desktop/chat/stream", [], "files-source-limit-grounding-route"],
    [grounded, [], "files-source-limit-model-not-reached"],
    [grounded, [{ chat: false, found: [true, false] }], "files-source-limit-model-not-reached"],
    [grounded, [{ chat: true, found: [false, false] }], "files-source-limit-model-witness-absent"],
    [grounded, [{ chat: true, found: [true, true] }], "files-source-limit-model-sources"],
    [grounded, [{ chat: true, found: [true, false] }], "files-source-limit-answer-still-waiting"],
  ] as const;
  for (const [path, observations, code] of failures) {
    const result = await Promise.resolve()
      .then(() => classifySourceTimeout(path, observations, cause))
      .catch((failure: unknown) => failure);
    expect(failureCode(result)).toBe(code);
    expect(result).toHaveProperty("cause", cause);
  }
});

it("LAB-0033 keeps unexpected Send failures ahead of a missing response", async () => {
  const { sourceSendTimeout } =
    (await import("../../../../scripts/testing/release-lab/files/source-limit.mjs")) as unknown as {
      sourceSendTimeout: (...witnesses: PromiseSettledResult<unknown>[]) => unknown;
    };
  const finished = { status: "fulfilled", value: null } as const;
  const timeout = Object.assign(new Error("synthetic response wait"), { name: "TimeoutError" });
  const unexpected = new Error("synthetic locator failure");
  const late = { status: "rejected", reason: timeout } as const;
  const broken = { status: "rejected", reason: unexpected } as const;
  expect(sourceSendTimeout(late, finished, finished)).toBe(timeout);
  expect(sourceSendTimeout(late, late, finished)).toMatchObject({ errors: [timeout, timeout] });
  for (const observations of [
    [late, broken, finished],
    [late, finished, broken],
  ]) {
    const failed = await Promise.resolve()
      .then(() => sourceSendTimeout(...observations))
      .catch((cause: unknown) => cause);
    expect(failureCode(failed)).toBe("files-source-limit-send-observation");
    expect(failed).toHaveProperty("cause.errors", [timeout, unexpected]);
  }
  expect(() => sourceSendTimeout(finished, late, finished)).toThrow(
    "files-source-limit-send-observation",
  );
});

it("LAB-0033 reports only closed Send gesture outcomes alongside a missing dispatch", async () => {
  const { assertSourceSendGesture, sourceSendDisposition } =
    (await import("../../../../scripts/testing/release-lab/files/source-limit.mjs")) as unknown as {
      assertSourceSendGesture: (gesture: object) => void;
      sourceSendDisposition: (
        keypress: PromiseSettledResult<void>,
        observation: object | null,
      ) => object;
    };
  const observation = {
    focusedComposer: true,
    trustedEnter: 1,
    handledEnter: 1,
  };
  const finished = { status: "fulfilled", value: undefined } as const;
  const privateMessage = "Synthetic private input";
  expect(sourceSendDisposition(finished, { ...observation, unexpected: privateMessage })).toEqual({
    keypress: "completed",
    observation,
  });
  expect(
    sourceSendDisposition(
      { status: "rejected", reason: { name: "TimeoutError", message: privateMessage } },
      { ...observation, trustedEnter: privateMessage, handledEnter: 0 },
    ),
  ).toEqual({
    keypress: "timed-out",
    observation: { ...observation, trustedEnter: null, handledEnter: 0 },
  });
  expect(
    sourceSendDisposition({ status: "rejected", reason: new Error(privateMessage) }, null),
  ).toEqual({ keypress: "failed", observation: null });
  assertSourceSendGesture(sourceSendDisposition(finished, observation));
  for (const invalid of [{ focusedComposer: false }, { trustedEnter: 0 }, { handledEnter: 0 }]) {
    expect(() => {
      assertSourceSendGesture(sourceSendDisposition(finished, { ...observation, ...invalid }));
    }).toThrow("files-source-limit-send-gesture");
  }
});

it("LAB-0425 rejects a grounded speech receipt that keeps the citation marker", async () => {
  const speechPreparation = [
    { grounded: false, strippedGroupCount: 0, keptGroupCount: 2 },
    { grounded: true, strippedGroupCount: 1, keptGroupCount: 1 },
  ];
  const accepted = await runCases(["LAB-0425"], {}, () =>
    Promise.resolve({ ...passed, speechPreparation }),
  );
  expect(accepted.passed).toBe(true);
  expect(accepted.rows.map(({ theme }) => theme)).toEqual(["light", "dark"]);
  const rejected = await runCases(["LAB-0425"], {}, () =>
    Promise.resolve({ ...passed, speechPreparation: [speechPreparation[0], speechPreparation[0]] }),
  );
  expect(rejected.passed).toBe(false);
  expect(rejected.rows).toHaveLength(2);
  expect(
    rejected.rows.every(({ failureCode }) => failureCode === "speech-preparation-receipt"),
  ).toBe(true);
});

it("LAB-0423 accepts only the verified payload of the selected updater installation", async () => {
  const packagedPayload = "a".repeat(64);
  const digest = "b".repeat(64);
  const proof = {
    ...passed,
    npmPrereleaseUpdate: {
      version: "1.6.0",
      installedFrom: "npm",
      target: "macos-arm64",
      updaterPayloadSha256: packagedPayload,
      stableReleaseId: 1,
      latestMetadataSha256: digest,
      stableArchiveSha256: digest,
      companionReleaseId: 2,
      companionMetadataSha256: digest,
      companionArchiveSha256: digest,
    },
  };
  const options = {
    artifact: { from: "npm", productVersion: "1.6.0" },
    artifactPayloadSha256: packagedPayload,
  };
  const passedProof = await runCases(["LAB-0423"], options, () => Promise.resolve(proof));
  expect(passedProof.passed).toBe(true);
  const rejected = await runCases(["LAB-0423"], { ...options, artifactPayloadSha256: digest }, () =>
    Promise.resolve(proof),
  );
  expect(rejected.passed).toBe(false);
  expect(rejected.rows).toMatchObject([{ failureCode: "npm-prerelease-updater-receipt" }]);
});

it("LAB-0413 rejects a missing archive pair and a reused published asset", async () => {
  const sha256 = "a".repeat(64);
  const asset = (id: number): { id: number; size: number; sha256: string } => ({
    id,
    size: 2,
    sha256,
  });
  const pairs = ["macos-arm64", "macos-x64", "windows-x64"].map((target, index) => ({
    target,
    portable: asset(index * 2 + 1),
    standalone: asset(index * 2 + 2),
  }));
  const captured = {
    id: 1,
    tag: "v1.7.0",
    version: "1.7.0",
    commit: "a".repeat(40),
    matrixSha256: sha256,
    latestMetadataSha256: sha256,
    pinnedMetadataSha256: sha256,
    pairs,
  };
  const accepted = await runCases(["LAB-0413"], {}, () =>
    Promise.resolve({ ...passed, publishedStandalone: captured }),
  );
  expect(accepted.passed).toBe(true);
  for (const [invalidPairs, failureCode] of [
    [pairs.slice(0, 2), "standalone-publication-receipt"],
    [
      pairs.map((pair) => ({ ...pair, standalone: pair.portable })),
      "standalone-publication-receipt-duplicate",
    ],
  ] as const) {
    const invalid = await runCases(["LAB-0413"], {}, () =>
      Promise.resolve({ ...passed, publishedStandalone: { ...captured, pairs: invalidPairs } }),
    );
    expect(invalid.passed).toBe(false);
    expect(invalid.rows).toMatchObject([{ failureCode }]);
  }
});
type MemoryReceipt = Awaited<
  ReturnType<typeof installedWorkbenchMemoryAdmission>
>["memoryAdmission"];
type Trial = MemoryReceipt["reference"]["observations"]["baseline"];

it("LAB-0419 rejects a reused control archive and keeps an unavailable build red", async () => {
  const npmClosure = {
    packageVersion: "1.7.0",
    archiveSha256: "a".repeat(64),
    lockfileSha256: "b".repeat(64),
    archiveRequests: 3,
    controls: { physical: "c".repeat(64), unresolvable: "d".repeat(64) },
    optionalReachability: { project: "omitted", globalOmit: "native", globalInclude: "native" },
  };
  const selected = ["LAB-0419"];
  const valid = await runCases(selected, {}, () => Promise.resolve({ ...passed, npmClosure }));
  expect(valid.passed).toBe(true);
  const sameArchive = await runCases(selected, {}, () =>
    Promise.resolve({
      ...passed,
      npmClosure: {
        ...npmClosure,
        controls: { ...npmClosure.controls, physical: npmClosure.archiveSha256 },
      },
    }),
  );
  expect(sameArchive.passed).toBe(false);
  expect(sameArchive.rows).toMatchObject([{ failureCode: "npm-closure-receipt" }]);
  const retainedProject = await runCases(selected, {}, () =>
    Promise.resolve({
      ...passed,
      npmClosure: {
        ...npmClosure,
        optionalReachability: { ...npmClosure.optionalReachability, project: "native" },
      },
    }),
  );
  expect(retainedProject.rows).toMatchObject([{ failureCode: "npm-closure-optional-receipt" }]);
  const missing = await runCases(selected, {}, () =>
    Promise.resolve().then(() => {
      check(false, "npm-closure-skip-built-product");
    }),
  );
  expect(missing.passed).toBe(false);
  expect(missing.rows).toMatchObject([{ status: "skipped" }]);
});

it("LAB-0419 projects only the expected npm version refusal from the isolated worker", async () => {
  const { projectNpmManagerRefusal } =
    (await import("../../../../scripts/testing/release-lab/publication/integration.mjs")) as unknown as {
      projectNpmManagerRefusal: (stderr: string) => string | undefined;
    };
  const observed =
    "installable-smoke failed: isolated global install failed: npm error ETARGET No matching version found for yauzl@0.0.0-keiko-release-lab-control";
  expect(projectNpmManagerRefusal(observed)).toBe("npm-closure-control-manager-etarget");
  expect(projectNpmManagerRefusal(observed.replace("ETARGET", "ETIMEOUT"))).toBeUndefined();
  expect(projectNpmManagerRefusal(observed.replace("yauzl", "other-package"))).toBeUndefined();
  expect(
    projectNpmManagerRefusal(
      observed.replace("isolated global install failed:", "staging failed:"),
    ),
  ).toBeUndefined();
});

it("LAB-0419 retains the global lane, stage and closed cause without manager output", async () => {
  const { assertNpmClosureGlobal } =
    (await import("../../../../scripts/testing/release-lab/publication/integration.mjs")) as unknown as {
      assertNpmClosureGlobal: (
        result: { status?: number; stderr?: string; timedOut?: boolean },
        lane: "include" | "omit",
      ) => void;
    };
  assertNpmClosureGlobal({ status: 0 }, "omit");
  const result = {
    status: 1,
    stderr:
      "installable-smoke failed: global runtime graph is incomplete: ERR_MODULE_NOT_FOUND /private/witness",
  };
  const observeFailure = (
    input: typeof result & { timedOut?: boolean },
    lane: "include" | "omit",
  ): [string, string | undefined] => {
    try {
      assertNpmClosureGlobal(input, lane);
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      return [error.message, error.cause instanceof Error ? error.cause.message : undefined];
    }
    throw new Error("Expected the global install observation to fail");
  };
  expect(observeFailure(result, "omit")).toEqual([
    "npm-closure-global-omit-runtime-graph",
    "ERR_MODULE_NOT_FOUND",
  ]);
  expect(observeFailure({ ...result, timedOut: true }, "omit")).toEqual([
    "npm-closure-global-omit-deadline",
    undefined,
  ]);
  const optional = { status: 1, stderr: "RELEASE_LAB_GLOBAL npm-closure-optional-native-load\n" };
  expect(observeFailure(optional, "include")).toEqual([
    "npm-closure-global-include-optional",
    "npm-closure-optional-native-load",
  ]);
  expect(observeFailure({ ...optional, stderr: "RELEASE_LAB_GLOBAL fake" }, "include")).toEqual([
    "npm-closure-global-include-worker-exit",
    undefined,
  ]);
});

const GiB = 1024 ** 3;
const customerCapacity = 32 * GiB;
const hostCapacity = 128 * GiB;
type FixtureMemoryWindow = WorkbenchHostWindow & { pressure: "normal" | "warning" };

function memoryReceiptLane(version: "1.7.0" | "1.7.1"): MemoryReceipt["candidate"] {
  const isCandidate = version === "1.7.1";
  const window = (
    available: number,
    pressure: FixtureMemoryWindow["pressure"],
  ): FixtureMemoryWindow => ({
    count: 2,
    pressure,
    hostPhysicalBytes: hostCapacity,
    available: { min: available, max: available },
    osAvailable: { min: available, max: available },
    free: { min: 4 * GiB, max: 4 * GiB },
    ideResident: { min: 3 * GiB, max: 3 * GiB },
  });
  const admission = (host: FixtureMemoryWindow): Trial["admission"] => ({
    reads: 2,
    available: { ...host.available },
    pressureReads: isCandidate ? 2 : 0,
    ...(isCandidate ? { pressure: host.pressure } : {}),
  });
  const completed = (host: FixtureMemoryWindow): Extract<Trial, { state: "succeeded" }> => ({
    state: "succeeded",
    memoryQueued: false,
    host: structuredClone(host),
    admission: admission(host),
    remoteRequests: 1,
    remoteResponses: 1,
  });
  const baseline = completed(window(16 * GiB, "normal"));
  const low = window(Math.floor(customerCapacity * 0.285), "normal");
  const warning = { ...low, pressure: "warning" as const };
  const queued = (
    host: FixtureMemoryWindow,
  ): Extract<Trial, { state: "queued-memory-pressure" }> => ({
    state: "queued-memory-pressure",
    host: structuredClone(host),
    admission: admission(host),
    recovery: { ...structuredClone(baseline), memoryQueued: true },
  });
  return {
    version,
    modelSha256: "b".repeat(64),
    runtime: { origin: "npm-runtime-package", version: "1.1.11" },
    observations: {
      baseline,
      "low-available": isCandidate ? completed(low) : queued(low),
      pressurized: queued(warning),
    },
  };
}

function memoryReceiptFixture(theme?: MemoryReceipt["theme"]): MemoryReceipt {
  if (!theme) throw new Error("expected an installed theme");
  return {
    platform: "darwin",
    arch: "arm64",
    theme,
    hostKind: "simulated-macos",
    physicalBytes: customerCapacity,
    hostPhysicalBytes: hostCapacity,
    simulatedWorkload: { intellij: 2 * GiB, browser: GiB, teams: GiB },
    provider: "remote-litellm-observed-tls",
    reference: memoryReceiptLane("1.7.0"),
    candidate: memoryReceiptLane("1.7.1"),
  };
}

it("refuses a customer memory receipt with a missing reference refusal or a different model", async () => {
  const ids = ["LAB-0412"];
  const valid = await runCases(ids, memoryReceiptOptions, (_, { theme }) =>
    Promise.resolve({ ...passed, memoryAdmission: memoryReceiptFixture(theme) }),
  );
  expect(valid.passed).toBe(true);
  const lostControl = await runCases(ids, memoryReceiptOptions, (_, { theme }) => {
    const proof = memoryReceiptFixture(theme);
    const observations = proof.reference.observations;
    const { host, admission } = observations["low-available"];
    observations["low-available"] = { ...observations.baseline, host, admission };
    return Promise.resolve({ ...passed, memoryAdmission: proof });
  });
  expect(
    lostControl.rows.every(
      ({ failureCode }) => failureCode === "customer-memory-receipt-reference-control",
    ),
  ).toBe(true);
  const wrongSubject = await runCases(ids, memoryReceiptOptions, (_, { theme }) => {
    const proof = memoryReceiptFixture(theme);
    const candidate = { ...proof.candidate, modelSha256: "f".repeat(64) };
    return Promise.resolve({ ...passed, memoryAdmission: { ...proof, candidate } });
  });
  expect(
    wrongSubject.rows.every(
      ({ failureCode }) => failureCode === "customer-memory-receipt-artifacts",
    ),
  ).toBe(true);
});

it.each([
  ["available memory envelope", "workbench-memory-skip-pressure-envelope"],
  ["IDE resident memory", "workbench-memory-skip-intellij-residency"],
  ["recovery pressure", "workbench-memory-skip-baseline-envelope"],
  ["brief queue", "customer-memory-receipt-candidate-outcome"],
  ["reference integrity", "customer-memory-receipt-artifacts"],
  ["candidate integrity", "customer-memory-receipt-artifacts"],
  ["BFF pressure", "customer-memory-receipt-bff-pressure"],
  ["simulated workload", "customer-memory-receipt-workload"],
] as const)("keeps LAB-0412 red for invalid %s evidence", async (fault, failureCode) => {
  const wrongIntegrity = "sha512-" + Buffer.alloc(64).toString("base64");
  const options = {
    ...memoryReceiptOptions,
    artifactIntegrity:
      fault === "candidate integrity" ? wrongIntegrity : officialMemoryCandidateIntegrity,
    previousArtifactIntegrity:
      fault === "reference integrity" ? wrongIntegrity : officialMemoryReferenceIntegrity,
  };
  const checked = await runCases(["LAB-0412"], options, (_, { theme }) => {
    const proof = memoryReceiptFixture(theme);
    const low = proof.candidate.observations["low-available"];
    const pressured = proof.reference.observations.pressurized;
    if (fault === "available memory envelope") {
      low.host.available.max = proof.physicalBytes * 0.5;
      low.host.osAvailable = { ...low.host.available };
    }
    if (fault === "IDE resident memory") low.host.ideResident.min = GiB;
    if (fault === "recovery pressure" && pressured.state === "queued-memory-pressure")
      pressured.recovery.host.pressure = "warning";
    if (fault === "brief queue" && low.state === "succeeded") low.memoryQueued = true;
    if (fault === "BFF pressure") low.admission.pressure = "warning";
    if (fault === "simulated workload" && proof.simulatedWorkload)
      proof.simulatedWorkload.teams = GiB / 2;
    return Promise.resolve({ ...passed, memoryAdmission: proof });
  });
  expect(checked.passed).toBe(false);
  expect(checked.rows.map((row) => row.failureCode)).toEqual([failureCode, failureCode]);
});

it("uses closed diagnostics for malformed private profile input", () => {
  const unloaded = "sensitive-fixture-text";
  expect.assertions(4);
  try {
    parsePrivateLabConfig(`{"mode": ${unloaded}}`, "customer-litellm-profile-json");
  } catch (error) {
    expect(error instanceof Error).toBe(true); // NOSONAR typescript:S5906 -- a failure must not print the value
    if (!(error instanceof Error)) throw error;
    expect(error.message).toBe("customer-litellm-profile-json");
    expect(error.stack).not.toContain(unloaded);
    expect(error.cause).toBeUndefined();
  }
});

it("keeps the measured customer memory failure when scratch cleanup also fails", async () => {
  const result = await runCases(["LAB-0412"], memoryReceiptOptions, (_, { theme }) => {
    const proof = memoryReceiptFixture(theme);
    const observations = proof.candidate.observations;
    const low = observations["low-available"];
    if (low.state !== "succeeded") throw new Error("expected a completed low-memory turn");
    low.memoryQueued = true;
    return withCaseCleanup(
      Promise.resolve().then(() => {
        try {
          check(false, "workbench-memory-admission-still-queued");
        } catch (error) {
          throw Object.assign(error as Error, { memoryAdmission: proof });
        }
      }),
      () => Promise.reject(new Error("synthetic scratch cleanup failure")),
    );
  });
  expect(result.passed).toBe(false);
  for (const row of result.rows)
    expect(row).toMatchObject({
      failureCode: "workbench-memory-admission-still-queued",
      memoryAdmission: { candidate: { version: "1.7.1" } },
    });
});

it.runIf(process.platform === "darwin")(
  "withholds diagnostic bytes from an output directory with extended access entries",
  () => {
    const root = mkdtempSync(join(tmpdir(), "keiko-diagnostic-acl-"));
    const out = join(root, "receipt.json");
    try {
      execFileSync("/bin/chmod", ["+a", "everyone allow list,search", root]);
      expect(statSync(root).mode & 0o777).toBe(0o700);
      const capture = privateFailureCapture();
      capture.record({ id: "LAB-0148" }, new Error("Synthetic private frame diagnostic"));
      expect(capture.write(out)).toBe("withheld");
      expect(existsSync(out + ".errors.json")).toBe(false);
      chmodSync(root, 0o755);
      expect(statSync(root).mode & 0o777).toBe(0o755);
      expect(writeFailureDiagnostics(capture, out)).toBe("withheld");
      expect(existsSync(out + ".diagnostics")).toBe(false);
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  },
);

it.runIf(process.platform !== "win32")(
  "keeps failures private when the receipt directory allows other accounts to read it",
  () => {
    const root = mkdtempSync(join(tmpdir(), "keiko-shared-receipt-"));
    const out = join(root, "receipt.json");
    const capture = privateFailureCapture(["synthetic-private-diagnostic-key"]);
    capture.record(
      { id: "LAB-0076" },
      new Error("Synthetic launch failure", {
        cause: new Error("Underlying cause synthetic-private-diagnostic-key"),
      }),
    );
    try {
      chmodSync(root, 0o755);
      expect(capture.write(out)).toBe("withheld");
      expect(writeFailureDiagnostics(capture, out)).toBe("written");
      const directory = out + ".diagnostics";
      const file = join(directory, "failure.errors.json");
      expect(statSync(directory).mode & 0o777).toBe(0o700);
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(readFileSync(file, "utf8")).toContain("Underlying cause");
      expect(readFileSync(file, "utf8")).not.toContain("synthetic-private-diagnostic-key");
      expect(existsSync(out + ".errors.json")).toBe(false);

      const blocked = join(root, "refused.json");
      const unrelated = join(root, "unrelated");
      mkdirSync(unrelated, { mode: 0o700 });
      symlinkSync(unrelated, blocked + ".diagnostics");
      expect(writeFailureDiagnostics(capture, blocked)).toBe("withheld");
      expect(existsSync(join(unrelated, "failure.errors.json"))).toBe(false);
      expect(
        capture.write(join(unrelated, "failure"), {
          parent: realpathSync.native(unrelated),
          identity: statSync(directory, { bigint: true }),
        }),
      ).toBe("withheld");
      expect(existsSync(join(unrelated, "failure.errors.json"))).toBe(false);
      chmodSync(root, 0o775);
      const writable = join(root, "writable.json");
      expect(writeFailureDiagnostics(capture, writable)).toBe("withheld");
      expect(existsSync(writable + ".diagnostics")).toBe(false);
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  },
);

it("keeps local-profile credentials in memory for every installed model case", async () => {
  const root = mkdtempSync(join(tmpdir(), "keiko-dispatch-profile-"));
  const configPath = join(root, "profile.json");
  const keyName = "KEIKO_MODEL_RELEASE_GOLD_API_KEY";
  const credential = "synthetic-credential-for-dispatch";
  const modelCredentials = {
    [keyName]: credential,
    KEIKO_MODEL_OTHER_API_KEY: "unrelated-fixture",
  };
  const profile = {
    providers: [{ modelId: "release-gold", baseUrl: "http://127.0.0.1:6789/v1" }],
    capabilities: [],
  };
  const ids = cases()
    .filter(({ model }) => model === "local-profile")
    .map(({ id }) => id);
  const visited = new Map<string, number>();
  const snapshots = new Set<string>();
  const secure = { ...passed, modelSha256: "a".repeat(64) };
  try {
    writeFileSync(configPath, JSON.stringify(profile), { flag: "wx", mode: 0o600 });
    const result = await runCases(
      [...ids, "LAB-0148"],
      { configPath, modelCredentials },
      (plan, input) => {
        visited.set(plan.id, (visited.get(plan.id) ?? 0) + 1);
        if (plan.model === "local-profile") {
          expect(input.modelCredentials).toEqual({ [keyName]: credential });
          expect(input.env).toEqual(plan.id === "LAB-0023" ? undefined : { [keyName]: credential });
          const snapshot = input.configPath;
          if (snapshot === undefined || snapshot === configPath)
            throw new Error("Missing isolated profile");
          snapshots.add(snapshot);
          expect(JSON.parse(readFileSync(snapshot, "utf8"))).toEqual(profile);
          writeFileSync(snapshot, '{"productUpdated":"disposable"}');
        } else {
          expect(input.configPath).toBeUndefined();
          expect(input.modelCredentials).toBeUndefined();
          expect(input.env).toBeUndefined();
        }
        return Promise.resolve(secure);
      },
    );
    expect(result.passed).toBe(true);
    expect(ids.every((id) => visited.get(id) === 2)).toBe(true);
    expect(snapshots.size).toBe(ids.length * 2);
    expect(JSON.stringify(result)).not.toContain(credential);
    expect(readFileSync(configPath, "utf8")).toBe(JSON.stringify(profile));
    const absent = await runCases(["LAB-0011"], { configPath }, () => Promise.resolve(secure));
    expect(absent.rows.map(({ failureCode }) => failureCode)).toEqual([
      "lab-proxy-requires-per-model-environment-credentials",
      "lab-proxy-requires-per-model-environment-credentials",
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("keeps archive cases independent and rejects a different native subject or incomplete theme", async () => {
  expect(cases().find(({ id }) => id === "LAB-0141")?.evidenceKind).toBe("archive-contents");
  for (const control of ["same", "changed", "missing"]) {
    const result = await nativeFolderCases(["LAB-0141"], "capture", (plan, { theme }) => {
      expect(plan.evidenceKind).toBe("native-folders");
      expect(plan.ui).toBe(true);
      if (control === "missing" && theme === "dark") return Promise.resolve(null);
      return Promise.resolve({
        ...passed,
        asset: {
          archiveSha256: (control === "changed" && theme === "dark" ? "b" : "a").repeat(64),
        },
        native: { theme, platform: process.platform, arch: process.arch },
      });
    });
    expect(result.rows.map(({ theme }) => theme)).toEqual(["light", "dark"]);
    expect(result.passed).toBe(control === "same");
    if (control === "changed")
      expect(result.rows[1]?.failureCode).toBe("native-folder-custody-changed");
  }
  await expect(
    nativeFolderCases(["LAB-0148"], "capture", () => Promise.resolve(passed)),
  ).rejects.toThrow("invalid-native-folder-selection");
});

it("requires portable staging evidence and emits only the versioned subject fields", async () => {
  const hash = "b".repeat(64);
  const capture = { case: ["LAB-0154"], evidence: "root" };
  expect(() => {
    validateInputs(capture);
  }).not.toThrow();
  expect(() => {
    validateInputs({ ...capture, artifact: "different" });
  }).toThrow("invalid-artifact");
  const proof = {
    ...passed,
    asset: { target: "macos-arm64", version: "1.6.0", archiveSha256: hash, path: "private-body" },
    nativeCopies: 2,
    appleSignature: "ad-hoc",
    currentManifestSha256: hash,
    unsigned: {
      staged: true,
      transport: "captured-release-assets",
      appleSignature: "unsigned",
      candidateSha256: hash,
      candidateManifestSha256: hash,
      metadataVersion: 1,
      notes: "private-body",
    },
  };
  const receipt = await runCases(capture.case, {}, () => Promise.resolve(proof));
  expect(receipt.passed).toBe(true);
  expect(JSON.stringify(receipt)).not.toContain("private-body");
  const incomplete = await runCases(capture.case, {}, () =>
    Promise.resolve({ ...proof, unsigned: undefined }),
  );
  expect(incomplete.rows[0]?.failureCode).toBe("portable-release-incomplete");
});

it("requires both themes and discards private diagnostics and temporary profiles", async () => {
  const paths: string[] = [];
  const result = await runCases(["LAB-0148", "LAB-0383"], {}, ({ ui }, { theme, root }) => {
    paths.push(root);
    if (ui && theme === "dark") throw new Error("synthetic-body");
    return Promise.resolve({ ...passed, log: "synthetic-body" });
  });
  expect(result.passed).toBe(false);
  expect(result.rows.map((row) => row.status)).toEqual(["passed", "failed", "passed"]);
  expect(result.rows[1]?.failureCode).toBe("case-exception");
  expect(new Set(paths).size).toBe(3);
  expect(paths.some((path) => existsSync(path))).toBe(false);
  expect(JSON.stringify(result)).not.toContain("synthetic-body");
});
it("retains a declared lab failure code without exposing runner and model text", async () => {
  const result = await runCases(["LAB-0148"], {}, () => {
    check(false, "desktop-boot-not-restored");
  });
  expect(result.rows.map((row) => row.failureCode)).toEqual([
    "desktop-boot-not-restored",
    "desktop-boot-not-restored",
  ]);
});

it("keeps ordinary diagnostic causes in an owner-private sidecar and redacts before writing", async () => {
  const root = mkdtempSync(join(tmpdir(), "keiko-dispatch-errors-"));
  const out = join(root, "receipt.json");
  const secret = "unshaped fake diagnostic@provider key";
  const lateSecret = "synthetic-browser-handoff-credential";
  const repository = '/isolation/owner\'s "checkout"/repository';
  const quotedLocator = '/isolation/owner\\\'s "checkout"/repository';
  const capture = privateFailureCapture([secret]);
  const missing = new Error("Missing browser frame");
  const lost = new Error("Lost provider reply " + encodeURIComponent(secret));
  const shutdown = new Error("Shutdown failed", { cause: lost });
  const error = new AggregateError([missing, shutdown], "Subject failed " + secret, {
    cause: new Error("Authorization: Bearer " + lateSecret),
  });
  try {
    if (process.platform === "win32") {
      protectWindowsOwnerPrivateFile(root, { securityLogSink: nullSecurityLogSink() });
    }
    capture.record({ command: "cases" }, new Error("Synthetic protected detail " + lateSecret));
    capture.run(() => {
      holdDiagnosticSecret(repository);
      capture.record(
        { id: "LAB-0416" },
        new Error("Missing registered option", {
          cause: new Error("Locator: getByText('" + quotedLocator + "')"),
        }),
      );
    });
    const receipt = await capture.run(() =>
      runCases(["LAB-0148"], { recordFailure: capture.record }, () => {
        holdDiagnosticSecret(lateSecret);
        return Promise.reject(error);
      }),
    );
    expect(receipt.rows.map(({ failureCode }) => failureCode)).toEqual([
      "case-exception",
      "case-exception",
    ]);
    const malformed = new AggregateError([], "Synthetic malformed cause");
    Object.defineProperty(malformed, "message", { value: 17 });
    Object.defineProperty(malformed, "errors", { value: undefined });
    Object.defineProperty(malformed, "cause", {
      get() {
        throw new Error("Synthetic accessor failed");
      },
    });
    let deep = new Error("Synthetic text beyond the depth budget");
    for (let depth = 0; depth < 24; depth++) deep = new Error("Synthetic nested", { cause: deep });
    const malformedResult = await runCases(["LAB-0148"], { recordFailure: capture.record }, () =>
      Promise.reject(malformed),
    );
    expect(malformedResult.rows.map(({ failureCode }) => failureCode)).toEqual([
      "case-exception",
      "case-exception",
    ]);
    capture.record({ command: "cases" }, deep);
    capture.record({ command: "cases" }, new Error("oversized synthetic content ".repeat(1_000)));
    expect(capture.write(out)).toBe("written");
    const sidecar = readFileSync(out + ".errors.json", "utf8");
    for (const value of [secret, encodeURIComponent(secret), lateSecret])
      expect(sidecar).not.toContain(value);
    expect(sidecar).toContain("Missing browser frame");
    expect(sidecar).toContain("Missing registered option");
    expect(sidecar).toContain("Locator: getByText('[REDACTED]')");
    expect(sidecar).toContain("Lost provider reply");
    expect(sidecar).toContain('"stack"');
    expect(sidecar).toContain('"cause"');
    expect(sidecar).toContain('"errors"');
    expect(sidecar).toContain("UnsupportedMembers");
    expect(sidecar).toContain("UnsupportedError");
    expect(sidecar).toContain("TruncatedError");
    expect(sidecar).toContain("[TRUNCATED]");
    expect(sidecar).not.toContain("Synthetic text beyond the depth budget");
    expect(sidecar).not.toContain("oversized synthetic content");
    expect(JSON.stringify(receipt)).not.toContain("Missing browser frame");
    if (process.platform !== "win32")
      expect(statSync(out + ".errors.json").mode & 0o777).toBe(0o600);
    expect(capture.write(out)).toBe("withheld");
    expect(readFileSync(out + ".errors.json", "utf8")).toBe(sidecar);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});
it("fails skipped, missing and unconfirmed negative controls", async () => {
  for (const proof of [
    null,
    { status: "passed" },
    { ...passed, negativeControl: "skipped" },
    { ...passed, status: "skipped" },
  ]) {
    expect((await runCases(["LAB-0148"], {}, () => Promise.resolve(proof))).passed).toBe(false);
  }
  expect((await runCases(["LAB-0148"], {}, () => Promise.resolve(passed))).passed).toBe(true);
  expect((await runCases(["LAB-0011"], {}, () => Promise.resolve(passed))).passed).toBe(false);
});
it("refuses empty, duplicate, unknown and delegated selections before launch", async () => {
  expect(new Set(cases().map((item) => item.id)).size).toBe(cases().length);
  for (const ids of [
    [],
    ["LAB-0148", "LAB-0148"],
    ["LAB-0001"],
    ["LAB-0002"],
    ["LAB-0115"],
    ["LAB-9999"],
  ]) {
    await expect(runCases(ids, {}, () => Promise.resolve(passed))).rejects.toThrow();
  }
});

it("never labels capture replay, native helper or probe evidence as installed candidate results", () => {
  const replay = { case: ["LAB-0003", "LAB-0384"], evidence: "root" };
  const subject = { case: ["LAB-0148"], artifact: "candidate" };
  expect(() => {
    validateInputs(replay);
  }).not.toThrow();
  expect(() => {
    validateInputs(subject);
  }).not.toThrow();
  expect(() => {
    validateInputs({ ...replay, artifact: "unrelated" });
  }).toThrow("invalid-artifact");
  expect(() => {
    validateInputs({ ...replay, case: [...replay.case, ...subject.case] });
  }).toThrow("mixed-evidence");
  for (const extra of [{ evidence: "root" }, { previous: "unrelated" }, { profile: "unrelated" }]) {
    expect(() => {
      validateInputs({ ...subject, ...extra });
    }).toThrow();
  }
  expect(cases().find((row) => row.id === "LAB-0384")?.model).toBe("mock-litellm-twin");
  expect(cases().find((row) => row.id === "LAB-0388")?.evidenceKind).toBe("native-windows-helper");
  expect(cases().find((row) => row.id === "LAB-0130")?.evidenceKind).toMatch(/^component-/u);
  expect(() => {
    validateInputs({ case: ["LAB-0009"], artifact: "candidate", profile: "local" });
  }).toThrow("invalid-previous");
  expect(() => {
    validateInputs({ case: ["LAB-0011"], artifact: "candidate" });
  }).toThrow("invalid-profile");
  expect(() => {
    validateInputs({
      case: ["LAB-0009", "LAB-0011"],
      artifact: "candidate",
      profile: "local",
      previous: "older",
    });
  }).toThrow("mixed-model-profiles");
});

it("withholds diagnostic details when a parent is shared or the output is a pre-existing link", () => {
  const root = mkdtempSync(join(tmpdir(), "keiko-dispatch-private-output-"));
  const shared = join(root, "shared");
  const sharedOutput = join(shared, "receipt.json");
  const out = join(root, "receipt.json");
  const untouched = join(root, "preserve.txt");
  const capture = privateFailureCapture();
  try {
    expect(capture.write(out)).toBe("absent");
    capture.record({ command: "cases" }, new Error("Synthetic diagnostic detail"));
    if (process.platform === "win32") {
      protectWindowsOwnerPrivateFile(root, {
        securityLogSink: nullSecurityLogSink(),
        inheritToChildren: true,
      });
    }
    mkdirSync(shared);
    if (process.platform === "win32") {
      const icacls = join(
        process.env.SystemRoot ?? String.raw`C:\Windows`,
        "System32",
        "icacls.exe",
      );
      execFileSync(icacls, [shared, "/grant:r", "*S-1-5-32-545:(OI)(CI)(RX)"], { stdio: "pipe" });
    } else {
      chmodSync(shared, 0o755);
    }
    writeFileSync(sharedOutput, "body-free receipt");
    expect(capture.write(sharedOutput)).toBe("withheld");
    expect(existsSync(sharedOutput + ".errors.json")).toBe(false);
    expect(readFileSync(sharedOutput, "utf8")).toBe("body-free receipt");

    if (process.platform === "win32") {
      symlinkSync(shared, out + ".errors.json", "junction");
    } else {
      writeFileSync(untouched, "untouched target");
      symlinkSync(untouched, out + ".errors.json");
    }
    expect(capture.write(out)).toBe("withheld");
    expect(readFileSync(process.platform === "win32" ? sharedOutput : untouched, "utf8")).toBe(
      process.platform === "win32" ? "body-free receipt" : "untouched target",
    );
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});
