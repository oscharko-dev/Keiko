import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import type { IncomingMessage, Server } from "node:http";
import { PassThrough } from "node:stream";
import type { EditorAgentGovernedAuthorityReference } from "@oscharko-dev/keiko-contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AtlassianCredentialMetadata } from "@oscharko-dev/keiko-connectors";
import { buildUiHandlerDeps, type UiHandlerDeps } from "../deps.js";
import { buildCspHeader } from "../csp.js";
import { createUiServer, UI_HOST } from "../server.js";
import { mockResponse } from "../_support.js";
import { chatAuthorityFixture } from "../editor/chatAuthority.test-support.js";
import { AtlassianActionApprovalRegistry } from "./actionApprovals.js";
import type { ChatWriteApprovalEntry } from "./chatWriteApprovalState.js";
import { jiraChatActorDigest } from "./jiraPodAccess.js";
import { requestJiraChatReadGrant } from "./jiraChatAuthority.js";
import { requestJiraChatWriteApproval } from "./jiraChatWriteApproval.js";
import { handleDecideChatWriteApproval } from "./chatWriteApprovalRoutes.js";
import { APP_SESSION_COOKIE_NAME } from "../coding-app-session/sessionCookie.js";
import { createPairedBrowserFixture } from "../test-support/paired-browser.js";

const POD = "d5f5681e-ce98-4c3c-b27e-51d707c9d018";
const HEADERS = { "Content-Type": "application/json", "X-Keiko-CSRF": "1" };
let root: string;
let deps: UiHandlerDeps;
let server: Server;
let baseUrl: string;
let actor: string;
let rows: AtlassianCredentialMetadata[];
let registry: AtlassianActionApprovalRegistry;
let pending: ChatWriteApprovalEntry;
let clock: { now: () => number };
let pairedBrowser: ReturnType<typeof createPairedBrowserFixture>;
// Every request comes from the paired browser unless a test states its own Cookie header, so the
// exact-action checks below run behind the human ingress instead of stopping at its 401.
const fetch = (input: string | URL, init?: RequestInit): Promise<Response> =>
  pairedBrowser.fetch(input, init);

function metadata(): AtlassianCredentialMetadata {
  const ownerDigest = jiraChatActorDigest(deps);
  if (ownerDigest === undefined) throw new Error("Missing principal");
  return {
    schemaVersion: "1",
    authRef: "synthetic-credential",
    displayName: "Synthetic Jira",
    baseUrl: "https://jira.example.invalid",
    createdAt: 1,
    generation: 1,
    provider: "jira",
    deployment: "data-center",
    authScheme: "bearer-pat",
    livePod: {
      podId: POD,
      ownerDigest,
      creationRequestId: "d5f5681e-ce98-4c3c-b27e-51d707c9d019",
      verificationRevision: 1,
      verificationInProgress: false,
      verificationStatus: "ok",
    },
  };
}

function grantReadForChat(
  chatId: string,
  authority: EditorAgentGovernedAuthorityReference,
  now: string,
): void {
  const read = requestJiraChatReadGrant(deps, chatId, authority, now, "route-read");
  if (read.kind === "denied") throw new Error("Missing read consent");
  const retained = registry.getChatReadGrant(read.grant.grantId);
  if (retained === undefined) throw new Error("Missing retained read consent");
  expect(
    registry.acceptChatReadGrant(
      read.grant.grantId,
      retained.grant.subject,
      retained.authority,
      "b".repeat(64),
    ).ok,
  ).toBe(true);
}

