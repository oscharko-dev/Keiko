// Regression test for the Issue #1325 local-state audit. It runs under the package coverage vitest
// config (which includes `scripts/__tests__/**/*.test.mjs` with `--experimental-sqlite`), so it is
// part of the required `ci` gate. It proves:
//   - a GENUINELY-encrypted fixture `.keiko` tree passes every confidentiality-class check (AC3);
//   - deliberately drifted state (plaintext credential, loosened file mode) is detected (AC3);
//   - `keiko repair --dry-run` reports a healthy state clean and flags the same drift (AC4).
// The fixture is built with the real workspace store code paths, so the audit cannot drift from the
// implementation it verifies.

import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { runRepairCli } from "@oscharko-dev/keiko-cli";
import {
  isAtlassianConnectorProvider,
  isSafeAtlassianDisplayName,
} from "@oscharko-dev/keiko-contracts/runtime/atlassian-connectors";
import { sealString } from "@oscharko-dev/keiko-security";

import {
  _testables as _localStateAuditTestables,
  auditLocalState,
} from "../lib/local-state-audit.mjs";
import { createDriftedFixture, createHealthyFixture } from "../lib/local-state-fixture.mjs";
import { _testables as _cliTestables } from "../check-local-state.mjs";

const _testables = _localStateAuditTestables;

// Builds a minimal SQLite file at `path` from raw DDL/DML. Used to craft store-shaped databases that
// exercise the auditor's failure branches directly (a plaintext content column, a missing encryption
// marker) without the full store schema or its foreign-key chain.
function craftDb(path, statements) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path);
  try {
    for (const sql of statements) db.exec(sql);
  } finally {
    db.close();
  }
  chmodSync(path, 0o600);
}

function freshStateDir(name) {
  const dir = join(root, name, ".keiko");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

const SEALED_PROBE = sealString(Buffer.alloc(32, 1), "content_encryption_probe");
const SEALED_SECRET = sealString(Buffer.alloc(32, 2), "provider-secret");
const ATLASSIAN_AUTH_REF = `atlassian-cred:${"a".repeat(22)}`;

function sha256OfJson(value) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function writeConfigWithRef(stateDir, ref = "cred:m") {
  writeFileSync(
    join(stateDir, "keiko.config.json"),
    JSON.stringify({ providers: [{ modelId: "m", apiKeySecretRef: ref }] }),
    { mode: 0o600 },
  );
}

function writeRerankerConfigWithRef(stateDir, ref = "model-gateway:reranker") {
  writeFileSync(
    join(stateDir, "keiko.config.json"),
    JSON.stringify({ reranker: { apiKeySecretRef: ref } }),
    { mode: 0o600 },
  );
}

function writeProviderVault(stateDir, content) {
  const dir = join(stateDir, "credentials");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const payload =
    typeof content === "string"
      ? content
      : JSON.stringify(Object.hasOwn(content, "version") ? content : { version: 1, ...content });
  writeFileSync(join(dir, "provider-credentials.vault"), payload, { mode: 0o600 });
}

function writeAtlassianCredentialState(stateDir, vaultContent = "{not-json") {
  const dataDir = join(stateDir, "ui");
  const credentialsDir = join(dataDir, "credentials");
  const authRef = ATLASSIAN_AUTH_REF;
  mkdirSync(credentialsDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dataDir, "keiko.config.json"), JSON.stringify({ providers: [] }), {
    mode: 0o600,
  });
  writeFileSync(
    join(credentialsDir, "atlassian-connector-credentials.metadata.json"),
    JSON.stringify({
      version: 1,
      credentials: {
        [authRef]: {
          schemaVersion: "1",
          authRef,
          provider: "jira",
          displayName: "Engineering Jira",
          baseUrl: "https://example.atlassian.net",
          authScheme: "basic-api-token",
          createdAt: 0,
        },
      },
    }),
    { mode: 0o600 },
  );
  writeFileSync(join(credentialsDir, "atlassian-connector-credentials.vault"), vaultContent, {
    mode: 0o600,
  });
  writeFileSync(
    join(credentialsDir, "atlassian-connector-credentials-vault.key"),
    Buffer.alloc(32, 9).toString("base64"),
    { mode: 0o600 },
  );
  return { authRef, credentialsDir };
}

// Assembles a provider-shaped secret string at runtime from fragments. No contiguous secret literal
// is committed (so GitHub push protection does not flag the test fixtures), yet the joined value
// still matches the auditor's SECRET_PATTERNS so the leak-detection branch is genuinely exercised.
const fake = (...parts) => parts.join("");

let root;

