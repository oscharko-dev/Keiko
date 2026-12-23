import { createHash } from "node:crypto";
import type { VerificationKind } from "@oscharko-dev/keiko-contracts";
import {
  detectScripts,
  scriptTableDigest,
  type ScriptMapping,
} from "@oscharko-dev/keiko-verification";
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

interface ProjectScript {
  readonly name: string;
  readonly scripts: string;
}

type CheckOrigin = "governed" | "native";

/**
 * Which check a result belongs to, for one run. Keiko's own check and the run's shell can run the
 * same project script, `npm test` in the project root for example, and then either result answers
 * the other. That holds only for the plain call of that script, and only while the package's
 * scripts are the ones the other side ran: every other command line, folder or selection, and a
 * script that was rewritten in between, stays a check of its own.
 */
export class ProjectCheckTargets {
  private readonly shared = new Map<string, Map<CheckOrigin, string>>();

  constructor(
    private readonly workspaceRoot: string,
    private readonly windowsShell = false,
  ) {}

  /** Read before the check runs, so the scripts are the ones it was started with. */
  governed(request: GovernedCheckRequest): string {
    const digest = codingVerificationTargetDigest(
      request.verifierId,
      request.targetPath,
      request.packageDir,
    );
    if (request.targetPath !== undefined || request.packageDir !== undefined) return digest;
    const script = this.projectScript(request.verifierId);
    if (script === undefined || this.join(request.verifierId, "governed", script)) return digest;
    return sha256(JSON.stringify(["governed", request.verifierId]));
  }

  native(result: NativeCheckResult): NativeCheckTarget {
    const { kind, checkScopeDigest: scope } = result;
    if (scope === undefined)
      return { digest: codingVerificationTargetDigest(kind), sameAsGoverned: false };
    const script = this.projectScript(kind);
    if (
      script !== undefined &&
      openCodeNativeScriptCallDigests(script.name, this.windowsShell).has(scope) &&
      this.join(kind, "native", script)
    )
      return { digest: codingVerificationTargetDigest(kind), sameAsGoverned: true };
    return {
      digest: sha256(JSON.stringify(["native-shell", kind, scope])),
      sameAsGoverned: false,
    };
  }

  private join(kind: string, origin: CheckOrigin, { scripts }: ProjectScript): boolean {
    const seen = this.shared.get(kind) ?? new Map<CheckOrigin, string>();
    const other = seen.get(origin === "governed" ? "native" : "governed");
    if (other !== undefined && other !== scripts) return false;
    this.shared.set(kind, seen.set(origin, scripts));
    return true;
  }

  private projectScript(kind: string): ProjectScript | undefined {
    const { scripts, mapping } = detectScripts(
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
    const name = Object.hasOwn(mapping, kind) ? mapping[kind as keyof ScriptMapping] : undefined;
    return name === undefined ? undefined : { name, scripts: scriptTableDigest(scripts) };
  }
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}
