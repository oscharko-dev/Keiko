import { withLabLock } from "./lab-lock.mjs";
import { labFailure } from "./lab-session.mjs";
import { withResourceGuard } from "./resources.mjs";
import { ledgerFixture } from "./release2-chat-git-fixtures.mjs";
import { conflictWalk, readsWalk } from "./release2-chat-git-reads.mjs";
import { beyondWalk, initWalk, writesWalk } from "./release2-chat-git-writes.mjs";
import { withGitChat } from "./release2-git-chat.mjs";
import {
  localGatewayConfig,
  privateWorkFolder,
  repositoryBuild,
  runWalkCommand,
  safeMessage,
  sealReceipt,
  walkLog,
} from "./release2-walk-support.mjs";

/**
 * Release 2 (#4615) walk: the Chat Git parity table in a repository-bound Chat with a verified
 * local model. Reads run once; every write runs in every access mode asked for. Each effect is read
 * back with separate Git commands. Body-free output only.
 */

const USAGE =
  "usage: node scripts/testing/github-chat-lab/release2-chat-git.mjs <session> [governed-assist] [supervised-coding] [autonomous-delivery] [--no-reads] [--no-beyond] [--model=<id>]";
const SHAPE = { modes: "filter", flags: ["--no-reads", "--no-beyond"] };

async function modeRows(options, mode, { work, f }, rows, { withReads, beyond }) {
  await withGitChat(options, f.repo, mode, async (run) => {
    if (withReads) await readsWalk(run, f, rows);
    await writesWalk(run, mode, f, rows);
    if (withReads) await conflictWalk(run, mode, f, rows);
  });
  await initWalk(options, mode, work, rows);
  if (beyond) await beyondWalk(options, mode, work, rows, withReads);
}

async function walkMode(options, mode, scope) {
  const { root, tracker } = options;
  const work = privateWorkFolder(root, `release2-chat-git-work-${mode}`);
  const f = ledgerFixture(work);
  const rows = [];
  try {
    await modeRows(options, mode, { work, f }, rows, scope);
  } catch (error) {
    rows.push({ row: tracker.phase, passed: false, interrupted: true, reason: labFailure(error) });
    walkLog({
      phase: tracker.phase,
      mode,
      outcome: "interrupted",
      reason: labFailure(error),
      message: safeMessage(error, [[root, "<lab>"]], 400),
    });
  }
  const receipt = {
    issue: 4615,
    build: options.build,
    model: options.modelId,
    mode,
    rows,
    passed: rows.every((row) => row.passed),
  };
  sealReceipt(root, `release-2-4615-chat-git-${mode}-evidence.json`, receipt);
  walkLog({
    phase: "receipt",
    mode,
    passed: receipt.passed,
    rows: rows.length,
    failed: rows.filter((row) => !row.passed).map((row) => row.row),
    digest: receipt.digest,
  });
  if (!receipt.passed) process.exitCode = 1;
}

async function main({ root, model, modes, flags, tracker }) {
  await withLabLock(root, () =>
    withResourceGuard(async (signal) => {
      tracker.phase = "model-probe";
      const config = await localGatewayConfig(model);
      signal.throwIfAborted();
      const options = {
        root,
        tracker,
        config,
        modelId: model,
        prefix: "release2-chatgit-4615",
        build: repositoryBuild(),
      };
      for (const [index, mode] of modes.entries()) {
        signal.throwIfAborted();
        await walkMode(options, mode, {
          withReads: index === 0 && !flags.has("--no-reads"),
          beyond: !flags.has("--no-beyond"),
        });
      }
    }),
  );
}

await runWalkCommand(import.meta.url, { usage: USAGE, shape: SHAPE, run: main });
