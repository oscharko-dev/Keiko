import { basename, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { privateJson } from "../jira-chat-lab/private-json.mjs";
import { checkedLabEvidence } from "./lab-evidence.mjs";
import { withLabLock } from "./lab-lock.mjs";
import {
  labFailure,
  labSessionSecrets,
  loadLabAuthorSession,
  loadLabSession,
  requireLab,
} from "./lab-session.mjs";
import { withResourceGuard } from "./resources.mjs";

function defaultFailure(error) {
  return { reason: labFailure(error) };
}

/** Do not print raw exceptions: they may contain a private path, URL, or credential. */
export async function runLabCommand(source, operation, run, failure = defaultFailure) {
  if (process.argv[1] === undefined || pathToFileURL(process.argv[1]).href !== source) return;
  try {
    const result = await run(process.argv.slice(2));
    console.log(JSON.stringify(checkedLabEvidence(result)));
    if (!result.passed) process.exitCode = 1;
  } catch (error) {
    const refused = { operation, passed: false, ...failure(error) };
    const safe = safeFailure(refused, operation);
    console.log(JSON.stringify(safe));
    process.exitCode = 1;
  }
}

function safeFailure(refused, operation) {
  try {
    return checkedLabEvidence(refused);
  } catch (error) {
    return checkedLabEvidence({ operation, passed: false, reason: labFailure(error) });
  }
}

/**
 * The lab file and line an unexpected failure came from, body-free: the first stack frame in one of
 * the lab directories, by file name only. A lab refusal keeps its own reason.
 */
export function labSourceFailure(error) {
  const stack = error instanceof Error ? (error.stack ?? "") : "";
  const frame = stack
    .split("\n")
    .map((line) => /\/testing\/(?:github|jira)-chat-lab\/([a-z0-9-]+)\.mjs:(\d+):/u.exec(line))
    .find((match) => match !== null);
  const line = Number(frame?.[2] ?? 0);
  return {
    reason: labFailure(error),
    ...(frame ? { sourceFile: frame[1], sourceLine: Number.isSafeInteger(line) ? line : 0 } : {}),
  };
}

export function browserFailure(source, ProofError) {
  const file = basename(fileURLToPath(source));
  return (error) => {
    const stack = error instanceof Error ? error.stack : undefined;
    const frame = stack?.split("\n").find((line) => line.includes(`/${file}:`));
    const line = Number(frame?.split(`/${file}:`)[1]?.split(":")[0] ?? 0);
    return {
      sourceLine: Number.isSafeInteger(line) ? line : 0,
      ...(error instanceof ProofError ? { reason: error.message } : {}),
    };
  };
}

export async function runReadReceipt(args, { operation, evidenceFile, usage, run }) {
  const [directory, mode] = args;
  requireLab(
    directory !== undefined &&
      (args.length === 1 || (args.length === 2 && mode === "--author-seed")),
    usage,
  );
  const draft = mode === "--author-seed";
  const session = draft ? loadLabAuthorSession(directory) : loadLabSession(directory);
  return withLabLock(session.directory, async () => {
    const data = await withResourceGuard((signal) => run(session, signal, draft));
    const result = checkedLabEvidence(
      { operation, passed: true, preflightComplete: !draft, ...data },
      labSessionSecrets(session),
    );
    privateJson(join(session.directory, evidenceFile), result);
    return result;
  });
}