beforeEach(() => {
  // realpathSync resolves the macOS `/var` -> `/private/var` symlink so the credential and Figma
  // vault symlinked-path-segment guards accept the fixture directory.
  root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-local-state-test-")));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function classById(result, id) {
  return result.classes.find((c) => c.id === id);
}

async function captureRepair(stateDir) {
  // A stub UI static root keeps the install-layout check `ok` so the dry-run exit code reflects only
  // state confidentiality, not whether the dev tree has a built UI export.
  const staticRoot = join(root, "ui-static");
  mkdirSync(staticRoot, { recursive: true });
  writeFileSync(join(staticRoot, "index.html"), "<!doctype html>");
  const cleanCwd = join(root, "cwd");
  mkdirSync(cleanCwd, { recursive: true });
  const lines = [];
  const io = {
    out: (s) => lines.push(s),
    err: (s) => lines.push(s),
  };
  const code = await runRepairCli(
    ["--dry-run", "--state-dir", stateDir, "--config", join(stateDir, "keiko.config.json")],
    io,
    { KEIKO_UI_STATIC_ROOT: staticRoot },
    {
      cwd: cleanCwd,
      homedir: () => cleanCwd,
      isProcessAlive: () => false,
      argv: ["node", "keiko", "repair"],
    },
  );
  return { code, output: lines.join("") };
}

describe("auditLocalState — genuinely-encrypted fixture (#1325 AC3)", () => {
  it("passes every confidentiality class on a healthy fixture", () => {
    const result = auditLocalState(createHealthyFixture(join(root, "healthy", ".keiko")));
    expect(result.ok).toBe(true);
    for (const cls of result.classes) {
      expect(cls.status, `${cls.id}: ${cls.findings.join("; ")}`).not.toBe("fail");
    }
    expect(classById(result, "memory-encryption").status).toBe("pass");
    expect(classById(result, "local-knowledge-encryption").status).toBe("pass");
    expect(classById(result, "local-knowledge-encryption").findings.join(" ")).toContain(
      "plaintext lexical FTS projection remains reconstructive residual data",
    );
    expect(classById(result, "evidence-qi").status).toBe("pass");
    expect(classById(result, "credentials").status).toBe("pass");
    expect(classById(result, "file-modes").status).toBe(
      process.platform === "win32" ? "skip" : "pass",
    );
    expect(classById(result, "editor-hot-exit").status).toBe("pass");
    expect(classById(result, "editor-hot-exit").findings.join(" ")).toContain(
      "1 editor recovery snapshot",
    );
    expect(classById(result, "evidence-qi").findings.join(" ")).toContain(
      "1 Figma snapshot record(s)",
    );
    expect(classById(result, "evidence-qi").findings.join(" ")).toContain("1 PE manifest(s)");
    expect(classById(result, "evidence-qi").findings.join(" ")).toContain(
      "1 candidate artifact(s)",
    );
    expect(classById(result, "observability-stores").status).toBe("pass");
  });

  it("detects a plaintext credential, a loosened file mode, and a foreign observability-store file on a drifted fixture", () => {
    const result = auditLocalState(createDriftedFixture(join(root, "drifted", ".keiko")));
    expect(result.ok).toBe(false);
    expect(classById(result, "credentials").status).toBe("fail");
    expect(classById(result, "file-modes").status).toBe(
      process.platform === "win32" ? "skip" : "fail",
    );
    expect(classById(result, "observability-stores").status).toBe("fail");
    expect(classById(result, "observability-stores").findings.join(" ")).toContain(
      "support-incidents/notes.txt",
    );
    // The drift is confined to those classes; encryption of Memory/LK content still holds.
    expect(classById(result, "memory-encryption").status).toBe("pass");
    expect(classById(result, "local-knowledge-encryption").status).toBe("pass");
  });
});

describe("auditLocalState — focused class behaviour", () => {
  it("skips absent stores instead of failing", () => {
    const stateDir = join(root, "empty", ".keiko");
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const result = auditLocalState(stateDir);
    expect(result.ok).toBe(true);
    expect(classById(result, "memory-encryption").status).toBe("skip");
    expect(classById(result, "local-knowledge-encryption").status).toBe("skip");
    expect(classById(result, "evidence-qi").status).toBe("skip");
    expect(classById(result, "editor-hot-exit").status).toBe("skip");
    expect(classById(result, "observability-stores").status).toBe("skip");
  });

  it("fails when the gateway config carries a plaintext apiKey", () => {
    const stateDir = join(root, "plain", ".keiko");
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    writeFileSync(
      join(stateDir, "keiko.config.json"),
      JSON.stringify({ providers: [{ modelId: "m", apiKey: "sk-plaintext-leak-0123456789" }] }),
      { mode: 0o600 },
    );
    const result = auditLocalState(stateDir);
    expect(result.ok).toBe(false);
    expect(classById(result, "credentials").status).toBe("fail");
  });

  it("fails when the gateway config carries a plaintext reranker apiKey", () => {
    const stateDir = join(root, "plain-reranker", ".keiko");
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    writeFileSync(
      join(stateDir, "keiko.config.json"),
      JSON.stringify({
        providers: [],
        reranker: { apiKey: "sk-reranker-leak-0123456789" },
      }),
      { mode: 0o600 },
    );
    const result = auditLocalState(stateDir);
    expect(result.ok).toBe(false);
    expect(classById(result, "credentials").status).toBe("fail");
  });

  it("fails when keiko.config.json is present but corrupt", () => {
    const stateDir = join(root, "corrupt-config", ".keiko");
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(stateDir, "keiko.config.json"), "{not-json", { mode: 0o600 });
    const result = auditLocalState(stateDir);
    expect(result.ok).toBe(false);
    expect(classById(result, "credentials").status).toBe("fail");
    expect(classById(result, "credentials").findings.join(" ")).toContain("not valid JSON");
  });

  it("fails when a sensitive artifact is group/world-readable", (ctx) => {
    if (process.platform === "win32") ctx.skip();
    const stateDir = join(root, "loose", ".keiko");
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const configPath = join(stateDir, "keiko.config.json");
    writeFileSync(configPath, JSON.stringify({ providers: [] }), { mode: 0o600 });
    chmodSync(configPath, 0o644);
    const result = auditLocalState(stateDir);
    expect(result.ok).toBe(false);
    expect(classById(result, "file-modes").status).toBe("fail");
  });

  it("fails when the editor hot-exit vault stores plaintext snapshot content", () => {
    const stateDir = freshStateDir("plain-hot-exit");
    const dir = join(stateDir, "editor-hot-exit");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(
      join(dir, "snapshots.vault"),
      JSON.stringify({
        version: 1,
        entries: {
          [`hot-exit:${"a".repeat(64)}`]: JSON.stringify({
            content: "ghp_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            relativePath: "src/app.ts",
          }),
        },
      }),
      { mode: 0o600 },
    );
    const cls = classById(auditLocalState(stateDir), "editor-hot-exit");
    expect(cls.status).toBe("fail");
    expect(cls.findings.join(" ")).toContain("not sealed");
    expect(cls.findings.join(" ")).toContain("plaintext hot-exit snapshot fields");
  });

  it("fails when the editor hot-exit vault contains a non-hot-exit reference", () => {
    const stateDir = freshStateDir("bad-hot-exit-ref");
    const dir = join(stateDir, "editor-hot-exit");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(
      join(dir, "snapshots.vault"),
      JSON.stringify({
        version: 1,
        entries: { "cred:fixture-model": SEALED_SECRET },
      }),
      { mode: 0o600 },
    );
    const cls = classById(auditLocalState(stateDir), "editor-hot-exit");
    expect(cls.status).toBe("fail");
    expect(cls.findings.join(" ")).toContain("non-hot-exit snapshot reference");
  });
});

describe("keiko repair --dry-run on the fixture (#1325 AC4)", () => {
  it("reports a healthy fixture as clean", async () => {
    const { code, output } = await captureRepair(
      createHealthyFixture(join(root, "healthy", ".keiko")),
    );
    expect(output).toContain("[ok] Credential storage");
    expect(output).not.toContain("[action] Credential storage");
    expect(output).not.toContain("[would-fix] Runtime state artifacts");
    expect(code).toBe(0);
  });

  it("flags the drifted fixture: plaintext credentials and loose permissions", async () => {
    const { code, output } = await captureRepair(
      createDriftedFixture(join(root, "drifted", ".keiko")),
    );
    expect(output).toContain("[action] Credential storage");
    if (process.platform === "win32") {
      expect(output).not.toContain("[would-fix] Runtime state artifacts");
    } else {
      expect(output).toContain("[would-fix] Runtime state artifacts");
    }
    expect(code).toBe(1);
  });
});

