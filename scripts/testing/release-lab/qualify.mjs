#!/usr/bin/env node
import { parseArgs } from "node:util";
import { isLabEntryPoint } from "./entry-point.mjs";
import { check } from "./desktop/proof.mjs";
import { takeModelCredentials } from "./models/observed-model.mjs";
import { caseReport, nativeFoldersReport } from "./qualification/dispatch.mjs";
import {
  installed,
  privateFailureCapture,
  recordReceipt,
  requireFreshReceipt,
  requireUnchangedInstallations,
  writeFailureDiagnostics,
} from "./qualification/installed.mjs";

const fields = {
  findings: ["artifact", "receipt"],
  pair: ["case", "mac", "windows"],
  cases: ["case", "artifact", "previous", "profile", "evidence"],
  "native-folders": ["case", "evidence"],
  calibration: ["affected", "fixed"],
  tier: ["artifact", "grep", "scope"],
};

const caseCommands = {
  cases: caseReport,
  "native-folders": nativeFoldersReport,
};

function parse(args) {
  const [command, ...rest] = args;
  check(Object.hasOwn(fields, command), "unknown-command");
  const options = Object.fromEntries(
    ["out", ...fields[command]].map((key) => [
      key,
      { type: "string", multiple: ["case", "receipt"].includes(key) },
    ]),
  );
  const { values, tokens } = parseArgs({ args: rest, options, tokens: true });
  const unique = tokens
    .filter((token) => !["case", "receipt"].includes(token.name))
    .map((token) => token.name);
  check(new Set(unique).size === unique.length && values.out, "invalid-arguments");
  return { command, values };
}

async function evaluate(command, values, context) {
  if (command === "findings") {
    const candidate = installed(values.artifact);
    const { customerFindings } = await import("./qualification/regressions.mjs");
    const result = await customerFindings(candidate, values.receipt ?? []);
    requireUnchangedInstallations(candidate);
    return result;
  }
  if (command === "pair")
    return (await import("./qualification/desktop-pair.mjs")).desktopPair(values);
  if (Object.hasOwn(caseCommands, command)) return caseCommands[command](values, context);
  if (command === "calibration") {
    const { calibratePdf } = await import("./qualification/pdf-regression.mjs");
    const affected = installed(values.affected);
    const fixed = installed(values.fixed);
    const result = await calibratePdf(affected, fixed);
    requireUnchangedInstallations(affected, fixed);
    return { ...result, passed: true };
  }
  const { tierOne } = await import("./qualification/tier-one.mjs");
  const scope = values.scope ?? "catalogue";
  check(["catalogue", "selection"].includes(scope), "invalid-scope");
  const grep = values.grep ?? (scope === "selection" ? "@smoke" : undefined);
  const candidate = installed(values.artifact);
  const result = await tierOne(candidate, grep);
  requireUnchangedInstallations(candidate);
  return {
    ...result,
    scope,
    passed: scope === "catalogue" ? result.catalogueExecuted : result.selectedPassed,
  };
}

export async function main(args) {
  const { command, values } = parse(args);
  requireFreshReceipt(values.out);
  const modelCredentials = command === "cases" ? takeModelCredentials(process.env) : {};
  const capture = privateFailureCapture(Object.values(modelCredentials));
  const context = { modelCredentials, recordFailure: capture.record };
  try {
    const result = await capture.run(() => evaluate(command, values, context));
    recordReceipt(values.out, result);
    return result.passed ? 0 : 1;
  } catch (error) {
    capture.record({ command }, error);
    throw error;
  } finally {
    if (writeFailureDiagnostics(capture, values.out) === "withheld")
      process.stderr.write(
        "FAIL private release diagnostics withheld because output custody could not be established\n",
      );
  }
}

if (isLabEntryPoint(import.meta.url)) {
  try {
    process.exitCode = await main(process.argv.slice(2));
    process.stdout.write(
      process.exitCode === 0
        ? "PASS selected release checks\n"
        : "FAIL incomplete release checks\n",
    );
  } catch {
    process.stderr.write("FAIL release lab could not produce a trustworthy receipt\n");
    process.exitCode = 2;
  }
}
