import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generatedToolCatalogManifest } from "../check-tool-catalog-conformance.mjs";
import { readReceipts } from "../check-coding-issue-journey-evidence.mjs";
import { sha256 } from "../lib/digest.mjs";
import { resolveHostExecutable } from "../lib/host-executable.mjs";
import { buildToolCatalogConsumerReports } from "../qualify-tool-catalog-consumers.mjs";
import {
  buildToolCatalogCloseout,
  validateToolCatalogCloseout,
  CATALOG_CLOSEOUT_CHECKS,
  CATALOG_CLOSEOUT_CONSUMER_PROOF_COUNTS,
  CATALOG_CLOSEOUT_CONSUMERS,
  catalogCloseoutHead,
  qualifiedH1,
  readCatalogCloseoutReceipts,
  requireExternalManifest,
} from "../check-tool-catalog-closeout.mjs";
import { TOOL_CATALOG_QUALIFICATION_PACKAGES } from "../lib/tool-catalog-qualification-observation.mjs";
import { gitFixtureEnv } from "../../tests/support/git-fixture-env.ts";

const roots = [];
const UNAVAILABLE_COMPONENTS = new Set(["cli", "server", "sdk"]);
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixtureComponents(id, consumer) {
  if (!consumer) return null;
  const components = id === "cli-server-sdk" ? [...UNAVAILABLE_COMPONENTS] : [id];
  return components.map((component) => {
    if (id === "managed-opencode")
      return {
        component,
        terminalStatus: "completed",
        settlementCount: 2,
        proof: {
          kind: "managed-search-read",
          searchSettled: true,
          boundedReadSettled: true,
          causalHandoff: true,
        },
        runBinding: {
          correlationId: "run-managed-closeout",
          activityLogSha256: sha256("managed activity log fixture"),
        },
      };
    const unavailable = UNAVAILABLE_COMPONENTS.has(component);
    return {
      component,
      terminalStatus: unavailable ? "unavailable" : "completed",
      settlementCount: unavailable ? 0 : 1,
      proof: { kind: unavailable ? "closed-unavailable" : "single-settlement" },
    };
  });
}

function fixtureRequiredCiBinding(context) {
  return {
    kind: "required-ci",
    repository: context.requiredCiRepository,
    repositoryId: 41,
    pullRequestNumber: context.requiredCiPullRequestNumber,
    headRepository: context.requiredCiHeadRepository,
    headRef: context.requiredCiHeadRef,
    headSha: context.currentHead,
    baseRef: "dev",
    baseSha: context.requiredCiBaseSha,
    requirementsDigest: sha256("effective required checks"),
  };
}