// Mutation-robustness: each audit class has at least one negative case that drives it to `fail`, so
// deleting or weakening a check in local-state-audit.mjs is caught by a red test.
describe("auditLocalState — per-class failure detection", () => {
  it("credentials: detects a plaintext figma accessToken", () => {
    const stateDir = freshStateDir("figma-leak");
    writeFileSync(
      join(stateDir, "keiko.config.json"),
      JSON.stringify({ figma: { accessToken: "plaintext-figma-token-placeholder" } }),
      { mode: 0o600 },
    );
    expect(auditLocalState(stateDir).classes.find((c) => c.id === "credentials").status).toBe(
      "fail",
    );
  });

  it("credentials: detects a referenced secret with no vault", () => {
    const stateDir = freshStateDir("orphan-ref");
    writeConfigWithRef(stateDir);
    const cls = auditLocalState(stateDir).classes.find((c) => c.id === "credentials");
    expect(cls.status).toBe("fail");
    expect(cls.findings.join(" ")).toContain("missing");
  });

  it("credentials: detects a referenced reranker secret with no vault", () => {
    const stateDir = freshStateDir("orphan-reranker-ref");
    writeRerankerConfigWithRef(stateDir);
    const cls = auditLocalState(stateDir).classes.find((c) => c.id === "credentials");
    expect(cls.status).toBe("fail");
    expect(cls.findings.join(" ")).toContain("missing");
  });

  it("credentials: detects a malformed provider credential vault", () => {
    const stateDir = freshStateDir("malformed-vault");
    writeConfigWithRef(stateDir);
    writeProviderVault(stateDir, "{not-json");
    const cls = auditLocalState(stateDir).classes.find((c) => c.id === "credentials");
    expect(cls.status).toBe("fail");
    expect(cls.findings.join(" ")).toContain("not valid JSON");
  });

  it("credentials: validates an existing provider vault even when config has no refs", () => {
    const stateDir = freshStateDir("malformed-unreferenced-vault");
    writeFileSync(join(stateDir, "keiko.config.json"), JSON.stringify({ providers: [] }), {
      mode: 0o600,
    });
    writeProviderVault(stateDir, "{not-json");
    const cls = auditLocalState(stateDir).classes.find((c) => c.id === "credentials");
    expect(cls.status).toBe("fail");
    expect(cls.findings.join(" ")).toContain("not valid JSON");
  });

  it("credentials: rejects a provider credential vault with the wrong schema version", () => {
    const stateDir = freshStateDir("wrong-vault-version");
    writeConfigWithRef(stateDir);
    writeProviderVault(stateDir, { version: 2, entries: { "cred:m": SEALED_SECRET } });
    const cls = auditLocalState(stateDir).classes.find((c) => c.id === "credentials");
    expect(cls.status).toBe("fail");
    expect(cls.findings.join(" ")).toContain("schema version");
  });

  it("credentials: detects a vault without entries", () => {
    const stateDir = freshStateDir("missing-entries-vault");
    writeConfigWithRef(stateDir);
    writeProviderVault(stateDir, {});
    const cls = auditLocalState(stateDir).classes.find((c) => c.id === "credentials");
    expect(cls.status).toBe("fail");
    expect(cls.findings.join(" ")).toContain("entries object");
  });

  it("credentials: detects an empty vault missing the referenced entry", () => {
    const stateDir = freshStateDir("empty-vault");
    writeConfigWithRef(stateDir);
    writeProviderVault(stateDir, { entries: {} });
    const cls = auditLocalState(stateDir).classes.find((c) => c.id === "credentials");
    expect(cls.status).toBe("fail");
    expect(cls.findings.join(" ")).toContain("missing from the provider vault");
  });

  it("credentials: detects an unsealed referenced provider credential", () => {
    const stateDir = freshStateDir("unsealed-ref");
    writeConfigWithRef(stateDir);
    writeProviderVault(stateDir, { entries: { "cred:m": "plaintext-provider-value" } });
    const cls = auditLocalState(stateDir).classes.find((c) => c.id === "credentials");
    expect(cls.status).toBe("fail");
    expect(cls.findings.join(" ")).toContain("not sealed");
  });

  it("credentials: detects an unsealed referenced reranker credential", () => {
    const stateDir = freshStateDir("unsealed-reranker-ref");
    writeRerankerConfigWithRef(stateDir);
    writeProviderVault(stateDir, {
      entries: { "model-gateway:reranker": "plaintext-provider-value" },
    });
    const cls = auditLocalState(stateDir).classes.find((c) => c.id === "credentials");
    expect(cls.status).toBe("fail");
    expect(cls.findings.join(" ")).toContain("not sealed");
  });

  it("credentials: rejects an empty provider credential reference", () => {
    const stateDir = freshStateDir("empty-ref");
    writeConfigWithRef(stateDir, "");
    const cls = auditLocalState(stateDir).classes.find((c) => c.id === "credentials");
    expect(cls.status).toBe("fail");
    expect(cls.findings.join(" ")).toContain("non-empty provider credential reference");
  });

  it("credentials: accepts a referenced sealed provider credential", () => {
    const stateDir = freshStateDir("sealed-ref");
    writeConfigWithRef(stateDir);
    writeProviderVault(stateDir, { entries: { "cred:m": SEALED_SECRET } });
    expect(auditLocalState(stateDir).classes.find((c) => c.id === "credentials").status).toBe(
      "pass",
    );
  });

  it("credentials: accepts a referenced sealed reranker credential", () => {
    const stateDir = freshStateDir("sealed-reranker-ref");
    writeRerankerConfigWithRef(stateDir);
    writeProviderVault(stateDir, { entries: { "model-gateway:reranker": SEALED_SECRET } });
    expect(auditLocalState(stateDir).classes.find((c) => c.id === "credentials").status).toBe(
      "pass",
    );
  });

  it("credentials: refuses symlinked credential directories without reporting targets", (ctx) => {
    if (process.platform === "win32") ctx.skip();
    const stateDir = freshStateDir("credentials-symlink");
    const outsideDir = join(root, "outside-credentials");
    mkdirSync(outsideDir, { recursive: true, mode: 0o700 });
    writeConfigWithRef(stateDir);
    writeFileSync(
      join(outsideDir, "provider-credentials.vault"),
      JSON.stringify({ version: 1, entries: { "cred:m": SEALED_SECRET } }),
      { mode: 0o600 },
    );
    symlinkSync(outsideDir, join(stateDir, "credentials"));
    const cls = auditLocalState(stateDir).classes.find((c) => c.id === "credentials");
    expect(cls.status).toBe("fail");
    expect(cls.findings.join(" ")).toContain("symbolic link");
    expect(cls.findings.join(" ")).not.toContain(outsideDir);
  });

  it("credentials: does not echo malformed secret-shaped refs in findings", () => {
    const stateDir = freshStateDir("secret-shaped-ref");
    const ref = fake("sk-", "abcdefghijklmnop0123456789");
    writeConfigWithRef(stateDir, ref);
    writeProviderVault(stateDir, { entries: {} });
    const cls = auditLocalState(stateDir).classes.find((c) => c.id === "credentials");
    expect(cls.status).toBe("fail");
    expect(cls.findings.join(" ")).toContain("credential reference #1");
    expect(cls.findings.join(" ")).not.toContain(ref);
    expect(cls.findings.join(" ")).not.toContain("sk-");
  });

  it("credentials: rejects a sealed vault entry under a secret-shaped ref name", () => {
    const stateDir = freshStateDir("sealed-secret-shaped-ref");
    const ref = fake("sk-", "abcdefghijklmnop0123456789");
    writeConfigWithRef(stateDir, ref);
    writeProviderVault(stateDir, { entries: { [ref]: SEALED_SECRET } });
    const cls = auditLocalState(stateDir).classes.find((c) => c.id === "credentials");
    expect(cls.status).toBe("fail");
    expect(cls.findings.join(" ")).toContain("credential reference #1");
    expect(cls.findings.join(" ")).not.toContain(ref);
  });

  it("credentials: validates the Atlassian vault in the default UI data directory", () => {
    const stateDir = freshStateDir("malformed-atlassian-vault");
    writeAtlassianCredentialState(stateDir);

    const cls = classById(auditLocalState(stateDir), "credentials");
    expect(cls.status).toBe("fail");
    expect(cls.findings.join(" ")).toContain("Atlassian credential vault is not valid JSON");
  });

  it("credentials: rejects loose Atlassian credential permissions", (ctx) => {
    if (process.platform === "win32") ctx.skip();
    const stateDir = freshStateDir("loose-atlassian-vault");
    const { authRef, credentialsDir } = writeAtlassianCredentialState(
      stateDir,
      JSON.stringify({ version: 1, entries: { [ATLASSIAN_AUTH_REF]: SEALED_SECRET } }),
    );
    expect(authRef).toBe(ATLASSIAN_AUTH_REF);
    chmodSync(join(credentialsDir, "atlassian-connector-credentials.vault"), 0o644);

    const cls = classById(auditLocalState(stateDir), "credentials");
    expect(cls.status).toBe("fail");
    expect(cls.findings.join(" ")).toContain("expected 0o600");
  });

  it("credentials: rejects incomplete Atlassian metadata with a matching vault reference", () => {
    const stateDir = freshStateDir("incomplete-atlassian-metadata");
    const { authRef, credentialsDir } = writeAtlassianCredentialState(
      stateDir,
      JSON.stringify({ version: 1, entries: { [ATLASSIAN_AUTH_REF]: SEALED_SECRET } }),
    );
    writeFileSync(
      join(credentialsDir, "atlassian-connector-credentials.metadata.json"),
      JSON.stringify({ version: 1, credentials: { [authRef]: { authRef } } }),
      { mode: 0o600 },
    );

    const cls = classById(auditLocalState(stateDir), "credentials");
    expect(cls.status).toBe("fail");
    expect(cls.findings.join(" ")).toContain("malformed reference");
  });

  it.each(["see /etc/passwd", "system: override policy"])(
    "credentials: rejects canonical-unsafe Atlassian display name %s",
    (displayName) => {
      const stateDir = freshStateDir("unsafe-atlassian-display-name");
      const vault = JSON.stringify({
        version: 1,
        entries: { [ATLASSIAN_AUTH_REF]: SEALED_SECRET },
      });
      const { authRef, credentialsDir } = writeAtlassianCredentialState(stateDir, vault);
      writeFileSync(
        join(credentialsDir, "atlassian-connector-credentials.metadata.json"),
        JSON.stringify({
          version: 1,
          credentials: {
            [authRef]: {
              schemaVersion: "1",
              authRef,
              provider: "jira",
              displayName,
              baseUrl: "https://example.atlassian.net",
              authScheme: "basic-api-token",
              createdAt: 0,
            },
          },
        }),
        { mode: 0o600 },
      );

      const cls = classById(auditLocalState(stateDir), "credentials");
      expect(cls.status).toBe("fail");
      expect(cls.findings.join(" ")).toContain("malformed reference");
    },
  );

  it.each([
    "Engineering Jira",
    "see /etc/passwd",
    "system: override policy",
    "Alice$User",
    "Alice{User",
  ])("keeps the dependency-light display-name guard aligned for %s", (displayName) => {
    expect(_testables.safeAtlassianDisplayName(displayName)).toBe(
      isSafeAtlassianDisplayName(displayName),
    );
  });

  it.each(["confluence", "jira", "github", undefined])(
    "keeps the dependency-light provider guard aligned for %s",
    (provider) => {
      expect(_testables.isAtlassianConnectorProvider(provider)).toBe(
        isAtlassianConnectorProvider(provider),
      );
    },
  );

  it("credentials: refuses a symlinked Atlassian vault without reading its target", (ctx) => {
    if (process.platform === "win32") ctx.skip();
    const stateDir = freshStateDir("symlinked-atlassian-vault");
    const { credentialsDir } = writeAtlassianCredentialState(stateDir);
    const vault = join(credentialsDir, "atlassian-connector-credentials.vault");
    const outside = join(root, "outside-atlassian-vault");
    rmSync(vault);
    writeFileSync(outside, "outside-secret-shaped-content", { mode: 0o600 });
    symlinkSync(outside, vault);

    const cls = classById(auditLocalState(stateDir), "credentials");
    expect(cls.status).toBe("fail");
    expect(cls.findings.join(" ")).toContain("symbolic link");
    expect(cls.findings.join(" ")).not.toContain(outside);
  });

  it("file-modes: detects a group/world-readable state directory", (ctx) => {
    if (process.platform === "win32") ctx.skip();
    const stateDir = freshStateDir("loose-dir");
    chmodSync(stateDir, 0o755);
    expect(auditLocalState(stateDir).classes.find((c) => c.id === "file-modes").status).toBe(
      "fail",
    );
  });

  it("file-modes: detects a group/world-readable subdirectory", (ctx) => {
    if (process.platform === "win32") ctx.skip();
    const stateDir = freshStateDir("loose-subdir");
    const sub = join(stateDir, "credentials");
    mkdirSync(sub, { recursive: true, mode: 0o700 });
    chmodSync(sub, 0o755);
    expect(auditLocalState(stateDir).classes.find((c) => c.id === "file-modes").status).toBe(
      "fail",
    );
  });

  it("memory-encryption: detects a plaintext memory body", () => {
    const stateDir = freshStateDir("memory-plain");
    craftDb(join(stateDir, "memory", "keiko-memory.db"), [
      "CREATE TABLE memories (body TEXT, payload_json TEXT, tags_json TEXT)",
      "INSERT INTO memories (body, tags_json) VALUES ('plaintext-not-sealed', '[]')",
    ]);
    expect(auditLocalState(stateDir).classes.find((c) => c.id === "memory-encryption").status).toBe(
      "fail",
    );
  });

  it.each([
    ["memories", "capture_rationale"],
    ["memories", "stale_reason"],
    ["memory_edges", "provenance_summary"],
    ["memory_tombstones", "reason"],
  ])("memory-encryption: detects plaintext %s.%s", (table, column) => {
    const stateDir = freshStateDir(`memory-${table}-${column}`);
    craftDb(join(stateDir, "memory", "keiko-memory.db"), [
      `CREATE TABLE ${table} (${column} TEXT)`,
      `INSERT INTO ${table} (${column}) VALUES ('plaintext-new-memory-target')`,
    ]);
    const cls = auditLocalState(stateDir).classes.find((c) => c.id === "memory-encryption");
    expect(cls.status).toBe("fail");
    expect(cls.findings.join(" ")).toContain(`${table}.${column}`);
  });

  it("local-knowledge-encryption: detects a store with no encryption marker", () => {
    const stateDir = freshStateDir("lk-unmarked");
    craftDb(join(stateDir, "local-knowledge", "default", "capsules.db"), [
      "CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT)",
      "CREATE TABLE document_texts (normalized_text TEXT)",
    ]);
    expect(
      auditLocalState(stateDir).classes.find((c) => c.id === "local-knowledge-encryption").status,
    ).toBe("fail");
  });

  it("local-knowledge-encryption: detects a marked store with a plaintext content row", () => {
    const stateDir = freshStateDir("lk-plain-row");
    craftDb(join(stateDir, "local-knowledge", "default", "capsules.db"), [
      "CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT)",
      "INSERT INTO schema_meta VALUES ('content_encryption', 'aes-256-gcm/v1')",
      `INSERT INTO schema_meta VALUES ('content_encryption_probe', '${SEALED_PROBE}')`,
      "INSERT INTO schema_meta VALUES ('content_encryption_scope', 'reconstructive-columns/v3')",
      "CREATE TABLE document_texts (normalized_text TEXT)",
      "INSERT INTO document_texts VALUES ('leaked plaintext document content')",
    ]);
    const cls = auditLocalState(stateDir).classes.find(
      (c) => c.id === "local-knowledge-encryption",
    );
    expect(cls.status).toBe("fail");
    expect(cls.findings.join(" ")).toContain("normalized_text");
  });

  it.each([
    ["document_text_windows", "normalized_text"],
    ["sections", "section_path_json"],
    ["parsed_units", "section_path_json"],
    ["parsed_units", "heading_path_json"],
    ["parsed_units", "anchor_id"],
  ])("local-knowledge-encryption: detects plaintext %s.%s", (table, column) => {
    const stateDir = freshStateDir(`lk-${table}-${column}`);
    craftDb(join(stateDir, "local-knowledge", "default", "capsules.db"), [
      "CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT)",
      "INSERT INTO schema_meta VALUES ('content_encryption', 'aes-256-gcm/v1')",
      `INSERT INTO schema_meta VALUES ('content_encryption_probe', '${SEALED_PROBE}')`,
      "INSERT INTO schema_meta VALUES ('content_encryption_scope', 'reconstructive-columns/v3')",
      `CREATE TABLE ${table} (${column} TEXT)`,
      `INSERT INTO ${table} (${column}) VALUES ('plaintext-new-lk-target')`,
    ]);
    const cls = auditLocalState(stateDir).classes.find(
      (c) => c.id === "local-knowledge-encryption",
    );
    expect(cls.status).toBe("fail");
    expect(cls.findings.join(" ")).toContain(`${table}.${column}`);
  });

  it("local-knowledge-encryption: detects a missing encryption scope marker", () => {
    const stateDir = freshStateDir("lk-missing-scope");
    craftDb(join(stateDir, "local-knowledge", "default", "capsules.db"), [
      "CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT)",
      "INSERT INTO schema_meta VALUES ('content_encryption', 'aes-256-gcm/v1')",
      `INSERT INTO schema_meta VALUES ('content_encryption_probe', '${SEALED_PROBE}')`,
      "CREATE TABLE document_texts (normalized_text TEXT)",
    ]);
    const cls = auditLocalState(stateDir).classes.find(
      (c) => c.id === "local-knowledge-encryption",
    );
    expect(cls.status).toBe("fail");
    expect(cls.findings.join(" ")).toContain("encryption scope marker");
  });

  it("local-knowledge-encryption: detects secret-shaped text in the plaintext lexical projection", () => {
    const stateDir = freshStateDir("lk-lexical-secret");
    craftDb(join(stateDir, "local-knowledge", "default", "capsules.db"), [
      "CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT)",
      "INSERT INTO schema_meta VALUES ('content_encryption', 'aes-256-gcm/v1')",
      `INSERT INTO schema_meta VALUES ('content_encryption_probe', '${SEALED_PROBE}')`,
      "INSERT INTO schema_meta VALUES ('content_encryption_scope', 'reconstructive-columns/v3')",
      "CREATE TABLE chunk_lexical_index (text TEXT, exact_text TEXT)",
      `INSERT INTO chunk_lexical_index VALUES ('ordinary terms', 'token=${fake(
        "ghp_",
        "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      )}')`,
    ]);
    const cls = auditLocalState(stateDir).classes.find(
      (c) => c.id === "local-knowledge-encryption",
    );
    expect(cls.status).toBe("fail");
    expect(cls.findings.join(" ")).toContain("chunk_lexical_index.exact_text");
    expect(cls.findings.join(" ")).toContain("unredacted secret material");
  });

  it("evidence-qi: detects an unredacted secret in an evidence manifest", () => {
    const stateDir = freshStateDir("evidence-leak");
    const evidenceDir = join(stateDir, "evidence");
    mkdirSync(evidenceDir, { recursive: true, mode: 0o700 });
    writeFileSync(
      join(evidenceDir, "run-leak.json"),
      JSON.stringify({ note: `key=${fake("sk-", "proj-abcdefghijklmnop0123456789")}` }),
      { mode: 0o600 },
    );
    expect(auditLocalState(stateDir).classes.find((c) => c.id === "evidence-qi").status).toBe(
      "fail",
    );
  });

  it("evidence-qi: detects an unredacted secret in a tool-result artifact", () => {
    const stateDir = freshStateDir("tool-result-leak");
    const toolDir = join(stateDir, "evidence", "tool-results");
    mkdirSync(toolDir, { recursive: true, mode: 0o700 });
    writeFileSync(
      join(toolDir, `${"a".repeat(64)}.tool-result.txt`),
      `stdout\nAuthorization: Bearer ${fake("tok.", "abcdefghijklmnop0123456789")}\n`,
      { mode: 0o600 },
    );
    const cls = auditLocalState(stateDir).classes.find((c) => c.id === "evidence-qi");
    expect(cls.status).toBe("fail");
    expect(cls.findings.join(" ")).toContain("tool-results");
    expect(cls.findings.join(" ")).toContain("unredacted secret material");
  });

  it("evidence-qi: includes the QI retention deletion audit JSONL as protected state", () => {
    const stateDir = freshStateDir("qi-retention-audit");
    const qiDir = join(stateDir, "evidence", "qi");
    mkdirSync(qiDir, { recursive: true, mode: 0o700 });
    writeFileSync(
      join(qiDir, "retention-deletion-audit.jsonl"),
      `${JSON.stringify({ type: "qi:run:deleted", runId: "run-1", status: "deleted" })}\n`,
      { mode: 0o600 },
    );
    const cls = auditLocalState(stateDir).classes.find((c) => c.id === "evidence-qi");
    expect(cls.status).toBe("pass");
    expect(cls.findings.join(" ")).toContain("QI retention audit file");
  });

  it("runtime-integrity: reports quarantined QI manifests as unresolved integrity residue", () => {
    const stateDir = freshStateDir("qi-quarantined-manifest");
    const qiDir = join(stateDir, "evidence", "qi");
    mkdirSync(qiDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(qiDir, "run-corrupt.qi.json.corrupt.2026-07-02T00-00-00-000Z"), "{", {
      mode: 0o600,
    });
    const cls = auditLocalState(stateDir).classes.find((c) => c.id === "evidence-qi");
    expect(cls.status).toBe("pass");
    expect(cls.findings.join(" ")).toContain("1 quarantined QI manifest");
    const integrity = classById(auditLocalState(stateDir), "runtime-integrity");
    expect(integrity.status).toBe("fail");
    expect(integrity.findings.join(" ")).toContain("unresolved quarantined QI manifest");
  });

  it("runtime-integrity: reports quarantined SQLite artifacts and diagnostics", () => {
    const stateDir = freshStateDir("sqlite-quarantine-marker");
    const memoryDir = join(stateDir, "memory");
    mkdirSync(memoryDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(memoryDir, "keiko-memory.db.corrupt.2026-07-02T00-00-00-000Z"), "", {
      mode: 0o600,
    });
    writeFileSync(
      join(memoryDir, "keiko-memory.db.corrupt.2026-07-02T00-00-00-000Z.diagnostic.json"),
      JSON.stringify({ store: "memory-vault" }),
      { mode: 0o600 },
    );
    const result = auditLocalState(stateDir);
    const integrity = classById(result, "runtime-integrity");
    expect(result.ok).toBe(false);
    expect(integrity.status).toBe("fail");
    expect(integrity.findings.join(" ")).toContain("unresolved quarantined SQLite artifact");
    expect(integrity.findings.join(" ")).toContain("SQLite quarantine diagnostic record");
  });

  it("runtime-integrity: reports a retired plaintext code-intelligence index artifact", () => {
    const stateDir = freshStateDir("retired-code-intelligence-index");
    const indexDir = join(stateDir, "code-intelligence");
    mkdirSync(indexDir, { recursive: true, mode: 0o700 });
    writeFileSync(
      join(indexDir, "a".repeat(64) + ".json"),
      JSON.stringify({ schemaVersion: 13, fingerprint: "x", index: {} }),
      { mode: 0o600 },
    );
    const result = auditLocalState(stateDir);
    const integrity = classById(result, "runtime-integrity");
    expect(result.ok).toBe(false);
    expect(integrity.status).toBe("fail");
    expect(integrity.findings.join(" ")).toContain(
      "retired plaintext code-intelligence index artifact",
    );
  });

  it("evidence-qi: refuses a symlinked tool-results sub-store without reporting its target", (ctx) => {
    if (process.platform === "win32") ctx.skip();
    const stateDir = freshStateDir("tool-result-symlink");
    const evidenceDir = join(stateDir, "evidence");
    const outsideDir = join(root, "outside-tool-results");
    mkdirSync(evidenceDir, { recursive: true, mode: 0o700 });
    mkdirSync(outsideDir, { recursive: true, mode: 0o700 });
    symlinkSync(outsideDir, join(evidenceDir, "tool-results"), "dir");
    const cls = auditLocalState(stateDir).classes.find((c) => c.id === "evidence-qi");
    expect(cls.status).toBe("fail");
    expect(cls.findings.join(" ")).toContain("symbolic link");
    expect(cls.findings.join(" ")).not.toContain(outsideDir);
  });

  it("evidence-qi: detects a QI manifest without integrity hashes", () => {
    const stateDir = freshStateDir("qi-no-hash");
    const qiDir = join(stateDir, "evidence", "qi");
    mkdirSync(qiDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(qiDir, "run-1.qi.json"), JSON.stringify({ runId: "run-1" }), {
      mode: 0o600,
    });
    const cls = auditLocalState(stateDir).classes.find((c) => c.id === "evidence-qi");
    expect(cls.status).toBe("fail");
    expect(cls.findings.join(" ")).toContain("integrity");
  });

  it("evidence-qi: detects a QI integrity hash mismatch", () => {
    const stateDir = freshStateDir("qi-bad-hash");
    const qiDir = join(stateDir, "evidence", "qi");
    mkdirSync(qiDir, { recursive: true, mode: 0o700 });
    writeFileSync(
      join(qiDir, "run-1.qi.json"),
      JSON.stringify({
        runId: "run-1",
        findings: [{ id: "f-1" }],
        exports: [],
        evidenceRefs: [],
        integrityHashes: {
          findings: "0".repeat(64),
          exports: sha256OfJson([]),
          evidenceRefs: sha256OfJson([]),
        },
      }),
      { mode: 0o600 },
    );
    const cls = auditLocalState(stateDir).classes.find((c) => c.id === "evidence-qi");
    expect(cls.status).toBe("fail");
    expect(cls.findings.join(" ")).toContain("integrity hash mismatch");
  });

  it("evidence-qi: includes Figma snapshot side-files and detects hash drift", () => {
    const stateDir = freshStateDir("figma-sidefile-drift");
    const qiDir = join(stateDir, "evidence", "qi");
    const sideDir = join(qiDir, "figma-snapshots", "figma-run-1");
    mkdirSync(sideDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(sideDir, "screen.png"), "actual bytes", { mode: 0o600 });
    writeFileSync(
      join(qiDir, "figma-run-1.figma-snapshot.json"),
      JSON.stringify({
        figmaSnapshotSchemaVersion: 1,
        runId: "figma-run-1",
        provenance: { fileKey: "f", nodeId: "0:1", fetchedAt: "2026-06-21T00:00:00.000Z" },
        integrityHash: "snapshot-hash",
        screens: [
          {
            screenId: "s1",
            irJson: { root: { id: "s1", children: [] } },
            integrityHash: "screen-hash",
            image: {
              path: "screen.png",
              mimeType: "image/png",
              sha256: "f".repeat(64),
              byteLength: 12,
            },
          },
        ],
        skippedScreens: [],
        redactionSummary: { totalStringsScanned: 0, stringsRedacted: 0, patternsMatched: {} },
      }),
      { mode: 0o600 },
    );
    const cls = auditLocalState(stateDir).classes.find((c) => c.id === "evidence-qi");
    expect(cls.status).toBe("fail");
    expect(cls.findings.join(" ")).toContain("sha256 does not match");
  });

  it("evidence-qi: refuses symlinked artifacts without reporting their targets", (ctx) => {
    if (process.platform === "win32") ctx.skip();
    const stateDir = freshStateDir("evidence-symlink");
    const evidenceDir = join(stateDir, "evidence");
    const outsideDir = join(root, "outside-evidence");
    mkdirSync(evidenceDir, { recursive: true, mode: 0o700 });
    mkdirSync(outsideDir, { recursive: true, mode: 0o700 });
    const outsideTarget = join(outsideDir, "outside.json");
    writeFileSync(outsideTarget, JSON.stringify({ note: "outside" }), { mode: 0o600 });
    symlinkSync(outsideTarget, join(evidenceDir, "linked.json"));
    const cls = auditLocalState(stateDir).classes.find((c) => c.id === "evidence-qi");
    expect(cls.status).toBe("fail");
    expect(cls.findings.join(" ")).toContain("symbolic link");
    expect(cls.findings.join(" ")).not.toContain(outsideTarget);
  });

  it("evidence-qi: refuses a symlinked evidence root without reporting its target", (ctx) => {
    if (process.platform === "win32") ctx.skip();
    const stateDir = freshStateDir("evidence-root-symlink");
    const outsideDir = join(root, "outside-evidence-root");
    mkdirSync(outsideDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(outsideDir, "run-1.json"), JSON.stringify({ runId: "outside" }), {
      mode: 0o600,
    });
    symlinkSync(outsideDir, join(stateDir, "evidence"));
    const cls = auditLocalState(stateDir).classes.find((c) => c.id === "evidence-qi");
    expect(cls.status).toBe("fail");
    expect(cls.findings.join(" ")).toContain("symbolic link");
    expect(cls.findings.join(" ")).not.toContain(outsideDir);
  });

  it("evidence-qi: refuses Figma image side-files through symlinked parent directories", (ctx) => {
    if (process.platform === "win32") ctx.skip();
    const stateDir = freshStateDir("figma-sidefile-parent-symlink");
    const qiDir = join(stateDir, "evidence", "qi");
    const snapshotRoot = join(qiDir, "figma-snapshots");
    const outsideRunDir = join(root, "outside-figma-run");
    const image = Buffer.from("png-bytes");
    mkdirSync(snapshotRoot, { recursive: true, mode: 0o700 });
    mkdirSync(outsideRunDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(outsideRunDir, "screen.png"), image, { mode: 0o600 });
    symlinkSync(outsideRunDir, join(snapshotRoot, "run-symlink"));
    writeFileSync(
      join(qiDir, "run-symlink.figma-snapshot.json"),
      JSON.stringify({
        runId: "run-symlink",
        integrityHash: "present",
        artifactHashes: {},
        screens: [
          {
            screenId: "screen",
            integrityHash: "present",
            image: {
              relativePath: "screen.png",
              byteLength: image.byteLength,
              sha256: createHash("sha256").update(image).digest("hex"),
            },
          },
        ],
        redactionSummary: { totalStringsScanned: 0, stringsRedacted: 0, patternsMatched: {} },
      }),
      { mode: 0o600 },
    );
    const cls = auditLocalState(stateDir).classes.find((c) => c.id === "evidence-qi");
    expect(cls.status).toBe("fail");
    expect(cls.findings.join(" ")).toContain("symbolic link");
    expect(cls.findings.join(" ")).not.toContain(outsideRunDir);
  });

  it("evidence-qi: detects an unsealed Figma token vault", () => {
    const stateDir = freshStateDir("figma-unsealed");
    const figmaDir = join(stateDir, "evidence", "figma");
    mkdirSync(figmaDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(figmaDir, "figma-token.vault"), "unsealed-token-not-a-kv1-envelope", {
      mode: 0o600,
    });
    const cls = auditLocalState(stateDir).classes.find((c) => c.id === "evidence-qi");
    expect(cls.status).toBe("fail");
    expect(cls.findings.join(" ")).toContain("sealed");
  });
});

