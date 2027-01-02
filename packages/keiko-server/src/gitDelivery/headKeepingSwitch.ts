// A finished Workbench run offers Undo for a while, and that offer holds its checkout against every
// operation that writes a file (#3904). A switch to a branch at the checked-out commit writes none:
// only HEAD's name changes, so it runs beside the offer like a commit does.

import { isSafeGitRefName } from "@oscharko-dev/keiko-contracts/runtime/git-repository";
import type { WorkspaceInfo } from "@oscharko-dev/keiko-workspace";
import type { GitMutationCommand } from "@oscharko-dev/keiko-tools";
import {
  readGitHeadIfBorn,
  readGitLocalBranchTip,
} from "@oscharko-dev/keiko-tools/internal/git-mutation";
import type { ReserveCodingCheckout } from "../coding-runtime/codingRunAdmission.js";

// Keiko reads no ref under a name outside its safe set, so no workspace binding can follow a switch
// to one: such a switch keeps the strict claim, although Git itself accepts the name.

/** Whether `commit` is the commit HEAD stands on; an unborn HEAD stands on none. */
async function headStandsAt(
  workspace: WorkspaceInfo,
  commit: string | undefined,
  signal: AbortSignal | undefined,
): Promise<boolean> {
  if (commit === undefined) return false;
  return (await readGitHeadIfBorn({ workspace, ...(signal ? { signal } : {}) })) === commit;
}

/** Whether the new branch can be switched to without writing a file: it starts where HEAD stands. */
export async function createdBranchKeepsFiles(
  branchName: string,
  startPoint: string | undefined,
  workspace: WorkspaceInfo,
): Promise<boolean> {
  return isSafeGitRefName(branchName) && (await headStandsAt(workspace, startPoint, undefined));
}

/** Whether this command is a branch switch that leaves every file and the index as they are. */
export async function switchKeepsFiles(
  command: GitMutationCommand,
  workspace: WorkspaceInfo,
  signal: AbortSignal | undefined,
): Promise<boolean> {
  if (command.kind !== "branch-switch" || !isSafeGitRefName(command.branchName)) return false;
  const deps = { workspace, ...(signal ? { signal } : {}) };
  const tip = await readGitLocalBranchTip(deps, command.branchName);
  return await headStandsAt(workspace, tip, signal);
}

/** Why a switch that is about to follow cannot take the checkout, or `undefined` when it can. */
export type SwitchHold = "checkout-busy" | "offered-undo";

export function switchHold(
  reserve: ReserveCodingCheckout,
  repositoryRoot: string,
  keepsFiles: boolean,
): SwitchHold | undefined {
  const claim = reserve(repositoryRoot, keepsFiles ? { leavesFiles: true } : undefined);
  if (claim !== undefined) {
    claim();
    return undefined;
  }
  if (keepsFiles) return "checkout-busy";
  // Only an offered Undo lets an operation through that writes no file.
  const light = reserve(repositoryRoot, { leavesFiles: true });
  light?.();
  return light === undefined ? "checkout-busy" : "offered-undo";
}
