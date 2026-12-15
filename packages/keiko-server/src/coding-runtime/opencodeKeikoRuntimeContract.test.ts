import { describe, expect, it } from "vitest";

import { OPENCODE_KEIKO_RUNTIME_CONTRACT_SHA256 } from "./opencodeKeikoRuntimeContract.js";

// #4698 review: a signed OpenCode update is bound to the Keiko runtime contract it was qualified
// under. This pin fails whenever an input of the contract moves (an endpoint, a CLI, configuration
// or plugin disposition, a retained-session bound, or the revision). When it fails, decide: if the
// change alters how Keiko launches, hooks or retains a runtime, raise the revision; either way
// update this pin, knowing that every signed approval qualified under the old digest stops admitting.
describe("Keiko runtime contract digest", () => {
  it("pins the contract signed updates are qualified under", () => {
    expect(OPENCODE_KEIKO_RUNTIME_CONTRACT_SHA256).toBe(
      "cccbff37c499e6ad250d339ac6ad35972efd4f42346489504996efa89c050688",
    );
  });
});