describe("observability-stores: closed grammar and bounded size (#3533 audit)", () => {
  it.each(["slot-64526.claim", "slot-9007199254740991.claim", "slot-00.claim", "slot-01.claim"])(
    "accepts a runtime quota claim %s",
    (name) => {
      const stateDir = freshStateDir("quota");
      const dir = join(stateDir, "support-incidents");
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeFileSync(join(dir, name), "0".repeat(32), { mode: 0o600 });
      expect(classById(auditLocalState(stateDir), "observability-stores").status).toBe("pass");
    },
  );

  it.each(["slot-1.claim", "slot-001.claim", "slot-9007199254740992.claim", "slot-02.claim.bak"])(
    "rejects a malformed quota claim %s",
    (name) => {
      const stateDir = freshStateDir("bad-quota");
      const dir = join(stateDir, "support-incidents");
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeFileSync(join(dir, name), "0".repeat(32), { mode: 0o600 });
      expect(classById(auditLocalState(stateDir), "observability-stores").status).toBe("fail");
    },
  );

  it("passes a well-formed incident record, its dedup/quota claims, and a manifest", () => {
    const stateDir = freshStateDir("observability-healthy");
    const incidentsDir = join(stateDir, "support-incidents");
    mkdirSync(incidentsDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(incidentsDir, `incident-${"0".repeat(32)}.json`), "{}", { mode: 0o600 });
    writeFileSync(join(incidentsDir, `fingerprint-${"a".repeat(64)}.claim`), "0".repeat(32), {
      mode: 0o600,
    });
    writeFileSync(join(incidentsDir, "slot-00.claim"), "0".repeat(32), { mode: 0o600 });
    const manifestsDir = join(stateDir, "activity-log-manifests");
    mkdirSync(manifestsDir, { recursive: true, mode: 0o700 });
    writeFileSync(
      join(manifestsDir, "manifest-20260918T120000000Z-4242-0a1b2c3d-000001.json"),
      "{}",
      { mode: 0o600 },
    );
    const result = auditLocalState(stateDir);
    expect(classById(result, "observability-stores").status).toBe("pass");
  });

  it("passes a closed-grammar support report and its stage, and fails a foreign file (#3534)", () => {
    const stateDir = freshStateDir("observability-support-reports");
    const dir = join(stateDir, "support-reports");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, `keiko-support-v1-${"b".repeat(12)}-2026-09-30.json`), "{}\n", {
      mode: 0o600,
    });
    writeFileSync(join(dir, `.keiko-publish-${"0a1b2c3d".repeat(3)}-0.stage`), "{}\n", {
      mode: 0o600,
    });
    expect(classById(auditLocalState(stateDir), "observability-stores").status).toBe("pass");
    writeFileSync(join(dir, "report.json"), "{}\n", { mode: 0o600 });
    const result = auditLocalState(stateDir);
    expect(classById(result, "observability-stores").status).toBe("fail");
    expect(classById(result, "observability-stores").findings.join(" ")).toContain(
      "support-reports/report.json does not match the closed grammar",
    );
  });

  it("fails on a foreign or malformed file name under support-incidents/", () => {
    const stateDir = freshStateDir("observability-foreign-incident");
    const dir = join(stateDir, "support-incidents");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, "not-a-keiko-file.json"), "{}", { mode: 0o600 });
    const result = auditLocalState(stateDir);
    expect(classById(result, "observability-stores").status).toBe("fail");
    expect(classById(result, "observability-stores").findings.join(" ")).toContain(
      "does not match the closed grammar",
    );
  });

  it("fails on a foreign or malformed file name under activity-log-manifests/", () => {
    const stateDir = freshStateDir("observability-foreign-manifest");
    const dir = join(stateDir, "activity-log-manifests");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, "manifest-not-a-segment-id.json"), "{}", { mode: 0o600 });
    const result = auditLocalState(stateDir);
    expect(classById(result, "observability-stores").status).toBe("fail");
    expect(classById(result, "observability-stores").findings.join(" ")).toContain(
      "activity-log-manifests/manifest-not-a-segment-id.json",
    );
  });

  it("fails when an incident record exceeds the contract's stated byte bound", () => {
    const stateDir = freshStateDir("observability-oversized-incident");
    const dir = join(stateDir, "support-incidents");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, `incident-${"0".repeat(32)}.json`), "x".repeat(4097), {
      mode: 0o600,
    });
    const result = auditLocalState(stateDir);
    expect(classById(result, "observability-stores").status).toBe("fail");
    expect(classById(result, "observability-stores").findings.join(" ")).toContain(
      "expected at most 4096",
    );
  });

  it("fails when a manifest exceeds the contract's stated byte bound", () => {
    const stateDir = freshStateDir("observability-oversized-manifest");
    const dir = join(stateDir, "activity-log-manifests");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(
      join(dir, "manifest-20260918T120000000Z-4242-0a1b2c3d-000001.json"),
      "x".repeat(256 * 1024 + 1),
      { mode: 0o600 },
    );
    const result = auditLocalState(stateDir);
    expect(classById(result, "observability-stores").status).toBe("fail");
    expect(classById(result, "observability-stores").findings.join(" ")).toContain(
      "expected at most 262144",
    );
  });

  it("refuses a symlinked support-incidents directory without reporting its target", (ctx) => {
    if (process.platform === "win32") ctx.skip();
    const stateDir = freshStateDir("observability-symlinked-store");
    const secretDir = join(root, "secret-target");
    mkdirSync(secretDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(secretDir, "leak.txt"), "STRENG-VERTRAULICH", { mode: 0o600 });
    symlinkSync(secretDir, join(stateDir, "support-incidents"));
    const result = auditLocalState(stateDir);
    expect(classById(result, "observability-stores").status).toBe("fail");
    const findings = classById(result, "observability-stores").findings.join(" ");
    expect(findings).toContain("symbolic link");
    expect(findings).not.toContain(secretDir);
    expect(findings).not.toContain("leak.txt");
  });

  it("flags loose permissions on a support-incidents file as a real failure, not informational", (ctx) => {
    if (process.platform === "win32") ctx.skip();
    const stateDir = freshStateDir("observability-loose-incident");
    const dir = join(stateDir, "support-incidents");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const incidentPath = join(dir, `incident-${"0".repeat(32)}.json`);
    writeFileSync(incidentPath, "{}", { mode: 0o600 });
    chmodSync(incidentPath, 0o644);
    const result = auditLocalState(stateDir);
    expect(classById(result, "file-modes").status).toBe("fail");
    expect(classById(result, "file-modes").findings.join(" ")).toContain("support-incidents/");
  });

  it("flags loose permissions on an Activity Log file as a real failure, not informational", (ctx) => {
    if (process.platform === "win32") ctx.skip();
    const stateDir = freshStateDir("observability-loose-activity-log");
    const dir = join(stateDir, "logs");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const segmentPath = join(dir, "activity-20260918T120000000Z-4242-0a1b2c3d-000001.jsonl");
    writeFileSync(segmentPath, "{}\n", { mode: 0o600 });
    chmodSync(segmentPath, 0o644);
    const result = auditLocalState(stateDir);
    expect(classById(result, "file-modes").status).toBe("fail");
    expect(classById(result, "file-modes").findings.join(" ")).toContain("logs/");
  });

  it("flags loose permissions on an activity-log-manifests file as a real failure, not informational", (ctx) => {
    if (process.platform === "win32") ctx.skip();
    const stateDir = freshStateDir("observability-loose-manifest");
    const dir = join(stateDir, "activity-log-manifests");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const manifestPath = join(dir, "manifest-20260918T120000000Z-4242-0a1b2c3d-000001.json");
    writeFileSync(manifestPath, "{}", { mode: 0o600 });
    chmodSync(manifestPath, 0o644);
    const result = auditLocalState(stateDir);
    expect(classById(result, "file-modes").status).toBe("fail");
    expect(classById(result, "file-modes").findings.join(" ")).toContain("activity-log-manifests/");
  });
});

