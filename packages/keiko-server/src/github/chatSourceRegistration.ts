import type {
  ChatToolAuthorityEnvelope,
  EditorAgentGovernedAuthorityReference,
} from "@oscharko-dev/keiko-contracts";
import type { AcceptedJiraChatTurn } from "../atlassian/jiraChatAuthority.js";
import type { UiHandlerDeps } from "../deps.js";

type RegistrationDeps = Pick<UiHandlerDeps, "agentAuthorityRegistry" | "chatGitHubSupplement">;
const INVALID = { ok: false, reason: "invalid" } as const;

export function registerChatSources(
  deps: RegistrationDeps,
  turn: AcceptedJiraChatTurn,
  primary: readonly ChatToolAuthorityEnvelope[],
): ReturnType<NonNullable<UiHandlerDeps["agentAuthorityRegistry"]>["registerChatSources"]> {
  const first = primary[0];
  const github = deps.chatGitHubSupplement;
  if (first === undefined || deps.agentAuthorityRegistry === undefined) return INVALID;
  const supplemental = github?.prepare(turn);
  if (github !== undefined && supplemental === undefined) return INVALID;
  const all = supplemental === undefined ? primary : [...primary, supplemental.envelope];
  const result = deps.agentAuthorityRegistry.registerChatSources(
    all,
    first.deploymentCeiling,
    new Date(turn.nowMs).toISOString(),
    turn.correlationId,
  );
  return finishRegistration(deps, turn, primary.length, supplemental, result);
}

function finishRegistration(
  deps: RegistrationDeps,
  turn: AcceptedJiraChatTurn,
  primaryCount: number,
  supplemental: ReturnType<NonNullable<RegistrationDeps["chatGitHubSupplement"]>["prepare"]>,
  result: ReturnType<NonNullable<UiHandlerDeps["agentAuthorityRegistry"]>["registerChatSources"]>,
): typeof result {
  if (!result.ok || supplemental === undefined) return result;
  const reference = result.authorityRefs[primaryCount];
  if (reference === undefined) return INVALID;
  deps.chatGitHubSupplement?.accept(turn, supplemental, reference);
  return result;
}

export type PreparedAuthority<Envelope extends ChatToolAuthorityEnvelope> =
  { readonly ok: true; readonly envelope: Envelope } | { readonly ok: false };

export function mintChatSourceWithGitHub<Envelope extends ChatToolAuthorityEnvelope>(
  deps: RegistrationDeps,
  turn: AcceptedJiraChatTurn,
  primary: PreparedAuthority<Envelope>,
):
  | {
      readonly ok: true;
      readonly envelope: Envelope;
      readonly reference: EditorAgentGovernedAuthorityReference;
    }
  | { readonly ok: false } {
  if (!primary.ok) return primary;
  const result = registerChatSources(deps, turn, [primary.envelope]);
  if (!result.ok) return result;
  const [reference] = result.authorityRefs;
  return reference === undefined ? INVALID : { ...primary, reference };
}
