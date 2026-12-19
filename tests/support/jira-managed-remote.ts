import { expect } from "vitest";
import type {
  AtlassianHttpBodyRequest,
  AtlassianHttpBodyResult,
} from "@oscharko-dev/keiko-connectors";
import type { JiraMutationRequest } from "../../packages/keiko-connectors/src/jira-managed-mutation-metadata.js";
import type {
  AtlassianWriteHttpMethod,
  AtlassianWriteHttpOutcome,
} from "../../packages/keiko-connectors/src/atlassian-write-http.js";

export function field(id: string, type: string, required = false): Record<string, unknown> {
  return { fieldId: id, name: id, required, operations: ["set"], schema: { type, system: id } };
}
export const REQUIRED_CUSTOM = {
  ...field("customfield_10000", "string", true),
  schema: { type: "string", custom: "com.atlassian.jira.plugin.system.customfieldtypes:textfield" },
};
export const LABEL_FIELD = {
  ...field("labels", "array"),
  operations: ["set", "add", "remove"],
  schema: { type: "array", items: "string", system: "labels" },
};
export const LINKS_FIELD = {
  ...field("issuelinks", "array"),
  operations: ["add"],
  schema: { type: "array", items: "issuelinks", system: "issuelinks" },
};
export const FIELDS: readonly Record<string, unknown>[] = [
  field("project", "project", true),
  field("issuetype", "issuetype", true),
  field("summary", "string", true),
  REQUIRED_CUSTOM,
];
export function response(body: unknown, status = 200): AtlassianHttpBodyResult {
  const bodyText = body === undefined ? "" : JSON.stringify(body);
  return {
    kind: "response",
    status,
    bodyText,
    bodyBytes: Buffer.byteLength(bodyText),
    truncated: false,
  };
}
/** A native-port outcome as the transport returns it: the observed payload, or a bare failure status. */
export function nativeOutcomeResponse(result: AtlassianWriteHttpOutcome): AtlassianHttpBodyResult {
  return result.ok
    ? response(result.items ?? result.body, result.status)
    : response({}, result.httpStatus ?? 503);
}
/** Asserts the serialized native write is exactly the reviewed one, then hands its known body on;
 * a request for any other target is left unhandled. */
export async function sendReviewedNativeWrite(
  plan: {
    readonly request: AtlassianHttpBodyRequest;
    readonly root: string;
    readonly selected: { readonly path: string; readonly method: AtlassianWriteHttpMethod };
    readonly body: Parameters<JiraMutationRequest>[2];
    readonly experimental: true | undefined;
    readonly writeCount: number;
  },
  port: JiraMutationRequest,
): Promise<AtlassianHttpBodyResult | undefined> {
  const url = new URL(plan.request.url);
  if (`${url.pathname}${url.search}` !== `${plan.root}/${plan.selected.path}`) return undefined;
  expect(plan.request.method).toBe(plan.selected.method);
  expect(plan.request.jiraExperimental).toBe(plan.experimental);
  expect(plan.request.bodyJson).toBe(
    plan.body === undefined ? undefined : JSON.stringify(plan.body),
  );
  expect(plan.writeCount).toBe(1);
  return nativeOutcomeResponse(
    await port(plan.selected.path, plan.selected.method, plan.body, "none"),
  );
}
export interface ReviewedAgileTransport<Snapshot> {
  readonly snapshot: Snapshot;
  readonly read: (
    request: AtlassianHttpBodyRequest,
  ) => Promise<AtlassianHttpBodyResult | undefined>;
  readonly write: (
    request: AtlassianHttpBodyRequest,
  ) => Promise<AtlassianHttpBodyResult | undefined>;
}
/** A transport whose single write must be the reviewed one; reads are the caller's own. */
export function reviewedAgileTransport<Snapshot>(
  plan: Omit<Parameters<typeof sendReviewedNativeWrite>[0], "request" | "writeCount"> & {
    readonly snapshot: Snapshot;
    readonly read: ReviewedAgileTransport<Snapshot>["read"];
    readonly port: JiraMutationRequest;
  },
): ReviewedAgileTransport<Snapshot> {
  let writes = 0;
  return {
    snapshot: plan.snapshot,
    read: plan.read,
    write: (request) =>
      sendReviewedNativeWrite({ ...plan, request, writeCount: ++writes }, plan.port),
  };
}
export interface SyntheticJira {
  fields: Record<string, unknown>;
  comment: string;
}
/** The instance's own attachment switch and upload limit (#4176). */
export const SYNTHETIC_UPLOAD_LIMIT = 1_048_576;
/** The metadata routes: attachment switch, create/edit screens and the available transitions. */
function fixtureMetadataRead(path: string): AtlassianHttpBodyResult | undefined {
  if (path.endsWith("/attachment/meta"))
    return response({ enabled: true, uploadLimit: SYNTHETIC_UPLOAD_LIMIT });
  if (path.includes("createmeta"))
    return response({ values: FIELDS, start: 0, size: 100, last: true, total: FIELDS.length });
  if (path.endsWith("editmeta"))
    return response({
      fields: {
        summary: field("summary", "string"),
        assignee: field("assignee", "user"),
        labels: LABEL_FIELD,
        issuelinks: LINKS_FIELD,
      },
    });
  if (path.endsWith("transitions"))
    return response({
      transitions: [{ id: "31", to: { id: "3" }, fields: { customfield_10000: REQUIRED_CUSTOM } }],
    });
  return undefined;
}
/**
 * The issue types the synthetic project lists, as Jira always does (#4354): every name and numeric id
 * the fixtures' templates use resolves to one of them, so no template reads as naming a type nobody sees.
 */
