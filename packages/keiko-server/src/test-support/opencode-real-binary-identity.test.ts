import { afterEach, describe, expect, it } from "vitest";

import { projectOpenCodeV2ProtocolSurface } from "../coding-runtime/opencodeProtocolSurface.js";
import {
  OPENCODE_PINNED_VERSION,
  forgetSignedOpenCodeRuntimes,
  openCodeContractVersion,
  openCodeRuntimeVersionPin,
} from "../coding-runtime/opencodeRuntimeVersions.js";
import {
  assertRealBinaryOpenCodeIdentity,
  resolveRealBinaryOpenCodeIdentity,
} from "./opencode-real-binary-identity.js";

const COMMIT = "c".repeat(40);
const RAW = "d".repeat(64);

function newer(): string {
  const [major = 0, minor = 0, patch = 0] = OPENCODE_PINNED_VERSION.split(".").map(Number);
  return `${String(major)}.${String(minor)}.${String(patch + 1)}`;
}

function candidateEnv(version = newer()): Record<string, string> {
  return {
    KEIKO_OPENCODE_REAL_CANDIDATE_VERSION: version,
    KEIKO_OPENCODE_REAL_CANDIDATE_COMMIT: COMMIT,
    KEIKO_OPENCODE_REAL_CANDIDATE_RAW_SCHEMA_SHA256: RAW,
  };
}

interface FakeClient {
  info(): Promise<{ version: string }>;
  document(): Promise<unknown>;
}

function client(version: string, document: unknown = {}): FakeClient {
  return {
    info: () => Promise.resolve({ version }),
    document: () => Promise.resolve(document),
  };
}

afterEach(() => {
  forgetSignedOpenCodeRuntimes();
});

// #4698 review: a newer release is qualified by the unchanged shipping build's real-binary suites,
// so the suites expect a separately supplied, verified identity instead of the compiled pin.
describe("real-binary OpenCode identity", () => {
  it("expects the compiled pin when no candidate is supplied", () => {
    expect(resolveRealBinaryOpenCodeIdentity({})).toEqual({
      version: OPENCODE_PINNED_VERSION,
      contractVersion: OPENCODE_PINNED_VERSION,
      candidate: false,
    });
  });

  it("maps a supplied newer candidate onto the pin's contracts, as a signed approval does", () => {
    const identity = resolveRealBinaryOpenCodeIdentity(candidateEnv());
    expect(identity).toEqual({
      version: newer(),
      contractVersion: OPENCODE_PINNED_VERSION,
      candidate: true,
    });
    expect(openCodeContractVersion(newer())).toBe(OPENCODE_PINNED_VERSION);
    expect(openCodeRuntimeVersionPin(newer())).toMatchObject({
      version: newer(),
      commit: COMMIT,
      rawSchemaSha256: RAW,
      protocolSurfaceSha256:
        openCodeRuntimeVersionPin(OPENCODE_PINNED_VERSION)?.protocolSurfaceSha256,
    });
  });

  it("refuses a partial, malformed or not newer candidate before any suite runs", () => {
    const partial = { KEIKO_OPENCODE_REAL_CANDIDATE_VERSION: newer() };
    for (const env of [
      partial,
      { ...candidateEnv(), KEIKO_OPENCODE_REAL_CANDIDATE_COMMIT: "abc" },
      { ...candidateEnv(), KEIKO_OPENCODE_REAL_CANDIDATE_RAW_SCHEMA_SHA256: "x" },
      candidateEnv("latest"),
    ]) {
      expect(() => resolveRealBinaryOpenCodeIdentity(env)).toThrow("needs");
    }
    expect(() => resolveRealBinaryOpenCodeIdentity(candidateEnv(OPENCODE_PINNED_VERSION))).toThrow(
      "not newer",
    );
    expect(openCodeRuntimeVersionPin(newer())).toBeUndefined();
  });

  it("accepts only the expected reported version and, for a candidate, the pin's surface", async () => {
    const pinned = resolveRealBinaryOpenCodeIdentity({});
    await expect(
      assertRealBinaryOpenCodeIdentity(client(OPENCODE_PINNED_VERSION), pinned),
    ).resolves.toBeUndefined();
    await expect(assertRealBinaryOpenCodeIdentity(client(newer()), pinned)).rejects.toThrow(
      "expected",
    );
    const candidate = resolveRealBinaryOpenCodeIdentity(candidateEnv());
    await expect(
      assertRealBinaryOpenCodeIdentity(client(OPENCODE_PINNED_VERSION), candidate),
    ).rejects.toThrow("expected");
    // An empty document projects to another surface than the pin's.
    expect(projectOpenCodeV2ProtocolSurface({}).digest).not.toBe(
      openCodeRuntimeVersionPin(OPENCODE_PINNED_VERSION)?.protocolSurfaceSha256,
    );
    await expect(assertRealBinaryOpenCodeIdentity(client(newer()), candidate)).rejects.toThrow(
      "does not serve the pin's protocol surface",
    );
  });
});
