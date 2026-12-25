import { createHash } from "node:crypto";
import type { VerificationKind } from "@oscharko-dev/keiko-contracts";
import { detectScripts, type ScriptMapping } from "@oscharko-dev/keiko-verification";
import { nodeWorkspaceFs } from "@oscharko-dev/keiko-workspace/internal/fs";
import { openCodeNativeScriptCallDigests } from "./opencodeNativePolicy.js";

/** The digest of one check target: what a later result must name to answer an earlier one. */
export function codingVerificationTargetDigest(
  verifierId: string,
  targetPath?: string,
  packageDir?: string,
): string {
  // Keep the existing identity for unscoped checks. Encode every component of a package selection
  // together so a different package's result cannot discharge this target's verification debt.
  return sha256(
    packageDir === undefined
      ? `${verifierId}\0${targetPath ?? ""}`
      : JSON.stringify([verifierId, packageDir, targetPath ?? ""]),
  );
}

export interface GovernedCheckRequest {
  readonly verifierId: string;
  readonly targetPath?: string | undefined;
  readonly packageDir?: string | undefined;
}

export interface NativeCheckResult {
  readonly kind: VerificationKind;
  readonly checkScopeDigest?: string | undefined;
}

export interface NativeCheckTarget {
  readonly digest: string;
  /** The line called the very project script Keiko's own check of this kind runs. */
  readonly sameAsGoverned: boolean;
}

/**
 * Which check a result belongs to. Keiko's own check and the run's shell can run the same project
 * script, `npm test` in the project root for example, and then either result answers the other.
 * That holds only for the plain call of that script: every other command line, folder or selection
 * stays a check of its own. It holds also after the script was rewritten. What counts is the state
 * after the last edit, and that edit already made every earlier result stale. An identity that
 * followed the script's content would leave a failed check behind that no later pass could answer.
 */
export class ProjectCheckTargets {
  private readonly ranAs = new Map<string, string>();

  constructor(
    private readonly workspaceRoot: string,
    private readonly windowsShell = false,
  ) {}

  /** The check a call means: the one it last ran as, or, before it has run, the one it names. */
  governed(request: GovernedCheckRequest): string {
    const named = governedDigest(request);
    return this.ranAs.get(named) ?? named;
  }

  /**
   * The check a call ran as. The runner may resolve a call without a folder to a nested package: it
   * is then the check of that folder, also for a later call that is refused before it runs.
   */
  ranIn(request: GovernedCheckRequest, packageDir: string | undefined): string {
    // The project root keeps the name of a call without a folder, which the run's own shell shares.
    const ran = governedDigest(
      packageDir === undefined || packageDir === "." ? request : { ...request, packageDir },
    );
    this.ranAs.set(governedDigest(request), ran);
    return ran;
  }

  native(result: NativeCheckResult): NativeCheckTarget {
    const { kind, checkScopeDigest: scope } = result;
    if (scope === undefined)
      return { digest: codingVerificationTargetDigest(kind), sameAsGoverned: false };
    const script = this.projectScript(kind);
    if (
      script !== undefined &&
      openCodeNativeScriptCallDigests(script, this.windowsShell).has(scope)
    )
      return { digest: codingVerificationTargetDigest(kind), sameAsGoverned: true };
    return {
      digest: sha256(JSON.stringify(["native-shell", kind, scope])),
      sameAsGoverned: false,
    };
  }

  private projectScript(kind: string): string | undefined {
    const { mapping } = detectScripts(
      {
        root: this.workspaceRoot,
        selectedRoot: this.workspaceRoot,
        name: undefined,
        version: undefined,
        testFramework: "unknown",
        sourceDirs: [],
        testDirs: [],
        languages: [],
        ignoreLines: [],
      },
      nodeWorkspaceFs,
    );
    return Object.hasOwn(mapping, kind) ? mapping[kind as keyof ScriptMapping] : undefined;
  }
}

function governedDigest({ verifierId, targetPath, packageDir }: GovernedCheckRequest): string {
  return codingVerificationTargetDigest(verifierId, targetPath, packageDir);
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}
