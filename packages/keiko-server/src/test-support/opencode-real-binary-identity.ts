import { isNewerOpenCodeVersion } from "../coding-runtime/opencodeRuntimeAdmission.js";
import { projectOpenCodeV2ProtocolSurface } from "../coding-runtime/opencodeProtocolSurface.js";
import {
  OPENCODE_PINNED_VERSION,
  openCodeRuntimeVersionPin,
  rememberSignedOpenCodeRuntime,
} from "../coding-runtime/opencodeRuntimeVersions.js";

/**
 * The OpenCode identity a real-binary suite expects (#4698 review). By default it is the compiled
 * pin. To qualify a newer release under the unchanged shipping build
 * (docs/coding-runtime/opencode-upgrade.md, section 1, step 3) the owner supplies the candidate's
 * identity, the same values the later `sign` step takes:
 *
 * - `KEIKO_OPENCODE_REAL_CANDIDATE_VERSION`: strictly newer than the pin;
 * - `KEIKO_OPENCODE_REAL_CANDIDATE_COMMIT`: the release's 40-hex commit;
 * - `KEIKO_OPENCODE_REAL_CANDIDATE_RAW_SCHEMA_SHA256`: its raw protocol schema digest.
 *
 * Every suite then proves that the live binary reports exactly that version and serves the pin's
 * protocol surface. The candidate is registered as a runtime qualified against the pin, the mapping
 * a signed approval gives it in production, so every contract, fixture and launch profile the suites
 * read stays the shipping build's own. A partial or invalid identity fails before any suite runs.
 */
export interface RealBinaryOpenCodeIdentity {
  /** The version the binary must report, and the one retention binds. */
  readonly version: string;
  /** The compiled pin whose contracts and fixtures judge it. */
  readonly contractVersion: string;
  readonly candidate: boolean;
}

const VERSION = /^\d+\.\d+\.\d+$/u;
const COMMIT = /^[a-f0-9]{40}$/u;
const SHA256 = /^[a-f0-9]{64}$/u;

type Environment = Readonly<Record<string, string | undefined>>;

interface CandidateIdentity {
  readonly version: string;
  readonly commit: string;
  readonly rawSchemaSha256: string;
}

/** The supplied candidate, `undefined` when none is supplied; a partial or malformed one throws. */
function suppliedCandidate(env: Environment): CandidateIdentity | undefined {
  const version = env.KEIKO_OPENCODE_REAL_CANDIDATE_VERSION;
  const commit = env.KEIKO_OPENCODE_REAL_CANDIDATE_COMMIT;
  const rawSchemaSha256 = env.KEIKO_OPENCODE_REAL_CANDIDATE_RAW_SCHEMA_SHA256;
  if (version === undefined && commit === undefined && rawSchemaSha256 === undefined) {
    return undefined;
  }
  const candidate = {
    version: version ?? "",
    commit: commit ?? "",
    rawSchemaSha256: rawSchemaSha256 ?? "",
  };
  if (
    !VERSION.test(candidate.version) ||
    !COMMIT.test(candidate.commit) ||
    !SHA256.test(candidate.rawSchemaSha256)
  ) {
    throw new TypeError(
      "a candidate OpenCode needs KEIKO_OPENCODE_REAL_CANDIDATE_VERSION, _COMMIT and _RAW_SCHEMA_SHA256",
    );
  }
  return candidate;
}

/** Reads and admits the identity; throws on a partial, malformed or not newer candidate. */
export function resolveRealBinaryOpenCodeIdentity(env: Environment): RealBinaryOpenCodeIdentity {
  const candidate = suppliedCandidate(env);
  if (candidate === undefined) {
    return {
      version: OPENCODE_PINNED_VERSION,
      contractVersion: OPENCODE_PINNED_VERSION,
      candidate: false,
    };
  }
  if (!isNewerOpenCodeVersion(candidate.version, OPENCODE_PINNED_VERSION)) {
    throw new TypeError(
      `candidate OpenCode ${candidate.version} is not newer than ${OPENCODE_PINNED_VERSION}`,
    );
  }
  const pin = openCodeRuntimeVersionPin(OPENCODE_PINNED_VERSION);
  if (pin === undefined) throw new TypeError("the compiled OpenCode pin is missing");
  rememberSignedOpenCodeRuntime(
    { ...pin, ...candidate, tag: `v${candidate.version}` },
    OPENCODE_PINNED_VERSION,
  );
  return { version: candidate.version, contractVersion: OPENCODE_PINNED_VERSION, candidate: true };
}

let resolved: RealBinaryOpenCodeIdentity | undefined;

/** The identity of this process's real-binary run, from `process.env`. */
export function realBinaryOpenCodeIdentity(): RealBinaryOpenCodeIdentity {
  resolved ??= resolveRealBinaryOpenCodeIdentity(process.env);
  return resolved;
}

interface IdentityClient {
  info(): Promise<{ readonly version?: unknown }>;
  document(): Promise<unknown>;
}

/**
 * Proves the live service is the expected identity: its reported version, and for a candidate also
 * the pin's protocol surface, so a newer release reaches the profile and behaviour checks only
 * when it speaks exactly the surface the shipping build was qualified on.
 */
export async function assertRealBinaryOpenCodeIdentity(
  client: IdentityClient,
  identity: RealBinaryOpenCodeIdentity = realBinaryOpenCodeIdentity(),
): Promise<void> {
  const reported = (await client.info()).version;
  if (reported !== identity.version) {
    throw new Error(
      `the OpenCode binary reports ${String(reported)}, expected ${identity.version}`,
    );
  }
  if (!identity.candidate) return;
  const surface = projectOpenCodeV2ProtocolSurface(await client.document()).digest;
  if (surface !== openCodeRuntimeVersionPin(identity.contractVersion)?.protocolSurfaceSha256) {
    throw new Error(
      `candidate OpenCode ${identity.version} does not serve the pin's protocol surface`,
    );
  }
}
