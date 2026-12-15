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
      "29666631f0d1b0a3a5c5e61111fb12f628d5e0218ef263e0f7310e281115daa5",
    );
  });
});
