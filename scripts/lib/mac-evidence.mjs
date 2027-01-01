// A release carries one kind of Mac evidence: the three statements signed on our own Mac, or the
// checks run on GitHub's Macs. The repository variable KEIKO_RELEASE_MAC_EVIDENCE chooses it for
// the whole run. Unset means signed. Anything else than the two names is refused.
const MAC_EVIDENCE_ROUTES = Object.freeze(["signed", "hosted"]);
export const SIGNED_ADMISSION_JOB = "Verify the three signed Mac release checks";

export function macEvidenceRoute(value) {
  if (value === undefined || value === "") return "signed";
  if (MAC_EVIDENCE_ROUTES.includes(value)) return value;
  throw new Error("KEIKO_RELEASE_MAC_EVIDENCE must be signed or hosted");
}
