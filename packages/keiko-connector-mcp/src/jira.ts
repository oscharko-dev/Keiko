#!/usr/bin/env node
import process from "node:process";
import { createInterface } from "node:readline/promises";
import { runConnector } from "./application.js";
import { jiraConfig } from "./config.js";
import { runJiraMaintenance } from "./jira-maintenance.js";
import { composeJira } from "./jira-provider.js";

async function confirmNoEffect(attemptDigest: string): Promise<boolean> {
  const terminal = createInterface({ input: process.stdin, output: process.stderr });
  try {
    const answer = await terminal.question(
      `Independently verify that Jira applied no effect for attempt ${attemptDigest}.\nType the full attempt digest to record that finding: `,
    );
    return answer === attemptDigest;
  } finally {
    terminal.close();
  }
}

const args = process.argv.slice(2);
const digest = args[3];
if (args.length === 4 && args[2] === "--record-no-effect" && digest !== undefined) {
  process.exitCode = await runJiraMaintenance(args.slice(0, 2), digest, {
    interactive: process.stdin.isTTY && process.stderr.isTTY,
    confirm: confirmNoEffect,
    report: (message): void => {
      process.stderr.write(`Keiko connector: ${message}\n`);
    },
  });
} else {
  await runConnector("jira", jiraConfig, composeJira);
}