async function fixture() {
  const producer = await generatedToolCatalogManifest();
  const binding = {
    catalogRevision: producer.catalogRevision,
    profile: producer.profile,
    projectionDigest: producer.projectionDigest,
    // Opaque fixture receipt; these are artifact-joining tests, never live binding evidence.
    handlerSetDigest: sha256("unit fixture handler identity"),
  };
  const context = {
    currentHead: "a".repeat(40),
    artifactDigest: sha256("unit fixture package"),
    h1EvidenceRef: "h1-provenance.v1",
    h1EvidenceDigest: sha256("unit fixture H1 receipt"),
    h1Binding: binding,
    requiredCiRepository: "oscharko-dev/Keiko",
    requiredCiPullRequestNumber: 3394,
    requiredCiHeadRepository: "oscharko-dev/Keiko",
    requiredCiHeadRef: "feature/epic-3384",
    requiredCiBaseSha: "b".repeat(40),
    platform: "darwin-arm64",
    runtime: { node: "26.8.1", product: "0.3.17" },
  };
  const root = mkdtempSync(join(tmpdir(), "keiko-catalog-closeout-"));
  roots.push(root);
  const reports = new Map();
  for (const id of CATALOG_CLOSEOUT_CHECKS) {
    const consumer = CATALOG_CLOSEOUT_CONSUMERS.includes(id);
    const report = {
      schemaVersion: 1,
      currentHead: context.currentHead,
      artifactDigest: context.artifactDigest,
      platform: context.platform,
      runtime: context.runtime,
      executionKind:
        id === "managed-opencode"
          ? "real-runtime"
          : consumer
            ? "production-composition"
            : "qualification-gate",
      status: "passed",
      passed: consumer ? CATALOG_CLOSEOUT_CONSUMER_PROOF_COUNTS[id] : 1,
      failed: 0,
      skipped: 0,
      binding: id === "required-ci" ? fixtureRequiredCiBinding(context) : consumer ? binding : null,
      components: fixtureComponents(id, consumer),
      packages: consumer
        ? TOOL_CATALOG_QUALIFICATION_PACKAGES[id].map((name) => ({
            name,
            archiveDigest: sha256(`${name} archive`),
            fileCount: 1,
            filesDigest: sha256(`${name} files`),
          }))
        : null,
    };
    reports.set(id, structuredClone(report));
    writeFileSync(join(root, `${id}.artifact`), JSON.stringify(report));
    writeFileSync(
      join(root, `${id}.receipt.json`),
      JSON.stringify({
        scenarioId: id,
        commitSha: context.currentHead,
        platform: context.platform,
        testStatus: "passed",
      }),
    );
  }
  const receipts = readReceipts(root);
  return {
    context,
    reports,
    receipts,
    root,
    manifest: buildToolCatalogCloseout(context, receipts, reports),
  };
}
function check(f) {
  return validateToolCatalogCloseout(f.manifest, f.context, f.receipts, f.reports);
}

