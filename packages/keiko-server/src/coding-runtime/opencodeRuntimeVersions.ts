/**
 * The server's name for the one version boundary of the OpenCode integration (#3908). The pins
 * live in `@oscharko-dev/keiko-contracts` (`opencode-runtime-pins.json`); a routine upgrade adds
 * the new version's pin there, regenerates the producer-derived fixtures and, once the npm runtime
 * packages carrying it are published, retires the previous entry. No other module restates a
 * version-specific identity, which `opencodeRuntimeVersions.test.ts` enforces.
 *
 * Beside the compiled pin, this process may hold runtimes admitted by an owner-signed approval
 * (#4679, `opencodeRuntimeAdmission.ts`): a newer OpenCode release whose admitted protocol surface
 * is the compiled pin's. Such a runtime answers to its own version on the wire and is treated, for
 * everything Keiko derived from the producer (persistence schema, tool schemas, retained
 * schedules), as the compiled pin it was qualified against.
 */
import {
  OPENCODE_PINNED_VERSION,
  openCodeRuntimeVersionPin as compiledOpenCodeRuntimeVersionPin,
  type OpenCodeRuntimeVersionPin,
} from "@oscharko-dev/keiko-contracts/runtime/opencode-runtime-pins";

export {
  OPENCODE_PINNED_VERSION,
  OPENCODE_RUNTIME_VERSION_PINS,
  type OpenCodeRuntimeVersionPin,
} from "@oscharko-dev/keiko-contracts/runtime/opencode-runtime-pins";

interface AdmittedRuntime {
  readonly pin: OpenCodeRuntimeVersionPin;
  readonly qualifiedAgainst: string;
}

const ADMITTED_RUNTIMES = new Map<string, AdmittedRuntime>();

/**
 * Records a runtime an owner-signed approval admitted. Only the admission module calls this, after
 * the signature, the qualification and the version order held; the compiled pin is never replaced.
 */
export function rememberSignedOpenCodeRuntime(
  pin: OpenCodeRuntimeVersionPin,
  qualifiedAgainst: string,
): void {
  if (compiledOpenCodeRuntimeVersionPin(pin.version) !== undefined) return;
  ADMITTED_RUNTIMES.set(
    pin.version,
    Object.freeze({ pin: Object.freeze({ ...pin }), qualifiedAgainst }),
  );
}

/** Test seam: forgets every signed admission of this process. */
export function forgetSignedOpenCodeRuntimes(): void {
  ADMITTED_RUNTIMES.clear();
}

export function openCodeRuntimeVersionPin(version: unknown): OpenCodeRuntimeVersionPin | undefined {
  if (typeof version !== "string") return undefined;
  return compiledOpenCodeRuntimeVersionPin(version) ?? ADMITTED_RUNTIMES.get(version)?.pin;
}

export function isApprovedOpenCodeRuntimeVersion(version: unknown): version is string {
  return openCodeRuntimeVersionPin(version) !== undefined;
}

/**
 * The compiled pin whose producer-derived contracts govern `version`: the version itself when it
 * is compiled in, the qualified pin of a signed admission, and the version unchanged otherwise, so
 * an unknown runtime still finds no contract and fails closed.
 */
export function openCodeContractVersion(version: string): string {
  return ADMITTED_RUNTIMES.get(version)?.qualifiedAgainst ?? version;
}

/** Whether `version` runs under the compiled pin's producer-derived contracts. */
export function runsUnderPinnedContracts(version: string): boolean {
  return openCodeContractVersion(version) === OPENCODE_PINNED_VERSION;
}
