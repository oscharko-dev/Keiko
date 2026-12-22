import { describe, expect, it } from "vitest";
import {
  assertCustomerTagReceipt,
  customerTagReceipt,
} from "../testing/release-lab/customer-tag-evidence.mjs";

const identity = {
  commit: "a".repeat(40),
  runId: "123",
  attempt: "2",
  labVersion: "1+" + "a".repeat(12),
};
const version = "1.7.3";
const sha256 = "f".repeat(64);
const receipt = customerTagReceipt(identity, version, "456", sha256);
const binding = {
  commit: identity.commit,
  runId: 123,
  attempt: 2,
  version,
  artifactId: 456,
  sha256,
};

describe("customer qualification receipt", () => {
  it("binds the gate to the authorized tag-build attempt and exact staged bytes", () => {
    expect(() => assertCustomerTagReceipt(receipt, binding)).not.toThrow();
  });

  it.each([
    { attempt: "1" },
    { runId: "800" },
    { artifactId: "789" },
    { commit: "b".repeat(40) },
    { version: "1.7.2" },
    { sha256: null },
    { sha256: [sha256] },
    { sha256: "0".repeat(64) },
    { labVersion: "2+old" },
    { profileSkipped: true },
  ])("rejects a stale or unexpected receipt %j", (change) => {
    expect(() => assertCustomerTagReceipt({ ...receipt, ...change }, binding)).toThrow(
      "does not match the authorized tag-build npm root",
    );
  });

  it("refuses to create a receipt without a staged artifact or digest", () => {
    expect(() => customerTagReceipt(identity, version, "", sha256)).toThrow(
      "exact staged npm artifact",
    );
    expect(() => customerTagReceipt(identity, version, "456", [sha256])).toThrow(
      "exact staged npm artifact",
    );
  });
});