function pendingForChat(
  actionDigest = "a".repeat(64),
  operation: "jira.comment" | "jira.draft" = "jira.comment",
  draftItemRefs?: readonly string[],
): ChatWriteApprovalEntry {
  const created = deps.store.createChat(root, "Approval", "synthetic-model");
  const chat = deps.store.updateChat(
    created.id,
    { jiraPodId: POD, toolMode: "governed-assist" },
    { verifiedJiraPod: { podId: POD, authenticationGeneration: 1 } },
  );
  const binding = chat.jiraPodBinding;
  const actorDigest = jiraChatActorDigest(deps);
  if (binding === undefined || actorDigest === undefined) throw new Error("Missing Chat binding");
  const now = new Date().toISOString();
  const registered = deps.agentAuthorityRegistry?.registerChat(
    chatAuthorityFixture({
      requestedMode: "governed-assist",
      runId: `authority-${chat.id}`,
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
      subject: {
        actorDigest,
        chatId: chat.id,
        podId: binding.podId,
        bindingGeneration: binding.bindingGeneration,
        authenticationGeneration: binding.authenticationGeneration,
      },
    }),
    "autonomous-delivery",
    now,
  );
  if (registered?.ok !== true) throw new Error("Missing authority");
  grantReadForChat(chat.id, registered.authorityRef, now);
  return retainedWriteApproval(
    chat.id,
    registered.authorityRef,
    now,
    { invocationId: `invocation-${chat.id}`, operation, actionDigest },
    draftItemRefs,
  );
}
function retainedWriteApproval(
  chatId: string,
  authority: EditorAgentGovernedAuthorityReference,
  now: string,
  action: Parameters<typeof requestJiraChatWriteApproval>[3],
  draftItemRefs?: readonly string[],
): ChatWriteApprovalEntry {
  const write = requestJiraChatWriteApproval(
    deps,
    chatId,
    authority,
    action,
    now,
    "route-write",
    draftItemRefs,
  );
  if (write.kind === "denied" || write.kind === "allowed")
    throw new Error("Missing write approval");
  const entry = registry.getChatWriteApproval(write.approval.approvalId);
  if (entry === undefined) throw new Error("Missing retained write approval");
  return entry;
}

async function listen(srv: Server, port = 0): Promise<number> {
  await new Promise<void>((resolve) => srv.listen(port, UI_HOST, resolve));
  return (srv.address() as AddressInfo).port;
}
async function close(srv: Server): Promise<void> {
  await new Promise<void>((resolve) => {
    srv.close(() => {
      resolve();
    });
  });
}
async function buildServer(): Promise<void> {
  const options = { staticRoot: root, csp: buildCspHeader([]), handlerDeps: deps };
  const probe = createUiServer({ ...options, port: 0 });
  const port = await listen(probe);
  await close(probe);
  server = createUiServer({ ...options, port });
  await listen(server, port);
  baseUrl = `http://${UI_HOST}:${String(port)}`;
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "keiko-chat-write-route-"));
  actor = "synthetic-local-owner";
  clock = { now: Date.now };
  registry = new AtlassianActionApprovalRegistry(() => clock.now());
  deps = buildUiHandlerDeps({
    configPath: undefined,
    evidenceDir: join(root, "evidence"),
    uiDbPath: join(root, "ui.db"),
    env: {},
    modelPortFactory: () => undefined,
  });
  Object.assign(deps, {
    serverPrincipal: (): string => actor,
    autonomousDeliveryDeploymentCeiling: "autonomous-delivery",
    atlassianActionApprovalRegistry: registry,
  });
  pairedBrowser = createPairedBrowserFixture();
  Object.assign(deps, { codingAppSessionChannel: pairedBrowser.channel });
  deps.store.createProject(root);
  rows = [metadata()];
  const credentials = deps.atlassianConnectorCredentials;
  if (credentials === undefined) throw new Error("Missing custody owner");
  vi.spyOn(credentials.custody, "list").mockImplementation(() => rows);
  vi.spyOn(credentials, "httpBodyPortFactory").mockImplementation(() => {
    throw new Error("Approval decisions must not execute a connector request");
  });
  pending = pendingForChat();
  await buildServer();
});

afterEach(async () => {
  await close(server);
  await deps.dispose?.();
  rmSync(root, { recursive: true, force: true });
  vi.restoreAllMocks();
});

function path(entry = pending): string {
  return `/api/atlassian-connectors/chat-write-approval/${entry.approval.approvalId}`;
}
function decide(
  body: unknown,
  headers: Record<string, string> = HEADERS,
  entry = pending,
): Promise<Response> {
  return fetch(`${baseUrl}${path(entry)}`, { method: "POST", headers, body: JSON.stringify(body) });
}
function decision(decision: "approve" | "reject" = "approve"): Record<string, string> {
  return { decision, actionDigest: pending.approval.actionDigest };
}