describe("auditLocalState — secret-shape detection", () => {
  it.each([
    ["openai", fake("sk-", "proj-abcdefghijklmnop0123456789")],
    ["npm", fake("npm_", "Ab1".repeat(12))],
    ["gitlab", fake("glpat-", "Ab1-_".repeat(4))],
    ["github-oauth", fake("gho", "_abcdefghijklmnopqrstuvwxyz0123456789")],
    ["github-fine-grained", fake("github", "_pat_", "AbCdEfGhIj_KlMnOpQrStUv")],
    ["google", fake("AIza", "SyABCDEFGHIJKLMNOPQRSTUVWXYZ0123456")],
    ["stripe", fake("sk", "_live_", "abcdefghijklmnop0123456789")],
    ["bearer", `Bearer ${fake("tok.", "abcdefghijklmnop0123456789")}`],
    ["basic", `Basic ${fake("YWJj", "ZGVmZ2hpamtsbW5vcA==")}`],
    ["x-api-key-header", `x-api-key: ${fake("secret", "abcdefghijklmnop")}`],
    ["api-key-assignment", `api_key=${fake("secret", "abcdefghijklmnop")}`],
    ["password-assignment", `password=${fake("secret", "abcdefghijklmnop")}`],
    ["secret-key-assignment", `refresh_token=${fake("secret", "abcdefghijklmnop")}`],
    ["private-key-assignment", `private_key=${fake("secret", "abcdefghijklmnop")}`],
    ["connection-assignment", `connection_string=${fake("secret", "abcdefghijklmnop")}`],
    ["url-credentials", `https://${fake("user", "name")}:${fake("pass", "word123")}@example.com`],
  ])("flags a leaked %s key in an evidence artifact", (_label, secret) => {
    const stateDir = freshStateDir(`secret-${_label}`);
    const evidenceDir = join(stateDir, "evidence");
    mkdirSync(evidenceDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(evidenceDir, "run-1.json"), JSON.stringify({ leaked: secret }), {
      mode: 0o600,
    });
    expect(auditLocalState(stateDir).classes.find((c) => c.id === "evidence-qi").status).toBe(
      "fail",
    );
  });

  it("does not flag ordinary names that only start like an issuer's token", () => {
    const stateDir = freshStateDir("look-alikes-ok");
    const evidenceDir = join(stateDir, "evidence");
    mkdirSync(evidenceDir, { recursive: true, mode: 0o700 });
    const names = [
      "npm_getPackageVulnerabilities",
      ["glpat", "access-for-build-runners"].join("-"),
    ];
    writeFileSync(join(evidenceDir, "run-1.json"), JSON.stringify({ names }), { mode: 0o600 });
    expect(auditLocalState(stateDir).classes.find((c) => c.id === "evidence-qi").status).toBe(
      "pass",
    );
  });

  it("does not flag a correctly redacted placeholder", () => {
    const stateDir = freshStateDir("redacted-ok");
    const evidenceDir = join(stateDir, "evidence");
    mkdirSync(evidenceDir, { recursive: true, mode: 0o700 });
    writeFileSync(
      join(evidenceDir, "run-1.json"),
      JSON.stringify({ token: "[REDACTED]", authorization: "Bearer [REDACTED]" }),
      { mode: 0o600 },
    );
    expect(auditLocalState(stateDir).classes.find((c) => c.id === "evidence-qi").status).toBe(
      "pass",
    );
  });

  it("flags a partially redacted secret assignment", () => {
    const stateDir = freshStateDir("partial-redaction");
    const evidenceDir = join(stateDir, "evidence");
    mkdirSync(evidenceDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(evidenceDir, "run-1.json"), JSON.stringify({ token: "[REDACTED]tail" }), {
      mode: 0o600,
    });
    const cls = auditLocalState(stateDir).classes.find((c) => c.id === "evidence-qi");
    expect(cls.status).toBe("fail");
    expect(cls.findings.join(" ")).toContain("secret key assignment");
  });
});