export const FIXTURE_PROJECT_ISSUE_TYPES = [
  { id: "10000", name: "Epic" },
  { id: "10001", name: "Story" },
  { id: "10002", name: "Task" },
  { id: "10003", name: "Sub-task" },
  { id: "1", name: "Bug" },
  { id: "2", name: "Improvement" },
  { id: "3", name: "New Feature" },
  { id: "4", name: "Type 4" },
  { id: "5", name: "Type 5" },
  { id: "7", name: "Type 7" },
];
/** The identity a creation is judged by: a template governs a project and an issue type (#4354). */
function fixtureIdentityRead(path: string): AtlassianHttpBodyResult | undefined {
  const project = /\/project\/([A-Za-z0-9_]{1,40})$/u.exec(path);
  if (project?.[1] !== undefined)
    return response({
      id: "10000",
      key: /^\d+$/u.test(project[1]) ? "SYN" : project[1],
      issueTypes: FIXTURE_PROJECT_ISSUE_TYPES,
    });
  const issueType = /\/issuetype\/(\d{1,10})$/u.exec(path);
  return issueType === null ? undefined : response({ id: issueType[1], name: "Task" });
}
export function fixtureRead(path: string, state: SyntheticJira): AtlassianHttpBodyResult {
  const routed = fixtureMetadataRead(path) ?? fixtureIdentityRead(path);
  if (routed !== undefined) return routed;
  if (path.endsWith("assignable/search"))
    return response([{ name: "synthetic-user", active: true }]);
  // Jira returns null for an unset description. Draft reconciliation needs the actual stored
  // fields, including any parent and labels, even when the summary is unchanged.
  if (path.endsWith("/search"))
    return response({
      startAt: 0,
      maxResults: 50,
      total: 1,
      issues: [{ key: "SYN-1", id: "10001", fields: { description: null, ...state.fields } }],
    });
  if (path.endsWith("/comment/10002")) return response({ id: "10002", body: state.comment });
  const issueNumber = /\/issue\/SYN-(\d{1,3})$/u.exec(path)?.[1];
  if (issueNumber !== undefined)
    return response({
      id: String(10000 + Number(issueNumber)),
      key: `SYN-${issueNumber}`,
      fields: state.fields,
    });
  return response({}, 404);
}
function fixtureLabelUpdates(mutation: Record<string, unknown>, state: SyntheticJira): void {
  const update = mutation.update as { labels?: Record<string, string>[] } | undefined;
  if (update?.labels === undefined) return;
  const labels = new Set(state.fields.labels as readonly string[]);
  for (const item of update.labels) {
    if (item.add !== undefined) labels.add(item.add);
    if (item.remove !== undefined) labels.delete(item.remove);
  }
  state.fields.labels = [...labels];
}
type LinkOperations = { issuelinks?: { add: Record<string, unknown> }[] } | undefined;
/** The synthetic issue every fixture request is about. */
const SYNTHETIC_ISSUE_KEY = "SYN-1";
/**
 * Jira Data Center and Cloud both take ONE `issuelinks` operation per create/edit request (the
 * unresolved JRASERVER-66329); a lab Data Center 10.3 answers HTTP 400 with this message. The
 * fixture refuses the same way, so a payload real Jira rejects can never pass here.
 */