describe("authenticated Chat exact-action write approval routes", () => {
  it("observes, approves and claims once without dispatching an effect", async () => {
    const observed = await fetch(`${baseUrl}${path()}`);
    expect(observed.status).toBe(200);
    expect(await observed.json()).toEqual({ approval: pending.approval });
    const approved = await decide(decision());
    expect(approved.status).toBe(200);
    expect(await approved.json()).toMatchObject({ approval: { state: "approved" } });
    expect((await decide(decision())).status).toBe(200);
    const claim = registry.claimChatWriteApproval(
      pending.approval.approvalId,
      pending.subject,
      pending.authority,
      pending.approval,
    );
    expect(claim.ok).toBe(true);
    expect(
      registry.claimChatWriteApproval(
        pending.approval.approvalId,
        pending.subject,
        pending.authority,
        pending.approval,
      ).ok,
    ).toBe(false);
    expect((await decide(decision())).status).toBe(409);
    expect(await (await fetch(`${baseUrl}${path()}`)).json()).toMatchObject({
      approval: { state: "claimed" },
    });
    expect(deps.atlassianConnectorCredentials?.httpBodyPortFactory).not.toHaveBeenCalled();
  });

  it("rejects without execution and never turns a rejected action back into an approval", async () => {
    expect((await decide(decision("reject"))).status).toBe(200);
    expect((await decide(decision())).status).toBe(409);
    expect(await (await fetch(`${baseUrl}${path()}`)).json()).toMatchObject({
      approval: { state: "rejected" },
    });
    expect(deps.atlassianConnectorCredentials?.httpBodyPortFactory).not.toHaveBeenCalled();
  });

  it("enforces CSRF and media-type guards before an approval state can change", async () => {
    expect((await decide(decision(), { "Content-Type": "application/json" })).status).toBe(403);
    expect(
      (await decide(decision(), { "Content-Type": "text/plain", "X-Keiko-CSRF": "1" })).status,
    ).toBe(415);
    expect(registry.getChatWriteApproval(pending.approval.approvalId)?.approval.state).toBe(
      "pending",
    );
  });

  it("admits the generic action-approval routes only through the paired human ingress", async () => {
    const channel = deps.codingAppSessionChannel;
    if (channel === undefined) throw new Error("Missing app-session channel");
    const verify = vi.spyOn(channel, "verifySession");
    const generic = `${baseUrl}/api/atlassian-connectors/action-approvals`;
    const id = pending.approval.approvalId;
    const requests = (cookie: Record<string, string>): Promise<Response>[] => {
      const post = { method: "POST", headers: { ...HEADERS, ...cookie }, body: "{}" };
      return [
        fetch(generic, { headers: cookie }),
        fetch(`${generic}/${id}`, { headers: cookie }),
        fetch(`${generic}/${id}/approve`, post),
        fetch(`${generic}/${id}/reject`, post),
      ];
    };
    // A forged or absent proof never reaches a generic approval handler.
    for (const cookie of [
      { Cookie: `${APP_SESSION_COOKIE_NAME}=forged-fixture-proof` },
      { Cookie: "" },
    ]) {
      const refused = await Promise.all(requests(cookie));
      expect(refused.map((response) => response.status)).toEqual([401, 401, 401, 401]);
    }
    verify.mockClear();
    const paired = await Promise.all(requests({ Cookie: pairedBrowser.cookie }));
    // The ingress verifies each request once; no generic approval handler consults the session.
    expect(verify).toHaveBeenCalledTimes(4);
    expect(paired[0]?.status).toBe(200);
    // A Chat review is not a generic connector approval: no generic route reads or decides it.
    expect(paired.slice(1).map((response) => response.status)).not.toContain(200);
    expect(registry.getChatWriteApproval(id)?.approval.state).toBe("pending");
  });

  it.each(["another-owner", ""])(
    "hides and preserves another actor's approval for principal %j",
    async (principal) => {
      actor = principal;
      expect((await fetch(`${baseUrl}${path()}`)).status).toBe(404);
      expect((await decide(decision())).status).toBe(404);
      expect(registry.getChatWriteApproval(pending.approval.approvalId)?.approval.state).toBe(
        "pending",
      );
    },
  );

  it("rejects wrong-action and cross-Chat previews without changing either retained record", async () => {
    const other = pendingForChat("c".repeat(64));
    expect((await decide({ ...decision(), actionDigest: "d".repeat(64) })).status).toBe(409);
    expect((await decide(decision(), HEADERS, other)).status).toBe(409);
    expect(registry.getChatWriteApproval(other.approval.approvalId)?.approval.state).toBe(
      "pending",
    );
    expect(registry.getChatWriteApproval(pending.approval.approvalId)?.approval.state).toBe(
      "pending",
    );
  });

  it.each([
    {},
    [],
    { decision: "approve" },
    { decision: "approve", actionDigest: "x" },
    { decision: "approve", actionDigest: "a".repeat(64), chatId: "other" },
  ])("rejects malformed or scope-overriding payload %j", async (body) => {
    expect((await decide(body)).status).toBe(400);
    expect(registry.getChatWriteApproval(pending.approval.approvalId)?.approval.state).toBe(
      "pending",
    );
  });

  it("records the human's deselection only on a backlog draft approval (#4178)", async () => {
    const draft = pendingForChat("e".repeat(64), "jira.draft", ["epic", "story", "task"]);
    const excludedItemRefs = ["story", "task"];
    const approved = await decide(
      { decision: "approve", actionDigest: draft.approval.actionDigest, excludedItemRefs },
      HEADERS,
      draft,
    );
    expect(approved.status).toBe(200);
    expect(await approved.json()).toMatchObject({
      approval: { state: "approved", operation: "jira.draft", excludedItemRefs },
    });
    expect(registry.getChatWriteApproval(draft.approval.approvalId)?.approval).toMatchObject({
      excludedItemRefs,
    });
    expect((await decide({ ...decision(), excludedItemRefs: ["story"] })).status).toBe(409);
    expect(registry.getChatWriteApproval(pending.approval.approvalId)?.approval).toEqual(
      pending.approval,
    );
    expect(
      (await decide({ ...decision("reject"), excludedItemRefs: ["story"] }, HEADERS, draft)).status,
    ).toBe(400);
  });

  // A repeated ref never reaches the registry: the wire validator already answers 400, and the
  // registry refuses it too (see the registry tests), so no layer admits it.
  it.each([
    ["an unknown ref", ["story", "elsewhere"], 409],
    ["a repeated ref", ["story", "story"], 400],
  ])(
    "refuses a draft deselection with %s and leaves the approval pending (#4178)",
    async (_, refs, status) => {
      const draft = pendingForChat("e".repeat(64), "jira.draft", ["epic", "story", "task"]);
      const refused = await decide(
        { decision: "approve", actionDigest: draft.approval.actionDigest, excludedItemRefs: refs },
        HEADERS,
        draft,
      );
      expect(refused.status).toBe(status);
      expect(registry.getChatWriteApproval(draft.approval.approvalId)?.approval).toEqual(
        draft.approval,
      );
      expect(deps.atlassianConnectorCredentials?.httpBodyPortFactory).not.toHaveBeenCalled();
    },
  );

  it("refuses a deselection on a draft approval that recorded no draft refs (#4178)", async () => {
    const draft = pendingForChat("e".repeat(64), "jira.draft");
    const body = { decision: "approve", actionDigest: draft.approval.actionDigest };
    const refused = await decide({ ...body, excludedItemRefs: ["a"] }, HEADERS, draft);
    expect(refused.status).toBe(409);
    expect(registry.getChatWriteApproval(draft.approval.approvalId)?.approval.state).toBe(
      "pending",
    );
    expect((await decide(body, HEADERS, draft)).status).toBe(200);
  });

  it("never projects the recorded draft refs to the client (#4178)", async () => {
    const draft = pendingForChat("e".repeat(64), "jira.draft", ["epic", "story"]);
    const observed = await fetch(`${baseUrl}${path(draft)}`);
    expect(JSON.stringify(await observed.json())).not.toContain("epic");
    expect(registry.getChatWriteApproval(draft.approval.approvalId)).toMatchObject({
      draftItemRefs: ["epic", "story"],
    });
  });

  it("bounds the decision body to 4 KiB", async () => {
    expect((await decide({ ...decision(), excess: "x".repeat(4096) })).status).toBe(413);
  });

  it.each(["binding", "credential", "authority", "read-consent", "expiry"] as const)(
    "denies a stale %s before approval",
    async (kind) => {
      if (kind === "binding") deps.store.updateChat(pending.subject.chatId, { jiraPodId: null });
      if (kind === "credential") rows = rows.map((entry) => ({ ...entry, generation: 2 }));
      if (kind === "authority") deps.agentAuthorityRegistry?.revoke(pending.authority);
      if (kind === "read-consent") registry.revokeChatReadGrants(pending.subject.chatId);
      if (kind === "expiry") clock.now = (): number => pending.approval.expiresAt;
      expect((await decide(decision())).status).toBe(404);
      expect(deps.atlassianConnectorCredentials?.httpBodyPortFactory).not.toHaveBeenCalled();
    },
  );

  it("rechecks authority after awaiting a delayed decision body", async () => {
    const stream = new PassThrough();
    const req = stream as unknown as IncomingMessage;
    const result = handleDecideChatWriteApproval(
      {
        req,
        res: mockResponse().res,
        params: { approvalId: pending.approval.approvalId },
        url: new URL(`${baseUrl}${path()}`),
        correlationId: "delayed-approval",
      },
      deps,
    );
    expect(stream.listenerCount("data")).toBe(1);
    deps.agentAuthorityRegistry?.revoke(pending.authority);
    stream.end(JSON.stringify(decision()));
    expect((await result).status).toBe(404);
    expect(registry.getChatWriteApproval(pending.approval.approvalId)?.approval.state).toBe(
      "pending",
    );
  });
});
