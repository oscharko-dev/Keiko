import { readFileSync } from "node:fs";
import { URL } from "node:url";
import { describe, expect, it } from "vitest";
import {
  activityLogNamesGitHubHost,
  checkedLabEvidence,
  labModelEvidence,
  checkedLabGuide,
} from "../testing/github-chat-lab/lab-evidence.mjs";

import { countGitHubTerminals } from "../testing/github-chat-lab/everyday-browser-evidence.mjs";

const REPO = "example-team/synthetic-lab-project";
const PROFILE = "/Users/synthetic/Private QA/browser-profile";
const ENDPOINT = "https://example.test/fixture";
const TOKEN = "synthetic-unprivileged-fixture-token";

const RECEIPTS = [
  {
    operation: "github-lab-seed",
    passed: true,
    fixtureCount: 11,
    accountCount: 2,
    complete: true,
    fixtureDigest: "b".repeat(64),
  },
  { operation: "github-lab-preflight", passed: true, accountCount: 2, fixtureCount: 11 },
  {
    operation: "github-lab-sample",
    passed: true,
    preflightComplete: true,
    fixture: "small",
    state: "open",
    fileCount: 2,
    headDigest: "a".repeat(64),
  },
  {
    operation: "github-lab-read-qualification",
    passed: true,
    preflightComplete: false,
    cases: [{ tool: "github.pull-request", state: "verified", itemCount: 1 }],
    large: { passed: true, nativeStatus: 406, filePageCounts: [20, 20, 20] },
    hiddenContent: [{ tool: "github.content", hiddenCount: 2 }],
    outsideRequests: 0,
  },
  { operation: "github-settings-browser", deployment: "github-com", passed: true },
  {
    operation: "github-pod-browser",
    bindings: 2,
    persisted: true,
    modelNotice: true,
    passed: true,
  },
  {
    operation: "github-reads-browser",
    successfulReads: 13,
    drilldowns: 4,
    openAndReviewQueue: true,
    reviewQueueCount: 0,
    fixturePullRequests: 11,
    fixtureReadChecks: 66,
    labGenerationComplete: false,
    remoteStateUnchanged: true,
    nativeLargeDiffRefused: true,
    hostileReadsBounded: true,
    refusedBeforeScopeAddition: true,
    cardsPersisted: true,
    passed: true,
  },
  {
    operation: "github-everyday-browser",
    fixture: "searches",
    model: "scripted",
    modelDigest: "a".repeat(64),
    passed: true,
    preflightComplete: true,
    cases: [
      { tool: "github.pull-request", fixture: "outside-pod", outsideRequests: 0, passed: true },
    ],
  },
  { revision: "2025-11-25", toolCount: 1, passed: true },
  { passed: false, code: "invalid-probe" },
  {
    operation: "github-reads-browser",
    passed: false,
    reason: "fixture-state-incomplete",
    sourceLine: 30,
  },
];

