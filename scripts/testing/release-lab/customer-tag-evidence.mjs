const ID = /^[1-9]\d*$/u;
const SHA256 = /^[a-f0-9]{64}$/u;
const LAB_VERSION = /^[1-9]\d*\+[a-f0-9]{12}$/u;

export function customerTagReceipt(identity, version, artifactId, sha256) {
  if (
    typeof artifactId !== "string" ||
    !ID.test(artifactId) ||
    typeof sha256 !== "string" ||
    !SHA256.test(sha256)
  ) {
    throw new Error("customer qualification requires the exact staged npm artifact");
  }
  return { schemaVersion: 1, ...identity, version, artifactId, sha256 };
}

/** Bind the gate's successful, authenticated artifact to the npm root already verified by publish. */
export function assertCustomerTagReceipt(
  receipt,
  { commit, runId, attempt, version, artifactId, sha256 },
) {
  const identity = {
    commit,
    runId: String(runId),
    attempt: String(attempt),
    labVersion: receipt?.labVersion,
  };
  const expected = customerTagReceipt(identity, version, String(artifactId), sha256);
  if (
    receipt === null ||
    typeof receipt !== "object" ||
    typeof receipt.labVersion !== "string" ||
    !LAB_VERSION.test(receipt.labVersion) ||
    Object.keys(receipt).length !== Object.keys(expected).length ||
    Object.entries(expected).some(([key, value]) => receipt[key] !== value)
  ) {
    throw new Error(
      "customer qualification receipt does not match the authorized tag-build npm root",
    );
  }
}
