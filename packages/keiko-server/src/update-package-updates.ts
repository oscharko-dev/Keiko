import type { UpdateInstallMode } from "@oscharko-dev/keiko-contracts";
import {
  resolveOutboundHttpEgressConfig,
  type OutboundHttpEgressConfig,
} from "@oscharko-dev/keiko-model-gateway";
import type { ServerDiagnosticSink } from "./diagnostics-log.js";
import type { ServerLogSink } from "./observability/index.js";
import type { PackageInstallation } from "./update-package-layout.js";
import { npmInstallationOf } from "./update-package-layout.js";
import { resolveUpdateMutationPolicy } from "./update-install-mode.js";
import { createNpmRunner, packageNpmEnvironment } from "./update-package-npm.js";
import { createPackageReviewer, type PackageReview } from "./update-package-review.js";
import { createPackageUpdateStager, type PackageUpdateStager } from "./update-package-stage.js";
import type { UpdateRunCommandImpl } from "./update-session-support.js";

/** What the update preflight asks about an npm installation's target version (ADR-0099, npm updates). */
export interface PackageImpactSource {
  /** Undefined when no npm update can be installed here; "not-loaded" when nobody asked for it yet. */
  readonly known: (
    mode: UpdateInstallMode,
    targetVersion: string,
  ) => PackageReview | "not-loaded" | undefined;
  readonly review: (
    mode: UpdateInstallMode,
    targetVersion: string,
    correlationId: string | undefined,
  ) => Promise<PackageReview | undefined>;
}

export interface PackageUpdates {
  readonly impact: PackageImpactSource;
  readonly stager: PackageUpdateStager;
}

export function createPackageUpdates(options: {
  readonly env: NodeJS.ProcessEnv;
  readonly egress?: (() => OutboundHttpEgressConfig | undefined) | undefined;
  readonly runCommandImpl?: UpdateRunCommandImpl | undefined;
  readonly activityLog?: ServerLogSink | undefined;
  readonly diagnostics?: ServerDiagnosticSink | undefined;
  readonly activatorSource?: string | undefined;
}): PackageUpdates {
  const { env, activityLog, diagnostics } = options;
  const environment = (installation: PackageInstallation): Readonly<Record<string, string>> =>
    packageNpmEnvironment(
      installation,
      env,
      options.egress === undefined
        ? resolveOutboundHttpEgressConfig(undefined, env)
        : options.egress(),
    );
  // Where IT turned in-app updates off, nothing is downloaded to describe one either.
  const readable = (mode: UpdateInstallMode): PackageInstallation | undefined =>
    resolveUpdateMutationPolicy(env).enabled ? npmInstallationOf(mode) : undefined;
  const reviewer = createPackageReviewer({
    runNpm: createNpmRunner({ env, runCommandImpl: options.runCommandImpl, diagnostics }),
    activityLog,
    diagnostics,
  });
  return {
    impact: {
      known: (mode, targetVersion): PackageReview | "not-loaded" | undefined => {
        if (readable(mode) === undefined) return undefined;
        return reviewer.known({ targetVersion }) ?? "not-loaded";
      },
      review: async (mode, targetVersion, correlationId): Promise<PackageReview | undefined> => {
        const installation = readable(mode);
        if (installation === undefined) return undefined;
        return reviewer.review({
          installation,
          targetVersion,
          environment: () => environment(installation),
          correlationId,
        });
      },
    },
    stager: createPackageUpdateStager({
      environment,
      onReviewOutdated: reviewer.forget,
      activityLog,
      diagnostics,
      activatorSource: options.activatorSource,
    }),
  };
}