describe("private GitHub lab receipts", () => {
  it("counts only persisted complete terminals of the expected operation and outcome", () => {
    const meta = { completeness: "complete", loss: "none", outcome: "completed" };
    const op = "github.create-issue";
    const legacy = { ...meta, op: "github.operation.read", operation: "github.pull-request" };
    const lines = [
      { ...meta, op },
      { ...meta, op, outcome: "refused" },
      { ...meta, op, completeness: "unknown" },
      { ...meta, op, loss: "unavailable" },
      { ...meta, op: "github.update-issue" },
      { ...legacy, operation: op },
      { ...legacy, operation: "github.search-code" },
      legacy,
    ]
      .map((row) => JSON.stringify(row))
      .join("\n");
    expect(() => countGitHubTerminals("invalid log record", op, "completed")).toThrow();
    expect(countGitHubTerminals(lines, op, "completed")).toBe(1);
    expect(countGitHubTerminals(lines, op, "refused")).toBe(1);
    expect(countGitHubTerminals(lines, "github.search-code", "completed")).toBe(0);
    expect(countGitHubTerminals(lines, "github.pull-request", "completed")).toBe(1);
  });

  it.each(RECEIPTS)(
    "admits body-free evidence for case %# and rejects private values",
    (receipt) => {
      expect(checkedLabEvidence(receipt, [REPO, PROFILE, ENDPOINT, TOKEN])).toBe(receipt);
      for (const reason of [REPO, PROFILE, ENDPOINT, TOKEN]) {
        expect(() =>
          checkedLabEvidence({ ...receipt, reason }, [REPO, PROFILE, ENDPOINT, TOKEN]),
        ).toThrow("unsafe-lab-evidence");
      }
      expect(() => checkedLabEvidence({ ...receipt, profile: PROFILE })).toThrow(
        "unsafe-lab-evidence",
      );
    },
  );

  it.each([
    ["lab-double", "scripted"],
    ["keiko-gemma4-31b-8bit", "keiko-gemma4-31b-8bit"],
    ["private-model-name", "verified-local"],
    ["scripted", "verified-local"],
  ])("closes the configured model %s before running the browser", (name, label) => {
    expect(labModelEvidence(name, "lab-double")).toEqual({
      model: label,
      modelDigest: expect.stringMatching(/^[0-9a-f]{64}$/u),
    });
  });

  it("rejects configured model names outside the closed evidence vocabulary", () => {
    expect(() => checkedLabEvidence({ model: "private-model", passed: true })).toThrow(
      "unsafe-lab-evidence",
    );
    expect(() => checkedLabEvidence({ model: "verified-local", modelDigest: TOKEN })).toThrow(
      "unsafe-lab-evidence",
    );
  });

  it("refuses an unsafe nested fact even when the receipt describes a passed result", () => {
    expect(() =>
      checkedLabEvidence({
        passed: true,
        cases: [{ tool: "github.pull-request", state: "verified", itemCount: 1, body: TOKEN }],
      }),
    ).toThrow("unsafe-lab-evidence");
  });

  it("retains the selected mode and observed decision counts as body-free evidence", () => {
    const receipt = {
      operation: "github-everyday-browser",
      state: "supervised-coding",
      cases: [{ tool: "github.create-issue", decisionCount: 1, passed: true }],
    };
    expect(checkedLabEvidence(receipt)).toBe(receipt);
    expect(() => checkedLabEvidence({ decisionCount: -1 })).toThrow("unsafe-lab-evidence");
    expect(() => checkedLabEvidence({ decisionCount: TOKEN })).toThrow("unsafe-lab-evidence");
  });
});

describe("destination disclosure in a persisted Activity Log", () => {
  const event = (extra) =>
    JSON.stringify({ op: "github.connection.activity", correlationId: "c", extra });

  it.each([
    ["the web host in a value", event({ target: "https://github.com/settings" })],
    [
      "the API host in a nested value",
      event({ request: { url: ["https://api.github.com/user"] } }),
    ],
    ["the host without a scheme", event({ host: "GitHub.com" })],
    ["the host in a field name", event({ "api.github.com": 1 })],
    ["a line that is no event", "connected to github.com:443"],
  ])("finds %s", (_label, line) => {
    expect(activityLogNamesGitHubHost(`${event({ action: "create" })}\n${line}\n`)).toBe(true);
  });

  it.each([
    ["an ordinary body-free event", event({ action: "create", outcome: "completed" })],
    ["a longer host that only ends like it", event({ host: "notgithub.com" })],
    ["a host that only starts like it", event({ host: "github.community" })],
    ["an empty log", ""],
  ])("does not report %s", (_label, line) => {
    expect(activityLogNamesGitHubHost(`${line}\n`)).toBe(false);
  });
});

describe("tracked GitHub lab guide", () => {
  const guide = readFileSync(
    new URL("../../docs/qa/github-connector-lab.md", import.meta.url),
    "utf8",
  );

  it("uses placeholders instead of private lab identifiers, endpoints or profiles", () => {
    expect(() => checkedLabGuide(guide)).not.toThrow();
    expect(() => checkedLabGuide("Refer to https://docs.github.com/en/rest.")).not.toThrow();
  });

  it.each([
    REPO,
    PROFILE,
    ENDPOINT,
    `https://github.com/${REPO}/pull/3`,
    "https://[::1]:4242",
    "ghp_syntheticfixturecredential",
  ])("rejects a synthetic private value in the guide", (value) =>
    expect(() => checkedLabGuide(`${guide}\n\n${value}\n`)).toThrow("unsafe-lab-guide"),
  );
});
