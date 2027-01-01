import { describe, expect, it } from "vitest";
import { evaluateGitPolicy } from "@oscharko-dev/keiko-contracts/runtime/git-delivery-policy";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../../tests/support/activity-log-proof.js";
import { captureActivityLog } from "../activityLogCapture.test-support.js";
import {
  gitSendingAllowed,
  logGitSendingSwitchResolved,
  resolveGitSendingSwitch,
  withGitSendingSwitch,
} from "./sendingSwitch.js";
import { KEIKO_DEFAULT_PR_POLICY_PACK } from "./prExecution.js";
import { KEIKO_DEFAULT_PUBLISH_POLICY_PACK } from "./pushExecution.js";

const PUSH = { repoPack: KEIKO_DEFAULT_PUBLISH_POLICY_PACK };
const PULL_REQUEST = { repoPack: KEIKO_DEFAULT_PR_POLICY_PACK };

function outcome(
  value: string | undefined,
  packs: Parameters<typeof withGitSendingSwitch>[1],
  actionKind: "push" | "pr-create" | "pr-update",
): string {
  const env = value === undefined ? {} : { KEIKO_GIT_PUSH: value };
  const judged = withGitSendingSwitch({ env }, packs);
  return evaluateGitPolicy(judged.orgPack, judged.repoPack, {
    actionKind,
    targetBranchName: "dev",
    activeProviderCapabilities: [],
  }).outcome;
}

describe("the administrator's switch KEIKO_GIT_PUSH", () => {
  it.each([
    [undefined, "on"],
    ["", "on"],
    ["  ", "on"],
    [" ON ", "on"],
    ["Off", "off"],
    ["0", "invalid"],
    ["true", "invalid"],
    ["o\u0440", "invalid"],
  ] as const)("reads %j as %s", (value, state) => {
    expect(resolveGitSendingSwitch(value)).toBe(state);
    expect(gitSendingAllowed({ env: value === undefined ? {} : { KEIKO_GIT_PUSH: value } })).toBe(
      state === "on",
    );
  });

  it("changes nothing while sending is allowed", () => {
    expect(withGitSendingSwitch({ env: {} }, PUSH)).toBe(PUSH);
    expect(outcome(undefined, PUSH, "push")).toBe("constrained");
    expect(outcome("on", PULL_REQUEST, "pr-create")).toBe("constrained");
  });

  it.each(["off", "false"])(
    "blocks a push and a new pull request for %j, nothing else",
    (value) => {
      expect(outcome(value, PUSH, "push")).toBe("blocked");
      expect(outcome(value, PULL_REQUEST, "pr-create")).toBe("blocked");
      expect(outcome(value, PULL_REQUEST, "pr-update")).toBe("constrained");
    },
  );

  it("stands above a configured organisation pack that would allow the push", () => {
    const orgPack = {
      schemaVersion: "1" as const,
      orgId: "configured",
      rules: [{ actionKind: "push" as const, decision: "allowed" as const }],
    };
    expect(outcome("off", { ...PUSH, orgPack }, "push")).toBe("blocked");
  });

  it.each([
    ["on", "info"],
    ["off", "info"],
    ["invalid", "warn"],
  ] as const)("says at the start that it is %s", (state, level) => {
    const activity = captureActivityLog();
    logGitSendingSwitchResolved(activity.sink, state, "corr-start");
    expect(activity.events[0]).toMatchObject({ level });
    expect(
      expectActivityLogProof(
        "git.delivery.sending-switch.resolved.emitted-line",
        formatActivityLogProofLine(activity.events[0] ?? {}),
      ),
    ).toMatchObject({ state });
  });
});