describe("exact-head catalog closeout artifact", () => {
  it("refuses untracked source files and tracked edits when claiming a clean head", () => {
    const root = mkdtempSync(join(tmpdir(), "keiko-closeout-clean-"));
    roots.push(root);
    const git = (...args) =>
      execFileSync(resolveHostExecutable("git"), args, {
        env: gitFixtureEnv(),
        cwd: root,
        stdio: "pipe",
      });
    git("init", "--quiet");
    git("config", "user.email", "fixture@example.invalid");
    git("config", "user.name", "Fixture");
    git("config", "commit.gpgsign", "false");
    writeFileSync(join(root, "owner.ts"), "export const bounded = true;\n");
    git("add", ".");
    git("commit", "--quiet", "-m", "fixture");
    const head = catalogCloseoutHead(root);
    expect(head).toMatch(/^[a-f0-9]{40}$/u);
    writeFileSync(join(root, "untracked-schema.ts"), "export const extra = true;\n");
    expect(() => catalogCloseoutHead(root)).toThrow("source checkout is not clean");
    rmSync(join(root, "untracked-schema.ts"));
    writeFileSync(join(root, "owner.ts"), "export const bounded = false;\n");
    expect(() => catalogCloseoutHead(root)).toThrow("source checkout is not clean");
  });
  it("forbids source-tree manifest writes including symlink redirection", async () => {
    const f = await fixture();
    const external = mkdtempSync(join(tmpdir(), "keiko-closeout-output-"));
    roots.push(external);
    expect(() => requireExternalManifest(f.root, join(f.root, "manifest.json"))).toThrow(
      "outside the source checkout",
    );
    symlinkSync(f.root, join(external, "source-link"), "dir");
    expect(() =>
      requireExternalManifest(f.root, join(external, "source-link", "manifest.json")),
    ).toThrow("outside the source checkout");
    expect(() => requireExternalManifest(f.root, join(external, "manifest.json"))).not.toThrow();
  });
  it("parses exactly the artifact bytes that the shared receipt reader hashed", async () => {
    const f = await fixture();
    const snapshot = readCatalogCloseoutReceipts(f.root);
    const bytes = JSON.stringify(snapshot.reports.get("editor"));
    expect(snapshot.receipts.get("editor").digest).toBe(sha256(bytes));
    writeFileSync(
      join(f.root, "editor.artifact"),
      JSON.stringify({ ...snapshot.reports.get("editor"), passed: 2 }),
    );
    expect(readCatalogCloseoutReceipts(f.root)).not.toEqual(snapshot);
    expect(snapshot.reports.get("editor").passed).toBe(1);
  });
  it("retains the managed run binding from the consumer producer through closeout", async () => {
    const f = await fixture();
    const managed = f.reports.get("managed-opencode");
    const runBinding = {
      correlationId: "run-managed-closeout",
      activityLogSha256: sha256("managed activity log fixture"),
    };
    const produced = buildToolCatalogConsumerReports({
      currentHead: f.context.currentHead,
      artifactDigest: f.context.artifactDigest,
      platform: f.context.platform,
      runtime: f.context.runtime,
      observations: new Map([
        [
          "managed-opencode",
          {
            binding: managed.binding,
            observations: [{ ...managed.components[0], binding: managed.binding, runBinding }],
          },
        ],
      ]),
      packageEvidence: new Map([["managed-opencode", managed.packages]]),
    });
    writeFileSync(
      join(f.root, "managed-opencode.artifact"),
      JSON.stringify(produced.get("managed-opencode")),
    );
    const snapshot = readCatalogCloseoutReceipts(f.root);

    expect(buildToolCatalogCloseout(f.context, snapshot.receipts, snapshot.reports)).toMatchObject({
      schemaVersion: 1,
    });
    expect(snapshot.reports.get("managed-opencode").components[0].runBinding).toEqual(runBinding);
  });
  it.each([
    undefined,
    { correlationId: "run-managed", activityLogSha256: "not-a-digest" },
    {
      correlationId: "run-managed",
      activityLogSha256: sha256("managed activity log fixture"),
      rawLog: "private fixture body",
    },
  ])("rejects an invalid managed run binding %#", async (runBinding) => {
    const f = await fixture();
    if (runBinding === undefined) delete f.reports.get("managed-opencode").components[0].runBinding;
    else f.reports.get("managed-opencode").components[0].runBinding = runBinding;
    expect(() => check(f)).toThrow();
  });
  it("preserves a source-only Linux CI check without claiming it tested the local package", async () => {
    const f = await fixture();
    Object.assign(f.reports.get("required-ci"), {
      platform: "linux-x64",
      artifactDigest: null,
      runtime: { node: "26.13.1", product: f.context.runtime.product },
    });
    f.receipts.get("required-ci").platform = "linux-x64";
    const manifest = buildToolCatalogCloseout(f.context, f.receipts, f.reports);
    expect(manifest.checks.find((entry) => entry.id === "required-ci")).toMatchObject({
      platform: "linux-x64",
      artifactDigest: null,
      runtime: { node: "26.13.1" },
    });
    expect(manifest.platform).toBe("darwin-arm64");
  });
  it("preserves the exact required-CI identity in the hashed report and closeout", async () => {
    const f = await fixture();
    const binding = fixtureRequiredCiBinding(f.context);
    expect(f.reports.get("required-ci").binding).toEqual(binding);
    expect(f.manifest.checks.find((entry) => entry.id === "required-ci")).toMatchObject({
      binding,
    });
    expect(check(f)).toEqual(f.manifest);
  });
  it.each([
    { pullRequestNumber: 0 },
    { headSha: "c".repeat(40) },
    { baseSha: "not-a-commit" },
    { requirementsDigest: "not-a-digest" },
    { repository: "not a repository" },
    { privateBody: "fixture body" },
  ])("rejects a malformed required-CI binding %#", async (mutation) => {
    const f = await fixture();
    Object.assign(f.reports.get("required-ci").binding, mutation);
    expect(() => check(f)).toThrow();
  });
  it.each([
    {
      mutation: { repository: "other-org/other-repo" },
      message: "required-ci binding names a different repository",
    },
    {
      mutation: { pullRequestNumber: 4200 },
      message: "required-ci binding names a different pull request",
    },
    {
      mutation: { headRepository: "other-org/other-repo" },
      message: "required-ci binding names a different head repository",
    },
    {
      mutation: { headRef: "feature/other-branch" },
      message: "required-ci binding names a different head ref",
    },
    {
      mutation: { baseSha: "c".repeat(40) },
      message: "required-ci binding names a different base sha",
    },
  ])(
    "rejects a required-CI binding for a different repository, pull request, head repository, head ref, or base sha %#",
    async ({ mutation, message }) => {
      // A well-formed binding.repository/pullRequestNumber/headRepository/headRef/baseSha is not
      // enough: closeout must reject evidence that names a different (but still well-formed)
      // repository, PR, head repository, head ref, or base sha than the one actually being closed
      // out, even though headSha and baseRef still match this checkout.
      const f = await fixture();
      Object.assign(f.reports.get("required-ci").binding, mutation);
      expect(() => check(f)).toThrow(message);
    },
  );
  it("retains reviewed premerge H1 evidence without claiming a future dev merge", async () => {
    const f = await fixture();
    f.context.h1EvidenceRef = "h1-producer-checkpoint.v1";
    const manifest = buildToolCatalogCloseout(f.context, f.receipts, f.reports);
    expect(manifest.h1EvidenceRef).toBe("h1-producer-checkpoint.v1");
    expect(validateToolCatalogCloseout(manifest, f.context, f.receipts, f.reports)).toEqual(
      manifest,
    );
  });
  it("routes a landed provenance artifact through postmerge validation, not checkpoint ancestry", async () => {
    const root = mkdtempSync(join(tmpdir(), "keiko-h1-closeout-phase-"));
    roots.push(root);
    const h1Path = join(root, "h1-provenance.v1.json");
    const h1 = { currentHead: "a".repeat(40), treeDigest: "b".repeat(64) };
    writeFileSync(h1Path, JSON.stringify(h1));
    const visited = [];
    const result = await qualifiedH1(root, h1Path, {
      migrationFailures: async () => {
        visited.push("migration");
        return [];
      },
      handoffFailures: async (_root, pending, options) => {
        visited.push("postmerge");
        expect(pending).toEqual({
          landedDevCommit: h1.currentHead,
          landedTreeDigest: h1.treeDigest,
        });
        expect(options.provenancePath).toBe("h1-provenance.v1.json");
        return [];
      },
      checkpointFailures: async () => {
        throw new Error("postmerge provenance must not use checkpoint ancestry");
      },
    });
    expect(result).toEqual({ h1, evidenceRef: "h1-provenance.v1" });
    expect(visited).toEqual(["migration", "postmerge"]);
  });
  it("routes producer evidence through checkpoint validation and aggregates every failure", async () => {
    const root = mkdtempSync(join(tmpdir(), "keiko-h1-closeout-checkpoint-"));
    roots.push(root);
    const h1Path = join(root, "h1-producer-checkpoint.v1.json");
    writeFileSync(h1Path, JSON.stringify({ sourceHead: "a".repeat(40) }));
    const visited = [];
    await expect(
      qualifiedH1(root, h1Path, {
        migrationFailures: async () => {
          visited.push("migration");
          return ["migration failure"];
        },
        handoffFailures: async () => {
          throw new Error("producer evidence must not use postmerge validation");
        },
        checkpointFailures: async (_root, options) => {
          visited.push("checkpoint");
          expect(options.checkpointPath).toBe("h1-producer-checkpoint.v1.json");
          return ["checkpoint failure"];
        },
      }),
    ).rejects.toThrow("H1 handoff or migration qualification failed");
    expect(visited).toEqual(["migration", "checkpoint"]);
  });
  it("rejects unknown H1 evidence stages", async () => {
    const f = await fixture();
    f.context.h1EvidenceRef = "narrated-h1-ready";
    expect(() => buildToolCatalogCloseout(f.context, f.receipts, f.reports)).toThrow(
      "invalid H1 evidence reference",
    );
  });
  it("rejects an invalid expected required-CI base sha in the closeout context", async () => {
    const f = await fixture();
    f.context.requiredCiBaseSha = "not-a-commit";
    expect(() => buildToolCatalogCloseout(f.context, f.receipts, f.reports)).toThrow(
      "invalid expected required-CI base sha",
    );
  });
  it("rejects a non-numeric expected required-CI pull request number in the closeout context", async () => {
    // Mirrors what the CLI's --pull-request coercion produces for a non-numeric argument
    // (Number("not-a-number") is NaN): validateContext is the single source of truth for the
    // range check, so this must fail here rather than in a separate CLI-side helper.
    const f = await fixture();
    f.context.requiredCiPullRequestNumber = Number("not-a-number");
    expect(() => buildToolCatalogCloseout(f.context, f.receipts, f.reports)).toThrow(
      "invalid expected required-CI pull request number",
    );
  });
  it("joins the real producer identity with byte-hashed receipt artifacts", async () => {
    const f = await fixture();
    expect(check(f)).toEqual(f.manifest);
    expect(f.manifest.checks.find((entry) => entry.id === "managed-opencode").receiptDigest).toBe(
      f.receipts.get("managed-opencode").digest,
    );
    expect(JSON.stringify(f.manifest)).not.toContain(f.root);
  });
  it.each(["currentHead", "artifactDigest", "platform", "runtime"])(
    "rejects a report with stale %s",
    async (field) => {
      const f = await fixture();
      f.reports.get("editor")[field] = "stale";
      expect(() => check(f)).toThrow(`editor has stale ${field}`);
    },
  );
  it.each(["skipped", "failed", "unreachable"])("rejects a %s receipt", async (status) => {
    const f = await fixture();
    f.receipts.get("editor").testStatus = status;
    expect(() => check(f)).toThrow("editor receipt did not pass");
  });
  it("rejects missing mandatory consumer proof", async () => {
    const f = await fixture();
    f.receipts.delete("read-only-child");
    expect(() => check(f)).toThrow("read-only-child has no receipt");
  });
  it.each(["scripted", "mocked", "production-composition"])(
    "refuses %s as real OpenCode proof",
    async (kind) => {
      const f = await fixture();
      f.reports.get("managed-opencode").executionKind = kind;
      expect(() => check(f)).toThrow("managed-opencode is not production qualification evidence");
    },
  );
  it("rejects partial, skipped or empty consumer tests", async () => {
    for (const mutation of [{ failed: 1 }, { skipped: 1 }, { passed: 0 }]) {
      const f = await fixture();
      Object.assign(f.reports.get("editor"), mutation);
      expect(() => check(f)).toThrow();
    }
  });
  it("rejects a grouped consumer report that omits a production component", async () => {
    const f = await fixture();
    f.reports.get("cli-server-sdk").passed = 2;
    expect(() => check(f)).toThrow("cli-server-sdk has incomplete executed proof");
  });
  it("rejects an H1 handler binding that differs from actual consumer evidence", async () => {
    const f = await fixture();
    f.context.h1Binding = { ...f.context.h1Binding, handlerSetDigest: "b".repeat(64) };
    expect(() => check(f)).toThrow("H1 and managed consumer identities differ");
  });
  it("rejects a byte-modified receipt artifact even when the report still passes", async () => {
    const f = await fixture();
    writeFileSync(
      join(f.root, "editor.artifact"),
      JSON.stringify(f.reports.get("editor"), null, 2),
    );
    f.receipts = readReceipts(f.root);
    expect(() => check(f)).toThrow("manifest differs from current qualified evidence");
  });
  it("rejects foreign receipt heads and incomplete body-free schemas", async () => {
    const f = await fixture();
    f.receipts.get("editor").commitSha = "b".repeat(40);
    expect(() => check(f)).toThrow("editor receipt has stale head");
    f.receipts.get("editor").commitSha = f.context.currentHead;
    f.reports.get("editor").privatePrompt = "private fixture body";
    expect(() => check(f)).toThrow("unexpected evidence fields");
  });
  it("rejects manifest field injection, migration residue and omitted checks", async () => {
    for (const mutation of [
      { privateRoot: "/private/fixture" },
      { migrationCount: 1 },
      { checks: [] },
    ]) {
      const f = await fixture();
      Object.assign(f.manifest, mutation);
      expect(() => check(f)).toThrow();
    }
  });
});