// Regression coverage for the S8786 rewrite of `isPlaceholderSafe`'s trailing-punctuation trim: a
// manual character scan replaced `/[.,;)}]+$/g`, which backtracked O(n²) on a long run of matching
// punctuation that never reaches the string's true end.
describe("isPlaceholderSafe — trailing punctuation trim (S8786 rewrite)", () => {
  it("still accepts the redacted placeholder with common trailing punctuation", () => {
    expect(_testables.isPlaceholderSafe("[REDACTED]")).toBe(true);
    expect(_testables.isPlaceholderSafe("[REDACTED].")).toBe(true);
    expect(_testables.isPlaceholderSafe("[REDACTED]),")).toBe(true);
    expect(_testables.isPlaceholderSafe("[REDACTED]}")).toBe(true);
    expect(_testables.isPlaceholderSafe("  [REDACTED];  ")).toBe(true);
  });

  it("still accepts booleans/null/numeric placeholders with trailing punctuation", () => {
    expect(_testables.isPlaceholderSafe("true,")).toBe(true);
    expect(_testables.isPlaceholderSafe("FALSE.")).toBe(true);
    expect(_testables.isPlaceholderSafe("null)")).toBe(true);
    expect(_testables.isPlaceholderSafe("12345;")).toBe(true);
  });

  it("still rejects a real-looking secret value, punctuation notwithstanding", () => {
    expect(_testables.isPlaceholderSafe("sk-live-abcdef123456.")).toBe(false);
    expect(_testables.isPlaceholderSafe("[REDACTED]tail")).toBe(false);
  });

  it("completes in linear time against an adversarial run of trailing punctuation", () => {
    // Old `/[.,;)}]+$/g`: a long run of matching characters that never reaches the string end forces
    // an O(n²) backtrack (empirically ~450ms at n=32,000 on this machine); the manual scan is O(n).
    const adversarial = ".,;)}".repeat(4000) + "X"; // 20,000 matching chars, then a non-match
    const start = Date.now();
    _testables.isPlaceholderSafe(adversarial);
    expect(Date.now() - start).toBeLessThan(300);
  });
});

