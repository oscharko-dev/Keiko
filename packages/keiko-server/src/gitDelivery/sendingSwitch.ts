// The administrator's one switch over sending code out: `KEIKO_GIT_PUSH`. It is an organisation
// policy pack, so the Git window, Chat and the Workbench meet it in the one policy evaluation every
// push and every new pull request through Git delivery passes. Chat opens a pull request with its
// GitHub tool instead, which asks `gitSendingAllowed` itself, and so does a run before it proposes.
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import { GIT_DELIVERY_POLICY_SCHEMA_VERSION } from "@oscharko-dev/keiko-contracts/runtime/git-delivery-policy";
import type { GitDeliveryOrgPolicyPack } from "@oscharko-dev/keiko-contracts";
import type { ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import type { UiHandlerDeps } from "../deps.js";
import type { GitDeliveryTrustedPolicyPacks } from "./actionSheetProjection.js";

export type GitSendingSwitchState = "on" | "off" | "invalid";

/** Unset or empty allows sending. A value nobody can read counts as "off", never as "on". */
export function resolveGitSendingSwitch(value: string | undefined): GitSendingSwitchState {
  const parsed = value?.trim().toLowerCase() ?? "";
  if (parsed === "" || parsed === "on") return "on";
  return parsed === "off" ? "off" : "invalid";
}

export function gitSendingAllowed(deps: Pick<UiHandlerDeps, "env">): boolean {
  return resolveGitSendingSwitch(deps.env.KEIKO_GIT_PUSH) === "on";
}

const SENDING_OFF_PACK: GitDeliveryOrgPolicyPack = {
  schemaVersion: GIT_DELIVERY_POLICY_SCHEMA_VERSION,
  orgId: "administrator-setting",
  rules: [
    { actionKind: "push", decision: "blocked" },
    { actionKind: "pr-create", decision: "blocked" },
  ],
};

/** The packs an action is judged by, with the administrator's switch on top. It only tightens. */
export function withGitSendingSwitch(
  deps: Pick<UiHandlerDeps, "env">,
  packs: GitDeliveryTrustedPolicyPacks,
): GitDeliveryTrustedPolicyPacks {
  if (gitSendingAllowed(deps)) return packs;
  const configured = packs.orgPack;
  if (configured === undefined) return { ...packs, orgPack: SENDING_OFF_PACK };
  // The first rule of an action decides, so the switch's rules stand before the configured ones.
  return {
    ...packs,
    orgPack: { ...configured, rules: [...SENDING_OFF_PACK.rules, ...configured.rules] },
  };
}

const GIT_SENDING_SWITCH_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "git.delivery.sending-switch.resolved",
  category: "security",
  owner: "keiko-server",
  emitter: "gitDelivery/sendingSwitch.logGitSendingSwitchResolved",
  fields: {
    state: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["on", "off", "invalid"],
    },
  },
  causal: "none",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["git-delivery-authority"],
  proofIds: ["git.delivery.sending-switch.resolved.emitted-line"],
  releaseImpact: "patch",
});

export function logGitSendingSwitchResolved(
  sink: ServerLogSink,
  state: GitSendingSwitchState,
  correlationId: string,
): void {
  sink.write(
    activityLogEvent(
      GIT_SENDING_SWITCH_OPERATION,
      { level: state === "invalid" ? "warn" : "info", correlationId },
      { state },
    ),
  );
}
