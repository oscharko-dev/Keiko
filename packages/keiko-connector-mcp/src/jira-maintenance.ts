import { randomUUID } from "node:crypto";
import { jiraConfig, loadConfiguration } from "./config.js";
import { recordStandalone } from "./activity.js";
import { recordJiraNoEffect } from "./jira-effects.js";
import { openConnectorState } from "./state.js";

interface MaintenanceTerminal {
  readonly interactive: boolean;
  readonly confirm: (actionDigest: string) => Promise<boolean>;
  readonly report: (message: string) => void;
}

const OUTCOMES = {
  recorded: "The verification was recorded. Use a fresh write key for a new attempt.",
  unavailable: "The state is busy. Try again once no Jira write is running.",
  "no-match": "The state has no single unresolved Jira effect for this action digest.",
} as const;

export async function runJiraMaintenance(
  args: readonly string[],
  actionDigest: string,
  terminal: MaintenanceTerminal,
): Promise<number> {
  if (!terminal.interactive || !/^[a-f0-9]{64}$/u.test(actionDigest)) {
    terminal.report("Use an interactive terminal and the exact action digest from the refusal.");
    return 1;
  }
  try {
    const config = loadConfiguration(args, jiraConfig);
    if (!(await terminal.confirm(actionDigest))) {
      terminal.report("Verification cancelled.");
      return 1;
    }
    const state = openConnectorState(config.stateDirectory);
    try {
      const outcome = recordJiraNoEffect(state, config.stateDirectory, actionDigest);
      if (outcome !== "recorded")
        recordStandalone(state.log, "jira", randomUUID(), "reconciliation", "refused", {
          actionDigest,
        });
      terminal.report(OUTCOMES[outcome]);
      return outcome === "recorded" ? 0 : 1;
    } finally {
      state.close();
    }
  } catch {
    terminal.report(
      "The verification could not be recorded. Check the configuration and Activity Log.",
    );
    return 1;
  }
}