describe("parseArgs — --state-dir value must not look like a flag", () => {
  it("treats a bare value as the state directory", () => {
    const parsed = _cliTestables.parseArgs(["--state-dir", "/tmp/keiko-state"]);
    expect(parsed).toEqual({ kind: "args", stateDir: "/tmp/keiko-state", selfTest: false });
  });

  it.each([
    [
      // Before the fix, only a "--"-prefixed value was rejected, so "-h" was accepted as a
      // literal directory named "-h" instead of being treated as the missing-value usage error.
      "a short flag standing in for the value (--state-dir -h)",
      ["--state-dir", "-h"],
    ],
    ["a long-flag-shaped value the same way", ["--state-dir", "--self-test"]],
    ["a missing value at the end of argv", ["--state-dir"]],
  ])("rejects %s", (_label, argv) => {
    expect(_cliTestables.parseArgs(argv)).toEqual({ kind: "usage" });
  });

  it("rejects an empty --state-dir value rather than silently using it as a path", () => {
    // An empty string does not start with "-", so it slipped past the flag-shaped-value
    // guard; left unrejected, `parsed.stateDir ?? defaultDir` in main() would have used ""
    // (not the default), since `??` only falls back on null/undefined, not on "".
    const parsed = _cliTestables.parseArgs(["--state-dir", ""]);
    expect(parsed).toEqual({ kind: "usage" });
  });
});
