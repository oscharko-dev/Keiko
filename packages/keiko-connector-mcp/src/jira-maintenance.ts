import { randomUUID } from "node:crypto";
import { reportStartupFailure } from "./application.js";
import { jiraConfig, loadConfiguration } from "./config.js";
import { recordStandalone } from "./activity.js";
import { recordJiraNoEffect } from "./jira-effects.js";
import { openConnectorState } from "./state.js";

interface MaintenanceTerminal {
  readonly interactive: boolean;
  readonly confirm: (attemptDigest: string) => Promise<boolean>;
  readonly report: (message: string) => void;
}

const OUTCOMES = {
  recorded: "The verification was recorded. Use a fresh write key for a new attempt.",
  unavailable: "The verification is unavailable. Check the state directory and Activity Log.",
  "no-match": "The state has no uncertain Jira effect for this attempt digest.",
  "release-unlogged":
    "The fence was released. Re-run this command for the same attempt to record the release in the Activity Log.",
} as const;

export async function runJiraMaintenance(
  args: readonly string[],
  attemptDigest: string,
  terminal: MaintenanceTerminal,
): Promise<number> {
  if (!terminal.interactive || !/^[a-f0-9]{64}$/u.test(attemptDigest)) {
    terminal.report("Use an interactive terminal and the exact attempt digest from the refusal.");
    return 1;
  }
  const correlationId = randomUUID();
  let openingState = false;
  try {
    const config = loadConfiguration(args, jiraConfig);
    if (!(await terminal.confirm(attemptDigest))) {
      terminal.report("Verification cancelled.");
      return 1;
    }
    openingState = true;
    const state = openConnectorState(config.stateDirectory, "jira");
    try {
      const outcome = recordJiraNoEffect(state, config.stateDirectory, attemptDigest);
      if (outcome !== "recorded")
        recordStandalone(state.log, "jira", correlationId, "reconciliation", "failed", {
          attemptDigest,
        });
      terminal.report(OUTCOMES[outcome]);
      return outcome === "recorded" ? 0 : 1;
    } catch {
      recordStandalone(state.log, "jira", correlationId, "reconciliation", "failed", {
        attemptDigest,
      });
      terminal.report(OUTCOMES.unavailable);
      return 1;
    } finally {
      state.close();
    }
  } catch (error) {
    reportStartupFailure(error, terminal.report, openingState ? "state" : "config");
    return 1;
  }
}
