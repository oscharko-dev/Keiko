import { mcpToolAction } from "@oscharko-dev/keiko-contracts/runtime/mcp-servers";
import {
  GITHUB_REPLY_TO_REVIEW_COMMENT,
  GITHUB_SUBMIT_REVIEW,
} from "@oscharko-dev/keiko-connectors/github-provider";

export const CODING_GITHUB_SERVER_NAME = "keiko-github";
export const GITHUB_NATIVE_CALL_FIELD = "__keikoGitHubNativeCall";
const WRITE_TOOLS: readonly string[] = [
  GITHUB_SUBMIT_REVIEW,
  GITHUB_REPLY_TO_REVIEW_COMMENT,
  "github.resolve-thread",
];
export const GITHUB_NATIVE_WRITE_ACTIONS = WRITE_TOOLS.map((tool) =>
  mcpToolAction(CODING_GITHUB_SERVER_NAME, tool),
);

export interface GitHubNativeCall {
  readonly sessionId: string;
  readonly messageId: string;
  readonly callId: string;
}

export function sameGitHubNativeCall(left: GitHubNativeCall, right: GitHubNativeCall): boolean {
  return (
    left.sessionId === right.sessionId &&
    left.messageId === right.messageId &&
    left.callId === right.callId
  );
}

function record(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : undefined;
}

function nativeId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 256;
}

export function gitHubNativeCallIdentity(value: unknown): GitHubNativeCall | undefined {
  const entry = record(value);
  if (entry === undefined) return undefined;
  const { sessionId, messageId, callId } = entry;
  return nativeId(sessionId) && nativeId(messageId) && nativeId(callId)
    ? { sessionId, messageId, callId }
    : undefined;
}

function writeTool(value: unknown): boolean {
  return typeof value === "string" && WRITE_TOOLS.includes(value);
}

function releaseNativeCallBinding(message: unknown):
  | {
      readonly identity: GitHubNativeCall;
      readonly body: string;
    }
  | undefined {
  const frame = record(message);
  const params = record(frame?.params);
  if (frame?.method !== "tools/call" || params === undefined || !writeTool(params.name))
    return undefined;
  const args = record(params.arguments);
  if (args === undefined) return undefined;
  const { [GITHUB_NATIVE_CALL_FIELD]: rawIdentity, ...argumentsValue } = args;
  const identity = gitHubNativeCallIdentity(rawIdentity);
  if (
    identity === undefined ||
    record(params._meta)?.["ai.opencode/sessionID"] !== identity.sessionId
  )
    return undefined;
  return {
    identity,
    body: JSON.stringify({ ...frame, params: { ...params, arguments: argumentsValue } }),
  };
}

/** The credential relay already bounds and authenticates this request. Strip the producer's
 * identity before the SDK validates the unchanged model-facing tool schema and arguments. */
export async function bindGitHubNativeCall(
  request: Request,
  recordInvalidJson?: () => void,
): Promise<{
  readonly request: Request;
  readonly identity?: GitHubNativeCall;
}> {
  if (request.method !== "POST") return { request };
  let input: unknown;
  try {
    input = await request.clone().json();
  } catch {
    // The existing MCP SDK owns rejection of malformed JSON.
    recordInvalidJson?.();
    return { request };
  }
  const binding = releaseNativeCallBinding(input);
  if (binding === undefined) return { request };
  const headers = new Headers(request.headers);
  headers.delete("content-length");
  return {
    request: new Request(request, { method: "POST", headers, body: binding.body }),
    identity: binding.identity,
  };
}
