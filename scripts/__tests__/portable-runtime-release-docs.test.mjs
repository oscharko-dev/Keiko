import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const contractPath = "docs/release/portable-runtime-artifact-contract.md";
const workflowPath = "docs/release/release-publish-workflow.md";
const contract = readFileSync(contractPath, "utf8");
const workflow = readFileSync(workflowPath, "utf8");
const approvals = JSON.parse(readFileSync("portable-runtime-approvals.json", "utf8"));

function embeddedManifest() {
  const section = contract.slice(contract.indexOf("## Manifest Schema Draft"));
  const match = /```json\n([\s\S]*?)\n```/u.exec(section);
  if (match?.[1] === undefined) throw new Error("portable manifest example is missing");
  return JSON.parse(match[1]);
}

function portableAssetsManifestExample() {
  const section = workflow.slice(workflow.indexOf("The portable assets manifest"));
  const match = /```json\n([\s\S]*?)\n```/u.exec(section);
  if (match?.[1] === undefined) throw new Error("portable assets manifest example is missing");
  return JSON.parse(match[1]);
}

describe("portable runtime release documentation", () => {
  it("supplies the patched step runtime for the Windows host build", () => {
    const example = workflow.split("For a later Windows package")[1]?.split("```\n")[0];
    expect(example).toContain("`node.exe`");
    expect(example).toMatch(
      /^node scripts\/build-coding-runtime-npm-package\.mjs windows-x64 \S+ \S+ --prebuilt-native-dir \S+$/mu,
    );
  });

  it("documents the required Windows setup companion operator fields", () => {
    const example = portableAssetsManifestExample();
    const windows = example.artifacts.find((artifact) => artifact.platformTarget === "windows-x64");

    expect(windows).toMatchObject({
      setupPath: "artifacts/windows-x64/keiko-windows-x64-setup.exe",
      setupSha256: expect.stringMatching(/^[a-f0-9]{64}$/u),
      setupSizeBytes: expect.any(Number),
    });
    expect(Number.isSafeInteger(windows.setupSizeBytes)).toBe(true);
    expect(windows.setupSizeBytes).toBeGreaterThan(0);
  });

  it("distinguishes portable manifest v1 from sidecar approval v2", () => {
    const manifest = embeddedManifest();
    const documented = manifest.sidecarRuntimes[0];
    const approved = approvals.sidecarRuntimes[0];

    expect(manifest.schemaVersion).toBe(1);
    expect(manifest.sidecarRuntimes).toHaveLength(1);
    expect(documented).toMatchObject({
      kind: "coding-runtime",
      name: "opencode-compatible",
    });
    expect(documented.approvalSchemaVersion).toBe(2);
    expect(documented.upstream).toEqual(approved.upstream);
    expect(documented.adapterCompatibility).toEqual(approved.adapterCompatibility);
    expect(documented.protocolSchema).toEqual(approved.protocolSchema);
    expect(documented.releaseApproval).toEqual(approved.releaseApproval);
    expect(documented.license).toEqual(approved.license);
    expect(documented.license.sha256).toBe(documented.licenseEvidence.sha256);
    expect(documented.executableTreeAlgorithm).toBe(approved.executableTreeAlgorithm);
    expect(documented.executableTreeSha256).toBe(
      approved.archives[documented.platformTarget].executableTreeSha256,
    );
    expect(documented.signing).toMatchObject({
      shippedExecutableSha256: expect.stringMatching(/^[a-f0-9]{64}$/u),
      shippedExecutableTreeAlgorithm: "keiko-directory-tree-sha256-v1",
      shippedExecutableTreeSha256: expect.stringMatching(/^[a-f0-9]{64}$/u),
    });
  });

  it("removes the fictional sidecar protocol and records raw HTTP/SSE schema provenance", () => {
    const releaseDocs = `${contract}\n${workflow}`;

    expect(releaseDocs).not.toContain("coding-sidecar-v1");
    expect(releaseDocs).toContain("http-sse");
    expect(releaseDocs).toContain("upstream-raw-bytes");
    expect(releaseDocs).toContain(approvals.sidecarRuntimes[0].protocolSchema.sha256);
    expect(releaseDocs).toContain(approvals.sidecarRuntimes[0].upstream.commit);
  });

  it("keeps every embedded OpenCode identity on the approved V2 pin", () => {
    const approved = approvals.sidecarRuntimes[0];
    const declarations = [...contract.matchAll(/"upstream": (\{[\s\S]*?\})/gu)];
    expect(declarations).toHaveLength(2);
    for (const declaration of declarations) {
      expect(JSON.parse(declaration[1])).toEqual(approved.upstream);
    }
    const subscriptions = [...contract.matchAll(/"subscriptionAuth": (\{[\s\S]*?\})/gu)];
    expect(subscriptions).toHaveLength(2);
    for (const subscription of subscriptions) {
      expect(JSON.parse(subscription[1])).toEqual(approved.releaseApproval.subscriptionAuth);
    }
    for (const document of [contract, workflow]) {
      expect(document).toContain(approved.upstream.version);
      expect(document).toContain(approved.upstream.commit);
      expect(document).toContain(approved.protocolSchema.path);
      expect(document).toContain(approved.protocolSchema.sha256);
      expect(document).not.toContain("1.18.30");
      expect(document).not.toContain("packages/sdk/openapi.json");
      expect(document).not.toContain('"adapterVersion": "1"');
    }
  });

  it("distinguishes immutable upstream evidence from signed shipped evidence", () => {
    const documented = embeddedManifest().sidecarRuntimes[0];

    expect(contract).toContain("signed evidence for the executable bytes");
    expect(contract).toContain("remain immutable provenance for the approved upstream release");
    expect(documented.signing.shippedExecutableSha256).not.toBe(documented.executableSha256);
    expect(documented.signing.shippedExecutableTreeSha256).not.toBe(
      documented.executableTreeSha256,
    );
  });

  it("documents closed redistribution and whole-product promotion boundaries", () => {
    const approvedNames = approvals.sidecarRuntimes.map((runtime) => runtime.name);
    const releaseDocs = `${contract}\n${workflow}`;

    expect(approvedNames).not.toContain("codex");
    expect(releaseDocs).toContain("Codex is absent");
    expect(releaseDocs).toContain("redistribution-unapproved");
    expect(releaseDocs).toContain("no global-install fallback");
    expect(releaseDocs).toContain("Whole-product crash-safe promotion");
    expect(releaseDocs).toContain("no independent promotion");
    expect(releaseDocs).toContain("no independent sidecar update, rollback, or downgrade");
  });
});