export function jiraTooManyLinkOperationsBody(operations: number): Record<string, unknown> {
  return {
    errorMessages: [],
    errors: {
      issuelinks: `Too many operations (${String(operations)}) provided for field 'issuelinks'. We support at most 1 operation for this field.`,
    },
  };
}
export function fixtureLinkOperationCount(mutation: Record<string, unknown>): number {
  return (mutation.update as LinkOperations)?.issuelinks?.length ?? 0;
}
function fixtureLinkOperationRefusal(
  mutation: Record<string, unknown>,
): AtlassianHttpBodyResult | undefined {
  const operations = fixtureLinkOperationCount(mutation);
  return operations > 1 ? response(jiraTooManyLinkOperationsBody(operations), 400) : undefined;
}
function fixtureStoreLink(state: SyntheticJira, link: Record<string, unknown>): void {
  const links = (state.fields.issuelinks as readonly unknown[] | undefined) ?? [];
  state.fields.issuelinks = [...links, { id: String(20000 + links.length), ...link }];
}
/** Jira stores an added link and reads it back with the other issue on its own side. */
function fixtureLinkUpdates(mutation: Record<string, unknown>, state: SyntheticJira): void {
  for (const { add } of (mutation.update as LinkOperations)?.issuelinks ?? [])
    fixtureStoreLink(state, add);
}
/** The byte length of the one file part in a multipart body (#4176). */
export function multipartFileSize(bytes: Uint8Array): number {
  const text = Buffer.from(bytes).toString("latin1");
  const start = text.indexOf("\r\n\r\n") + 4;
  const end = text.lastIndexOf("\r\n--");
  return end - start;
}
/**
 * The name this synthetic Jira stores: the plain `filename=` parameter only. It deliberately does
 * not honour RFC 5987 `filename*`, the conservative behaviour a Data Center whose upload parser
 * ignores the extended form would show; the connector's readback must accept it.
 */
function multipartFilename(bytes: Uint8Array): string {
  const head = Buffer.from(bytes.subarray(0, 1024)).toString("latin1");
  return /; filename="([^"]*)"/u.exec(head)?.[1] ?? "unnamed";
}
function fixtureAttach(
  path: string,
  upload: { readonly bytes: Uint8Array },
  state: SyntheticJira,
): AtlassianHttpBodyResult {
  const size = multipartFileSize(upload.bytes);
  const stored = [{ id: "10300", filename: multipartFilename(upload.bytes), size }];
  state.fields.attachment = stored;
  return path.endsWith("/SYN-1/attachments") ? response(stored) : response({}, 404);
}
/**
 * `POST /rest/api/2/issueLink`: `inwardIssue` is the source of the link, as a real Data Center
 * reads back (a link whose source is this issue lists the other under `outwardIssue`).
 */
function fixtureIssueLink(
  mutation: Record<string, unknown>,
  state: SyntheticJira,
): AtlassianHttpBodyResult {
  const inward = (mutation.inwardIssue as { key?: string } | undefined)?.key;
  const outward = (mutation.outwardIssue as { key?: string } | undefined)?.key;
  if (mutation.type === undefined || inward === undefined || outward === undefined)
    return response({ errorMessages: ["Bad link"], errors: {} }, 400);
  if (inward === SYNTHETIC_ISSUE_KEY)
    fixtureStoreLink(state, { type: mutation.type, outwardIssue: { key: outward } });
  else if (outward === SYNTHETIC_ISSUE_KEY)
    fixtureStoreLink(state, { type: mutation.type, inwardIssue: { key: inward } });
  else return response({ errorMessages: ["Issue Does Not Exist"], errors: {} }, 404);
  return response(undefined, 201);
}
function fixtureApply(path: string, mutation: Record<string, unknown>, state: SyntheticJira): void {
  if (typeof mutation.fields === "object" && mutation.fields !== null)
    state.fields = { ...state.fields, ...mutation.fields };
  fixtureLabelUpdates(mutation, state);
  fixtureLinkUpdates(mutation, state);
  if (path.endsWith("/assignee"))
    state.fields.assignee = mutation.name === null ? null : { name: mutation.name };
  if (path.endsWith("/transitions")) state.fields.status = { id: "3" };
  if (typeof mutation.body === "string") state.comment = mutation.body;
}
export function fixtureWrite(
  path: string,
  body: string | undefined,
  state: SyntheticJira,
  upload?: { readonly bytes: Uint8Array },
): AtlassianHttpBodyResult {
  if (upload !== undefined) return fixtureAttach(path, upload, state);
  const mutation = JSON.parse(body ?? "{}") as Record<string, unknown>;
  const refusal = fixtureLinkOperationRefusal(mutation);
  if (refusal !== undefined) return refusal;
  if (path.endsWith("/issueLink")) return fixtureIssueLink(mutation, state);
  fixtureApply(path, mutation, state);
  if (path.endsWith("/issue")) return response({ key: "SYN-1", id: "10001" }, 201);
  if (path.endsWith("/comment")) return response({ id: "10002" }, 201);
  return response(undefined, 204);
}
