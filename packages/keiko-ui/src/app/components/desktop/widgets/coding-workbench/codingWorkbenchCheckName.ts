import type { VerifiedCommitCheckPackage } from "@oscharko-dev/keiko-contracts/runtime/verified-commit";

import type { CodingWorkbenchTranslate } from "./coding-workbench-i18n";

/** A check as a person reads it: its name, and the package folder where it is known. */
export function checkName(
  t: CodingWorkbenchTranslate,
  {
    kind,
    packageDir,
  }: Pick<VerifiedCommitCheckPackage, "kind"> & Partial<VerifiedCommitCheckPackage>,
): string {
  const check = t(`codingWorkbench.verification.verifier.${kind}`);
  if (packageDir === undefined) return check;
  const root = t("codingWorkbench.commitResult.redCheck.projectRoot");
  return `${check} (${packageDir === "." ? root : packageDir})`;
}
