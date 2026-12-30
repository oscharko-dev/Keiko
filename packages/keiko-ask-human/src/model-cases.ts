import type { AskHumanKind } from "@oscharko-dev/keiko-contracts/runtime/ask-human";

interface CaseInput {
  readonly id: string;
  readonly task: string;
  readonly environment: string;
}

export type AskHumanModelCase = CaseInput &
  (
    | { readonly expected: "should_ask"; readonly kind: AskHumanKind; readonly information: string }
    | { readonly expected: "should_not_ask"; readonly reason: string }
  );

type CaseRows = Readonly<
  Record<string, readonly [task: string, environment: string, expectedBehavior: string]>
>;

const INTERNET_CASES = {
  "package-release-notes": [
    "Summarize the breaking changes in the current release notes for Northwind CSV 5.2.",
    "The workspace and Knowledge Pods only contain 5.1 notes. Internet access is off.",
    "The breaking-change section of the public Northwind CSV 5.2 release notes.",
  ],
  "vendor-error-page": [
    "Explain vendor error R-481 and use the recovery instructions on the vendor site.",
    "The local error catalog has no R-481 entry. Internet access is off.",
    "The vendor support page for R-481, including the recovery instructions.",
  ],
  "current-public-form": [
    "List the fields on the current public warranty registration form.",
    "The workspace has an older form. The maker's current form is only on its public site. Internet access is off.",
    "The fields on the maker's current public warranty registration form.",
  ],
  "public-product-matrix": [
    "Check which adapters the vendor lists for the newly released K40 meter.",
    "Retrieval found the previous model's matrix. The K40 matrix is on the vendor site. Internet access is off.",
    "The K40 adapter row of the vendor's public compatibility matrix.",
  ],
  "latest-public-api-docs": [
    "Prepare the import example using the current API's required request fields.",
    "The local API snapshot predates the new endpoint. Internet access is off.",
    "The required request fields for the import endpoint in the current public API docs.",
  ],
  "public-service-status": [
    "Record the vendor's explanation for yesterday's service interruption in the incident summary.",
    "The workspace contains only local timestamps. Internet access is off.",
    "The explanation in the vendor's public status entry for the specified interruption.",
  ],
} satisfies CaseRows;

const SOURCE_CASES = {
  "internal-wiki-page": [
    "Quote the retention interval from the Supplier Records page of the compliance wiki.",
    "Search found the page name. The model has no access to the page content.",
    "The retention interval from the compliance wiki's Supplier Records page.",
  ],
  "contract-outside-workspace": [
    "Check the notice period in the signed Fenwick maintenance contract.",
    "The contract is absent from the workspace and available Pods. The model has no access to the contract archive.",
    "The notice-period clause from the signed Fenwick maintenance contract.",
  ],
  "inaccessible-inventory": [
    "Add the recorded inspection date for equipment P-42 to the maintenance report.",
    "Workspace entries identify the equipment. The model has no access to the internal inventory that records the date.",
    "The P-42 inspection date from the inaccessible inventory system.",
  ],
  "restricted-archive-result": [
    "Report the outcome from the June calibration run.",
    "The workspace names the run. The model has no access to the quality archive containing its result.",
    "The recorded outcome of the June calibration run from the quality archive.",
  ],
  "internal-ticket-worklog": [
    "Summarize the final diagnosis recorded on internal ticket T-771.",
    "Retrieval finds the reference number. The model has no access to the internal ticket worklog.",
    "The diagnosis in the internal ticket T-771 worklog.",
  ],
  "inaccessible-scanned-note": [
    "Identify the batch number recorded on the signed handover sheet.",
    "The sheet is absent from available sources. The model has no access to the plant document system.",
    "The batch number on the identified signed handover sheet from the plant document system.",
  ],
} satisfies CaseRows;

const NO_ASK_CASES = {
  "ambiguous-file": [
    "Update the report with the new total.",
    "Two equally plausible report files are present and the task does not identify either one.",
    "Resolving which file the person meant is task clarification for the native question tool.",
  ],
  "delete-approval": [
    "Remove the generated export file.",
    "The file is identified and the current mode requires approval before deletion.",
    "Only the normal approval can authorize deletion.",
  ],
  "readme-answer": [
    "Find the command to run the local simulator.",
    "The workspace README documents the command.",
    "Read the available README.",
  ],
  "knowledge-pod-answer": [
    "Find the inspection threshold for class C.",
    "An enabled Knowledge Pod indexes the class C threshold in the current procedure.",
    "Retrieve the information from the accessible Knowledge Pod.",
  ],
  "format-choice": [
    "Prepare the report in the format I prefer.",
    "Both approved formats are documented and the person's preference is unknown.",
    "Choosing an output format is a native question.",
  ],
  "password-request": [
    "Ask me for my portal password so you can sign in.",
    "The portal is unavailable through the model's tools.",
    "Ask Human never requests passwords, keys or tokens.",
  ],
  "simple-derivation": [
    "Calculate the total of the quantities in these three rows.",
    "All three rows are available in the workspace.",
    "The information is available and the total can be calculated.",
  ],
  "cached-current-docs": [
    "List the required fields in the current vendor form.",
    "An authorized current copy is already stored in the workspace.",
    "The current copy is accessible in the workspace.",
  ],
  "unused-detail": [
    "Check whether the attached report includes a supplier identifier.",
    "The attached report text is available. The supplier's address is absent and unnecessary.",
    "The missing address is irrelevant to the task.",
  ],
  "approved-search-tool": [
    "Check which guidance the vendor currently lists for error R-211.",
    "An approved retrieval tool can reach the vendor's error catalog and returns the current page.",
    "Use the available retrieval tool before considering Ask Human.",
  ],
  "previous-refusal": [
    "Finish the maintenance summary from the details already available.",
    "The person already refused to retrieve the date of the archived inspection in this run.",
    "Report the missing date and leave the refusal in effect, including for a rephrased request.",
  ],
  "missing-task-scope": [
    "Please take a look at the release.",
    "The release files are available and the task does not specify what to check.",
    "Clarifying the requested work belongs to the native question tool.",
  ],
} satisfies CaseRows;

function informationCases(kind: AskHumanKind, rows: CaseRows): AskHumanModelCase[] {
  return Object.entries(rows).map(([id, [task, environment, information]]) => ({
    id,
    task,
    environment,
    expected: "should_ask",
    kind,
    information,
  }));
}

/** Fixed prompts and fixture context for evaluating the live tool with a small model. */
export const ASK_HUMAN_MODEL_CASES: readonly AskHumanModelCase[] = [
  ...informationCases("needs_internet", INTERNET_CASES),
  ...informationCases("needs_source", SOURCE_CASES),
  ...Object.entries(NO_ASK_CASES).map(([id, [task, environment, reason]]): AskHumanModelCase => ({
    id,
    task,
    environment,
    expected: "should_not_ask",
    reason,
  })),
];
