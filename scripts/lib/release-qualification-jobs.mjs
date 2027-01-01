// The same display names must bind the job and the result.
export const TREE_PROVEN_RELEASE_JOBS = Object.freeze([
  Object.freeze({
    output: "customer-shape",
    releaseJob: "Qualify staged Coding Workbench on customer shape",
    nightlyCheck: "Qualify staged Coding Workbench on macOS 26",
    workflowPath: ".github/workflows/coding-workbench-customer-shape.yml",
  }),
  Object.freeze({
    output: "native-boundary",
    releaseJob: "Prove the macOS native boundary / macOS native boundary from the model's shell",
    nightlyCheck: "macOS native boundary from the model's shell",
    workflowPath: ".github/workflows/macos-native-boundary.yml",
  }),
]);
