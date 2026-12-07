import type { GitDeliveryObservationRead } from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import { readGitCiFacts } from "../../../../packages/keiko-tools/src/git-ci-facts.js";
import { readGitJourneyFacts } from "../../../../packages/keiko-tools/src/git-journey-facts.js";
import { readGitCiWorkflowDefinitions } from "../../../../packages/keiko-tools/src/git-ci-workflow-definitions.js";
import { readGitCiFailureContext } from "../../../../packages/keiko-tools/src/git-ci-failure-context.js";
import type { GitProviderReadRunner } from "../../../../packages/keiko-tools/src/git-provider-observation.js";
import type { CommandResult } from "../../../../packages/keiko-tools/src/types.js";
import { buildGitCiReadArgv } from "./ci-argv.test-support.js";
import { buildGitCiFailureArgv } from "./ci-failure-argv.test-support.js";
import { buildGitJourneyReadArgv } from "./journey-argv.test-support.js";
import { buildGitHubApiGetArgv } from "./provider-argv.test-support.js";

type LegacyRead = (argv: readonly string[]) => Promise<CommandResult | Error>;

// Exercise the current typed readers with the fake responses and command transcripts used by the
// existing regressions. None of these historical command projections are in the app bundle.
export function observationArgv(operation: GitDeliveryObservationRead): readonly string[] {
  switch (operation.kind) {
    case "ci":
      return buildGitCiReadArgv(
        operation.view,
        {
          ownerAndRepo: operation.repository,
          prExternalId: operation.pull,
          baseBranchName: operation.branch,
          headSha: operation.head,
        },
        operation.page,
      );
    case "failure":
      return buildGitCiFailureArgv(operation.view, operation, operation.page);
    case "workflow-repository":
      return buildGitHubApiGetArgv(
        `/repositories/${String(operation.id)}`,
        "{id,repository:.full_name}",
      );
    case "workflow-revision":
      return buildGitHubApiGetArgv(
        `/repos/${operation.repository}/commits/${encodeURIComponent(operation.ref)}`,
        "{sha}",
      );
    case "journey":
      return buildGitJourneyReadArgv(
        {
          repository: operation.repository,
          prNumber: operation.pull,
          issueNumber: operation.issue,
          // The CLI envelope never carried these two identity pins.
          prNodeId: "PR_legacy_fixture",
          issueIdDigest: "a".repeat(64),
        },
        operation.cursor,
      );
  }
}

function legacyRead(run: LegacyRead): GitProviderReadRunner {
  return (operation) => run(observationArgv(operation));
}

type LegacyObservationInput<Input> = Omit<Input, "run"> & { readonly run: LegacyRead };

export function readLegacyGitCiFacts(
  input: LegacyObservationInput<Parameters<typeof readGitCiFacts>[0]>,
): ReturnType<typeof readGitCiFacts> {
  return readGitCiFacts({ ...input, run: legacyRead(input.run) });
}

export function readLegacyGitJourneyFacts(
  input: LegacyObservationInput<Parameters<typeof readGitJourneyFacts>[0]>,
): ReturnType<typeof readGitJourneyFacts> {
  return readGitJourneyFacts({ ...input, run: legacyRead(input.run) });
}

export function readLegacyGitCiWorkflowDefinitions(
  input: LegacyObservationInput<Parameters<typeof readGitCiWorkflowDefinitions>[0]>,
): ReturnType<typeof readGitCiWorkflowDefinitions> {
  return readGitCiWorkflowDefinitions({ ...input, run: legacyRead(input.run) });
}

export function readLegacyGitCiFailureContext(
  input: LegacyObservationInput<Parameters<typeof readGitCiFailureContext>[0]>,
): ReturnType<typeof readGitCiFailureContext> {
  return readGitCiFailureContext({ ...input, run: legacyRead(input.run) });
}
