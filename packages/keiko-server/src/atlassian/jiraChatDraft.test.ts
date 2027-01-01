import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  jiraDraftIdentity,
  parseJiraDraft,
  type JiraDraftActivity,
} from "@oscharko-dev/keiko-connectors";
import type { CatalogJsonObject } from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import { buildUiStoreOverDatabase } from "../store/index.js";
import { runMigrations } from "../store/schema.js";
import { rewindSchemaFixture } from "../store/legacySchemaTestFixture.js";
import { createChatToolMutationStore } from "../store/chatToolMutations.js";
import type {
  ChatToolMutationStore,
  JiraChatToolMutationIntent,
} from "../store/chatToolMutationTypes.js";
import { createBufferedServerLogSink } from "../../../../tests/support/buffered-server-log.js";
import {
  SYNTHETIC_JIRA_BASE_URL,
  syntheticJira,
  type StoredIssue,
  type SyntheticJira,
} from "../../../../tests/support/jira-synthetic-draft-remote.js";
import { describeCatalogSchemaMismatch } from "@oscharko-dev/keiko-tool-catalog";
import { createGatewayAtlassianHttpBodyPort } from "./httpComposition.js";
import { jiraMutationDeclarations } from "@oscharko-dev/keiko-connectors/jira-provider";
import type { ChatToolExchange } from "@oscharko-dev/keiko-contracts/bff-wire";
import { chatToolTurnPartialAnswer } from "../chat-tool-turn-ending.js";
import { jiraMutationToolId } from "@oscharko-dev/keiko-connectors/jira-mutation-tool-id";
import {
  JIRA_ALREADY_REFUSED_GUIDANCE,
  JIRA_LOCAL_REFUSAL_GUIDANCE,
  JIRA_REJECTED_GUIDANCE,
  JIRA_UNCERTAIN_GUIDANCE,
} from "@oscharko-dev/keiko-connectors/jira-provider";
import { jiraChatDraftConnection, untracedAdvisory } from "./jiraChatCatalogRuntime.js";
import { openTraceSession, type TraceSession } from "../requirement-trace.js";
import { podFixture, specification } from "../_requirementSupport.js";
import {
  executeJiraChatDraft,
  jiraDraftChildIntent,
  jiraDraftGuidance,
  JIRA_DRAFT_UNPROVEN_GUIDANCE,
  JIRA_DRAFT_MIXED_REFUSAL_GUIDANCE,
  JIRA_DRAFT_NEEDS_PERSON_GUIDANCE,
  JIRA_DRAFT_PARTLY_LOCAL_REFUSAL_GUIDANCE,
  JIRA_DRAFT_UNKNOWN_SOURCE_REFUSAL_GUIDANCE,
  JIRA_DRAFT_UNTRACED_GUIDANCE,
  JIRA_DRAFT_EXISTING_GUIDANCE,
  JIRA_DRAFT_PARTLY_REJECTED_GUIDANCE,
  JIRA_DRAFT_PENDING_GUIDANCE,
  jiraDraftOutcome,
  jiraDraftUntracedAdvice,
  observedJiraDraftOutcome,
  type JiraChatDraftExecution,
} from "./jiraChatDraft.js";
import { permissiveJiraTemplates } from "../../../../tests/support/jira-test-templates.js";

const JIRA_MUTATION_DECLARATIONS = jiraMutationDeclarations();

const BASE_URL = SYNTHETIC_JIRA_BASE_URL;
const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const close of cleanup.splice(0)) close();
});
function journalFixture(): {
  db: DatabaseSync;
  journal: ChatToolMutationStore;
  intent: JiraChatToolMutationIntent;
} {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  runMigrations(db);
  const store = buildUiStoreOverDatabase(db);
  cleanup.push(() => {
    store.close();
  });
  const chat = store.createChat(store.createProject(process.cwd()).path, "Synthetic", "model");
  const turn = store.admitChatTurn("synthetic-turn", {
    chatId: chat.id,
    role: "user",
    content: "synthetic",
    timestamp: 1000,
    runId: undefined,
    workflowId: undefined,
    workflowStatus: undefined,
    shortResult: undefined,
    taskType: undefined,
  });
  if (turn.kind !== "admitted" || turn.userMessage.canonicalTurnRef === undefined)
    throw new Error("Expected turn");
  const journal = createChatToolMutationStore(db, () => 1000, createBufferedServerLogSink());
  return {
    db,
    journal,
    intent: {
      invocationId: "draft-invocation",
      chatId: chat.id,
      userMessageId: turn.userMessage.id,
      turnRef: turn.userMessage.canonicalTurnRef,
      actorId: "actor-one",
      podId: "pod-one",
      bindingGeneration: 1,
      credentialGeneration: 1,
      authorityDigest: "a".repeat(64),
      actionDigest: "b".repeat(64),
      operation: "jira.draft",
      correlationId: "draft-one",
    },
  };
}

function item(ref: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ref,
    projectId: "10000",
    issueTypeId: "10001",
    fields: { summary: `Item ${ref}` },
    ...extra,
  };
}
const BACKLOG = {
  items: [
    item("story", { parent: { fieldId: "parent", ref: "epic" } }),
    item("epic"),
    item("task", { links: [{ type: "Relates", direction: "outward", ref: "story" }] }),
    item("loose"),
  ],
} as unknown as CatalogJsonObject;

function execution(
  jira: SyntheticJira,
  args: CatalogJsonObject = BACKLOG,
  deselected: readonly string[] = [],
  { journal, intent } = journalFixture(),
): JiraChatDraftExecution {
  return {
    journal,
    intent,
    arguments: args,
    deselected,
    context: {
      invocationId: "transport",
      correlationId: intent.correlationId,
      signal: new AbortController().signal,
      beforeEffect: () => true,
    },
    connection: {
      baseUrl: BASE_URL,
      deployment: "data-center",
      issueTemplates: () => permissiveJiraTemplates(["SYN"], ["Story"]),
    },
    httpPortFactory: (lifecycle) =>
      createGatewayAtlassianHttpBodyPort({
        ...lifecycle,
        correlationId: intent.correlationId,
        baseUrl: BASE_URL,
        authRef: "synthetic-ref",
        credentials: {
          resolveForExecution: () => ({ scheme: "bearer-pat", apiToken: "synthetic-test-pat" }),
        },
        fetchImpl: jira.fetch,
      }),
    beforeEffect: () => true,
    beforeMutation: () => true,
  };
}
function itemsOf(result: Awaited<ReturnType<typeof executeJiraChatDraft>>): unknown[] {
  return result.data.items as unknown[];
}

describe("executeJiraChatDraft (#4178)", () => {
  const tree = (ref: string, description?: string, child = "Shared child"): CatalogJsonObject[] => [
    {
      ref,
      projectId: "10000",
      issueTypeId: "10001",
      fields: {
        summary: "Shared milestone",
        ...(description === undefined ? {} : { description }),
      },
    },
    {
      ref: `child${ref}`,
      projectId: "10000",
      issueTypeId: "10001",
      fields: { summary: child },
      parent: { fieldId: "parent", ref },
    },
  ];

  // Retain precisely the markers the pre-description writer would have emitted.
  function retainEarlierLabels(
    jira: SyntheticJira,
    items: CatalogJsonObject[],
    blank = false,
  ): void {
    const parsed = parseJiraDraft({ items });
    for (const [index, issue] of jira.issues.entries()) {
      const current = parsed?.items[index];
      const label = current?.previousIdentity ?? current?.identity;
      expect(issue.fields.labels).toContain(label);
      issue.fields.labels = [label];
      if (blank && index === 0) issue.fields.description = null;
    }
  }

  it.each(["upgrade", "upgrade-blank", "blank-first", "blank-last"] as const)(
    "reconciles independent same-title approvals and their child keys after %s",
    async (scenario) => {
      const jira = syntheticJira();
      const first = tree(
        "first",
        scenario === "blank-first" || scenario === "upgrade-blank" ? undefined : "Topic red",
      );
      const second = tree("second", scenario === "blank-last" ? undefined : "Topic blue");
      const approve = (items: CatalogJsonObject[]): ReturnType<typeof executeJiraChatDraft> =>
        executeJiraChatDraft(execution(jira, { items }));
      expect((await approve(first)).data).toMatchObject({ createdCount: 2 });
      if (scenario.startsWith("upgrade"))
        retainEarlierLabels(jira, first, scenario === "upgrade-blank");
      expect((await approve(second)).data).toMatchObject({ createdCount: 2 });
      expect(jira.issues.map(({ fields }) => fields.parent)).toEqual([
        undefined,
        { key: "SYN-1" },
        undefined,
        { key: "SYN-3" },
      ]);
      for (const items of [first, second, [...second, ...first]]) {
        const retry = await approve(items);
        expect(itemsOf(retry)).toHaveLength(items.length);
        for (const row of itemsOf(retry)) expect(row).toMatchObject({ state: "existing" });
      }
      expect(jira.posts()).toHaveLength(4);
    },
  );

  it.each([true, false])(
    "recovers reordered combined legacy approvals (same child title %s)",
    async (same) => {
      const jira = syntheticJira();
      const red = tree("red", "Topic red", same ? undefined : "Item childred");
      const blue = tree("blue", "Topic blue", same ? undefined : "Item childblue");
      const items = [...red, ...blue];
      expect((await executeJiraChatDraft(execution(jira, { items }))).data).toMatchObject({
        createdCount: 4,
      });
      retainEarlierLabels(jira, items);
      const partial = await executeJiraChatDraft(execution(jira, { items: blue }));
      expect(itemsOf(partial)).toEqual([
        expect.objectContaining({ ref: "blue", state: "existing", issueKey: "SYN-3" }),
        expect.objectContaining({ ref: "childblue", state: "existing", issueKey: "SYN-4" }),
      ]);
      expect(jira.posts()).toHaveLength(4);
      const retry = await executeJiraChatDraft(execution(jira, { items: [...blue, ...red] }));
      expect(itemsOf(retry)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ ref: "blue", state: "existing", issueKey: "SYN-3" }),
          expect.objectContaining({ ref: "childblue", state: "existing", issueKey: "SYN-4" }),
          expect.objectContaining({ ref: "red", state: "existing", issueKey: "SYN-1" }),
          expect.objectContaining({ ref: "childred", state: "existing", issueKey: "SYN-2" }),
        ]),
      );
      expect(jira.posts()).toHaveLength(4);
    },
  );

  it.each([true, false])(
    "retains distinct approvals and replay at label capacity (linked first %s)",
    async (linkedFirst) => {
      const jira = syntheticJira();
      const labels = Array.from({ length: 99 }, (_, i) => "user-" + String(i));
      const fields = { summary: "Capacity", description: "Unchanged description", labels };
      const plain: CatalogJsonObject = {
        ref: "plain",
        projectId: "10000",
        issueTypeId: "10001",
        fields,
      };
      const linked: CatalogJsonObject = {
        ...plain,
        ref: "linked",
        links: [{ type: "Blocks", direction: "outward", issueKey: "SYN-7" }],
      };
      const approvals = linkedFirst ? [linked, plain] : [plain, linked];
      for (const [index, entry] of approvals.entries()) {
        const result = await executeJiraChatDraft(execution(jira, { items: [entry] }));
        expect(result.data, "Approval " + String(index + 1)).toMatchObject({
          outcome: "succeeded",
          createdCount: 1,
        });
      }
      for (const [index, entry] of approvals.entries()) {
        const retry = await executeJiraChatDraft(execution(jira, { items: [entry] }));
        expect(itemsOf(retry)).toMatchObject([
          { state: "existing", issueKey: "SYN-" + String(index + 1) },
        ]);
        expect(jira.issues[index]?.fields.labels).toEqual([
          ...labels,
          expect.stringMatching(/^keiko-draft-v2-[0-9a-f]{20}$/u),
        ]);
      }
      expect(jira.posts()).toHaveLength(2);
    },
  );

  it("keeps same-title parents distinct across Chats and a reordered retry", async () => {
    const jira = syntheticJira();
    const red = tree("red", "Topic red");
    const blue = tree("blue", "Topic blue");
    for (const items of [red, blue]) {
      const result = await executeJiraChatDraft(execution(jira, { items }));
      expect(result.data).toMatchObject({ outcome: "succeeded", createdCount: 2 });
    }
    expect(jira.issues.map((issue) => issue.fields.description ?? issue.fields.parent)).toEqual([
      "Topic red",
      { key: "SYN-1" },
      "Topic blue",
      { key: "SYN-3" },
    ]);
    const retry = await executeJiraChatDraft(
      execution(jira, {
        items: [...tree("first", "Topic blue"), ...tree("second", "Topic red")],
      }),
    );
    expect(itemsOf(retry)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ ref: "first", state: "existing", issueKey: "SYN-3" }),
        expect.objectContaining({ ref: "childfirst", state: "existing", issueKey: "SYN-4" }),
        expect.objectContaining({ ref: "second", state: "existing", issueKey: "SYN-1" }),
        expect.objectContaining({ ref: "childsecond", state: "existing", issueKey: "SYN-2" }),
      ]),
    );
    expect(jira.posts()).toHaveLength(4);
  });

  it("passes each dispatched item ref to the source guard, including link continuations", async () => {
    const jira = syntheticJira();
    const beforeMutation = vi.fn<(itemRef?: string) => boolean>(() => true);
    const input = { ...execution(jira, HUB), beforeMutation };
    const result = await executeJiraChatDraft(input);
    expect(result.data.outcome).toBe("succeeded");
    expect(beforeMutation.mock.calls).toEqual([
      ["one"],
      ["two"],
      ["three"],
      ["hub"],
      ["hub"],
      ["hub"],
    ]);
  });
  it("creates every item once, in dependency order, behind one journal record each", async () => {
    const jira = syntheticJira();
    const input = execution(jira);
    const result = await executeJiraChatDraft(input);
    expect(result.isError).toBeUndefined();
    expect(result.data).toMatchObject({ outcome: "succeeded", createdCount: 4, skippedCount: 0 });
    expect(itemsOf(result)).toEqual([
      { ref: "epic", state: "created", issueKey: "SYN-1", browseUrl: `${BASE_URL}/browse/SYN-1` },
      { ref: "story", state: "created", issueKey: "SYN-2", browseUrl: `${BASE_URL}/browse/SYN-2` },
      { ref: "task", state: "created", issueKey: "SYN-3", browseUrl: `${BASE_URL}/browse/SYN-3` },
      { ref: "loose", state: "created", issueKey: "SYN-4", browseUrl: `${BASE_URL}/browse/SYN-4` },
    ]);
    expect(jira.issues[1]?.fields.parent).toEqual({ key: "SYN-1" });
    expect(jira.posts()[2]).toMatchObject({
      update: {
        issuelinks: [{ add: { type: { name: "Relates" }, outwardIssue: { key: "SYN-2" } } }],
      },
    });
    for (const ref of ["epic", "story", "task", "loose"])
      expect(
        input.journal?.find(jiraDraftChildIntent(input.intent, ref).invocationId),
      ).toMatchObject({ operation: "jira.create", phase: "settled", outcome: "succeeded" });
    expect(observedJiraDraftOutcome(input.journal, input.intent, BACKLOG)).toBe("succeeded");
  });

  const HUB = {
    items: [
      item("one"),
      item("two"),
      item("three"),
      item("hub", {
        links: ["one", "two", "three"].map((ref) => ({
          type: "Relates",
          direction: "outward",
          ref,
        })),
      }),
    ],
  } as unknown as { readonly items: readonly CatalogJsonObject[] };
  const linkKeys = (issue: StoredIssue | undefined): unknown[] =>
    ((issue?.fields.issuelinks ?? []) as { outwardIssue?: { key: string } }[])
      .map((link) => link.outwardIssue?.key)
      .sort();

  it("creates an item with several links as its create plus one call per further link (#4176)", async () => {
    const jira = syntheticJira();
    const input = execution(jira, HUB);
    const result = await executeJiraChatDraft(input);
    expect(result.data).toMatchObject({ outcome: "succeeded", createdCount: 4, failedCount: 0 });
    expect(linkKeys(jira.issues[3])).toEqual(["SYN-1", "SYN-2", "SYN-3"]);
    const operations = jira
      .posts()
      .map((body) => (body as { update?: { issuelinks?: unknown[] } }).update?.issuelinks?.length);
    expect(Math.max(...operations.map((count) => count ?? 0))).toBe(1);
    expect(jira.posts().filter((body) => "inwardIssue" in body)).toHaveLength(2);
    expect(
      input.journal?.find(jiraDraftChildIntent(input.intent, "hub").invocationId),
    ).toMatchObject({ phase: "settled", outcome: "succeeded", httpStatus: 201 });
  });

  it("halts later independent work after an uncertain partial link write", async () => {
    const jira = syntheticJira();
    jira.refuseLinks.add("SYN-3");
    const result = await executeJiraChatDraft(
      execution(jira, {
        items: [
          ...HUB.items,
          { ref: "after", projectId: "10000", issueTypeId: "10001", fields: { summary: "After" } },
        ],
      }),
    );
    expect(itemsOf(result)[3]).toMatchObject({ state: "uncertain" });
    expect(itemsOf(result)[4]).toEqual({ ref: "after", state: "skipped" });
    expect(jira.issues).toHaveLength(4);
  });

  it("names the created issue and the missing links when a further link fails (#4176)", async () => {
    const jira = syntheticJira();
    jira.refuseLinks.add("SYN-3");
    const input = execution(jira, HUB);
    const result = await executeJiraChatDraft(input);
    expect(itemsOf(result)[3]).toMatchObject({
      ref: "hub",
      state: "uncertain",
      issueKey: "SYN-4",
      reason: "not-found",
      linksRequested: 3,
      linksCreated: 2,
      linksMissing: [{ type: "Relates", direction: "outward", issueKey: "SYN-3" }],
    });
    // An uncertain item makes the draft uncertain; the item itself carries the partial effect.
    expect(result).toMatchObject({
      isError: true,
      data: { outcome: "unknown", uncertainCount: 1 },
    });
    expect(
      input.journal?.find(jiraDraftChildIntent(input.intent, "hub").invocationId),
    ).toMatchObject({ phase: "settled", outcome: "succeeded-unconfirmed" });
    // A repeat of the whole draft sends nothing: the hub is neither created nor linked again.
    const posts = jira.posts().length;
    await executeJiraChatDraft(input);
    expect(jira.posts()).toHaveLength(posts);
    expect(jira.issues).toHaveLength(4);
  });

  it("tells the model to ask the person when two issues could be the item (#4885)", async () => {
    const jira = syntheticJira();
    const args = { items: [item("a")] } as never;
    await executeJiraChatDraft(execution(jira, args));
    const [first] = jira.issues;
    if (first === undefined) throw new Error("Missing issue");
    jira.issues.push({ ...first, key: "SYN-2", id: "10002" });
    const posts = jira.posts().length;
    // A fresh journal is a later turn, so the identity search runs again.
    const activity: JiraDraftActivity[] = [];
    const rerun = await executeJiraChatDraft({
      ...execution(jira, args),
      activity: (entry) => activity.push(entry),
    });
    expect(activity.at(-1)).toMatchObject({ phase: "executed", identityConflictCount: 1 });
    expect(rerun.data.guidance).toBe(JIRA_DRAFT_NEEDS_PERSON_GUIDANCE);
    expect(itemsOf(rerun)[0]).not.toHaveProperty("needsPerson");
    expect(jira.posts()).toHaveLength(posts);
  });

  it("keeps the settled issue's key for review after its work changes", async () => {
    const jira = syntheticJira();
    const [root] = tree("root");
    if (root === undefined) throw new Error("Expected a root issue");
    const request = execution(jira, { items: [root] });
    await executeJiraChatDraft(request);
    const previous = jira.issues[0];
    if (previous === undefined) throw new Error("Expected the approved issue");
    jira.issues[0] = {
      ...previous,
      fields: { ...previous.fields, description: "Changed Jira work" },
    };
    const replay = await executeJiraChatDraft(request);
    expect(itemsOf(replay)[0]).toMatchObject({
      state: "created",
      identityConflict: { issueKeys: ["SYN-1"], moreCount: 0 },
    });
    expect(replay.data.guidance).toContain("Report the saved state of each draft item");
    expect(replay.data.guidance).toContain(
      "Do not send the draft again until the user has answered.",
    );
    expect(jira.posts()).toHaveLength(1);
  });

  it("does not complete the item as existing on a new turn while its further link is still missing (review)", async () => {
    const jira = syntheticJira();
    jira.refuseLinks.add("SYN-3");
    await executeJiraChatDraft(execution(jira, HUB));
    const posts = jira.posts().length;
    // A fresh journal is a later turn: the identity matches the issue the first run created.
    const rerun = await executeJiraChatDraft(execution(jira, HUB));
    expect(itemsOf(rerun)[3]).toMatchObject({
      ref: "hub",
      state: "failed",
      issueKey: "SYN-4",
      reason: "conflict",
      linksRequested: 3,
      linksCreated: 2,
      linksMissing: [{ type: "Relates", direction: "outward", issueKey: "SYN-3" }],
    });
    expect(rerun.isError).toBe(true);
    expect(rerun.data).toMatchObject({ existingCount: 3, failedCount: 1 });
    expect(jira.posts()).toHaveLength(posts);
    expect(jira.issues).toHaveLength(4);
  });

  it.each(["unchanged", "returned", "missing", "replacement", "changed-id"] as const)(
    "replays only the settled shifted parent when an earlier sibling is %s",
    async (scenario) => {
      const [root] = tree("root", "Blue");
      if (!root) throw new Error("Missing root");
      const jira = syntheticJira();
      const items = [root, { ...root, ref: "second" }, { ...root, ref: "third" }];
      await executeJiraChatDraft(execution(jira, { items }));
      const siblings = jira.issues.splice(0, 3);
      const [first, , third] = siblings;
      if (!first || !third) throw new Error("Missing siblings");
      jira.issues.push(third);
      const fixture = journalFixture();
      const input = execution(jira, { items: tree("root", "Blue") }, ["childroot"], fixture);
      const settled = await executeJiraChatDraft(input);
      expect(itemsOf(settled)[0]).toMatchObject({ state: "existing", issueKey: "SYN-3" });
      if (scenario === "returned") jira.issues.push(...siblings.slice(0, 2));
      if (scenario === "missing") jira.issues.splice(0, 1, first);
      if (scenario === "replacement")
        jira.issues.splice(0, 1, { ...first, key: "SYN-8", id: "10008" });
      if (scenario === "changed-id") jira.issues.splice(0, 1, { ...third, id: "10009" });
      const reopened = createChatToolMutationStore(
        fixture.db,
        () => 1000,
        createBufferedServerLogSink(),
      );
      const replay = await executeJiraChatDraft({ ...input, journal: reopened, deselected: [] });
      const [parent, child] = itemsOf(replay);
      if (["returned", "unchanged"].includes(scenario)) {
        expect(parent).toMatchObject({ state: "existing", issueKey: "SYN-3" });
        expect(child).toMatchObject({ state: "created" });
        expect(jira.issues.at(-1)?.fields.parent).toEqual({ key: "SYN-3" });
      } else {
        expect(parent).not.toHaveProperty("issueKey");
        expect(child).toMatchObject({ state: "skipped" });
        expect(jira.posts()).toHaveLength(3);
      }
    },
  );

  it.each(["legacy", "changed-key", "changed-id", "compatibility"] as const)(
    "keeps a settled child paused without a matching durable receipt (%s)",
    async (scenario) => {
      const jira = syntheticJira();
      const fixture = journalFixture();
      const items = tree("root", "Blue");
      const input = execution(jira, { items }, ["childroot"], fixture);
      expect(itemsOf(await executeJiraChatDraft(input))[0]).toMatchObject({ issueKey: "SYN-1" });
      const issue = jira.issues[0];
      if (!issue) throw new Error("Missing root");
      if (scenario === "legacy") {
        rewindSchemaFixture(fixture.db, 106);
        runMigrations(fixture.db);
      }
      if (scenario === "changed-key") jira.issues[0] = { ...issue, key: "SYN-8" };
      if (scenario === "changed-id") jira.issues[0] = { ...issue, id: "20001" };
      if (scenario === "compatibility") {
        const label = parseJiraDraft({ items })?.items[0]?.previousIdentity;
        jira.issues[0] = {
          key: "SYN-8",
          id: "10008",
          fields: { ...issue.fields, labels: [label] },
        };
      }
      const [parent, child] = itemsOf(await executeJiraChatDraft({ ...input, deselected: [] }));
      expect(parent).not.toHaveProperty("issueKey");
      expect(child).toMatchObject({ state: "skipped" });
      expect(jira.posts()).toHaveLength(1);
    },
  );

  it.each(["uncertain", "failed"] as const)(
    "reports a previously attempted child as %s even when its parent is unavailable",
    async (state) => {
      const fixture = journalFixture();
      const jira = syntheticJira();
      if (state === "failed") jira.refuse.add("Shared child");
      else jira.refuseRaw.set("Shared child", { status: 500, body: "unavailable" });
      const input = execution(jira, { items: tree("root") }, [], fixture);
      expect(itemsOf(await executeJiraChatDraft(input))[1]).toMatchObject({ state });
      rewindSchemaFixture(fixture.db, 106);
      runMigrations(fixture.db);
      const replay = await executeJiraChatDraft(input);
      expect(itemsOf(replay)[1]).toMatchObject({ state, replayed: true });
      expect(jira.posts()).toHaveLength(2);
    },
  );

  it("reads the original child receipts for the same draft under a new call ID", async () => {
    const jira = syntheticJira();
    const input = execution(jira, { items: tree("root") });
    const first = await executeJiraChatDraft(input);
    const intent = { ...input.intent, invocationId: "another-call" };
    let initial: CatalogJsonObject | undefined;
    const retainProgress = (snapshot: () => CatalogJsonObject): void => {
      initial = snapshot();
    };
    const replay = await executeJiraChatDraft({ ...input, intent, retainProgress });
    expect(initial).toMatchObject({ createdCount: 2, pendingCount: 0 });
    expect(replay.data.outcome).toBe("succeeded");
    expect(itemsOf(replay)).toEqual(itemsOf(first));
    expect(observedJiraDraftOutcome(input.journal, intent, input.arguments)).toBe("succeeded");
    expect(jira.posts()).toHaveLength(2);
  });

  it.each([
    { userMessageId: "different" },
    { actorId: "different" },
    { bindingGeneration: 2 },
    { credentialGeneration: 2 },
    { authorityDigest: "a1".repeat(32) },
  ])("keeps another call outside the original draft settlement for %o", async (change) => {
    const jira = syntheticJira();
    const input = execution(jira, { items: tree("root") });
    await executeJiraChatDraft(input);
    const intent = { ...input.intent, invocationId: "another-call", ...change };
    expect(observedJiraDraftOutcome(input.journal, intent, input.arguments)).toBeUndefined();
    const result = await executeJiraChatDraft({ ...input, intent });
    expect(result.data.createdCount).toBe(0);
    expect(result.isError).toBe(true);
    expect(jira.posts()).toHaveLength(2);
  });

  it("reports only exact child settlements in the replay progress snapshot", async () => {
    const jira = syntheticJira();
    const input = execution(jira, { items: tree("root") });
    await executeJiraChatDraft(input);
    let initial: CatalogJsonObject | undefined;
    const retainProgress = (snapshot: () => CatalogJsonObject): void => {
      initial = snapshot();
    };
    await executeJiraChatDraft({ ...input, retainProgress });
    expect(initial).toMatchObject({ createdCount: 2, pendingCount: 0 });
    const intent = { ...input.intent, userMessageId: "different" };
    const mismatch = await executeJiraChatDraft({ ...input, intent, retainProgress });
    expect(mismatch.data.createdCount).toBe(0);
    expect(mismatch.isError).toBe(true);
    expect(initial).toMatchObject({ createdCount: 0, pendingCount: 2 });
    expect(observedJiraDraftOutcome(input.journal, intent, input.arguments)).toBeUndefined();
    expect(jira.posts()).toHaveLength(2);
  });

  it.each([true, false])(
    "distinguishes a previously written child from unsent work after a legacy upgrade (sent=%s)",
    async (sent) => {
      const fixture = journalFixture();
      const jira = syntheticJira();
      const input = execution(jira, { items: tree("root") }, sent ? [] : ["childroot"], fixture);
      await executeJiraChatDraft(input);
      rewindSchemaFixture(fixture.db, 106);
      runMigrations(fixture.db);
      const replay = await executeJiraChatDraft({ ...input, deselected: [] });
      expect(itemsOf(replay)).toMatchObject([
        { state: "created", replayed: true },
        sent ? { state: "created", replayed: true } : { state: "skipped", blockedBy: ["root"] },
      ]);
      for (const row of itemsOf(replay)) expect(row).not.toHaveProperty("issueKey");
      expect(replay.data.guidance).toContain("Verify");
      expect(replay.data.guidance).toContain("remaining");
      expect(jira.posts()).toHaveLength(sent ? 2 : 1);
    },
  );

  // FU-1219-64.1: before schema 107 the journal kept no receipt of an issue it found in Jira.
  it.each(["attempted", "deadline", "blocked", "progress"] as const)(
    "asks for a check in Jira when an old settlement cannot say whether the issue existed (%s)",
    async (path) => {
      const jira = syntheticJira();
      const items = tree("root");
      await executeJiraChatDraft(execution(jira, { items }));
      const posts = jira.posts().length;
      const fixture = journalFixture();
      const input = execution(jira, { items }, [], fixture);
      expect(itemsOf(await executeJiraChatDraft(input))).toMatchObject([
        { state: "existing" },
        { state: "existing" },
      ]);
      rewindSchemaFixture(fixture.db, 106);
      runMigrations(fixture.db);
      let initial: CatalogJsonObject | undefined;
      const replay = await executeJiraChatDraft({
        ...input,
        ...(path === "deadline" ? { budget: { writeMs: 0, totalMs: 0 } } : {}),
        retainProgress: (snapshot) => {
          initial ??= snapshot();
        },
      });
      const data = path === "progress" ? initial : replay.data;
      const rows = data?.items as unknown as readonly CatalogJsonObject[];
      const row = rows[path === "blocked" ? 1 : 0];
      expect(row).toMatchObject({ state: "failed", replayed: true });
      expect(row).not.toHaveProperty("issueKey");
      expect(data?.guidance).toBe(JIRA_DRAFT_UNPROVEN_GUIDANCE);
      expect(data?.outcome).toBe("not-dispatched");
      expect(replay.isError).toBe(true);
      expect(jira.posts()).toHaveLength(posts);
    },
  );

  function simulateLinkRead(jira: SyntheticJira, scenario: string): typeof fetch {
    const normal = jira.fetch.getMockImplementation();
    if (!normal) throw new Error("Missing synthetic Jira");
    jira.fetch.mockImplementation((request, init) => {
      const url = new URL(request instanceof Request ? request.url : String(request));
      if (!url.pathname.endsWith("/issue/SYN-1")) return normal(request, init);
      if (scenario === "replaced")
        return Promise.resolve(Response.json({ ...jira.issues[0], id: "20033" }));
      if (scenario === "omitted")
        return Promise.resolve(Response.json({ ...jira.issues[0], fields: {} }));
      if (scenario !== "missing") return Promise.resolve(Response.json({}, { status: 403 }));
      return Promise.resolve(Response.json({ ...jira.issues[0], fields: { issuelinks: [] } }));
    });
    return normal;
  }

  it.each(["unreadable", "missing", "omitted", "replaced", "already-created"] as const)(
    "reports a settled parent's link evidence without replaying writes (%s)",
    async (scenario) => {
      const jira = syntheticJira();
      const [root, child] = tree("root");
      if (!root || !child) throw new Error("Missing draft");
      const links = [{ type: "Blocks", direction: "outward", issueKey: "SYN-7" }];
      const sent = scenario === "already-created";
      const grandchild = {
        ...child,
        ref: "last",
        fields: { summary: "Last" },
        parent: { fieldId: "parent", ref: "childroot" },
      };
      const input = execution(
        jira,
        { items: [{ ...root, links }, child, grandchild] },
        sent ? ["last"] : ["childroot"],
      );
      await executeJiraChatDraft(input);
      const normal = simulateLinkRead(jira, scenario);
      const replay = await executeJiraChatDraft({ ...input, deselected: [] });
      const [parent, dependent] = itemsOf(replay);
      if (scenario === "replaced") {
        expect(parent).not.toHaveProperty("issueKey");
        expect(dependent).toMatchObject({ state: "skipped" });
      } else {
        expect(parent).toMatchObject({ issueKey: "SYN-1", replayed: true, linksRequested: 1 });
      }
      if (scenario === "missing") {
        expect(parent).toMatchObject({ linksMissing: links, reason: "conflict" });
        expect(parent).not.toHaveProperty("linksUnconfirmed");
        expect(dependent).toMatchObject({ state: "skipped" });
      } else if (scenario !== "replaced") {
        expect(parent).toMatchObject({ linksUnconfirmed: true });
        expect(dependent).toMatchObject(
          sent ? { state: "created", replayed: true } : { state: "pending" },
        );
      }
      if (sent) expect(itemsOf(replay)[2]).toMatchObject({ state: "pending" });
      expect(replay.isError).toBe(true);
      expect(jira.posts()).toHaveLength(sent ? 2 : 1);
      jira.fetch.mockImplementation(normal);
      const recovered = await executeJiraChatDraft({ ...input, deselected: [] });
      expect(recovered.isError).toBeUndefined();
      expect(jira.posts()).toHaveLength(3);
    },
  );

  it.each([true, false])(
    "holds a new approval's child when the existing parent's links are not confirmed (readable=%s)",
    async (readable) => {
      const jira = syntheticJira();
      const [root, child] = tree("root");
      if (!root || !child) throw new Error("Missing draft");
      const links = [{ type: "Blocks", direction: "outward", issueKey: "SYN-7" }];
      const args = { items: [{ ...root, links }, child] };
      await executeJiraChatDraft(execution(jira, args, ["childroot"]));
      simulateLinkRead(jira, readable ? "missing" : "omitted");
      const result = await executeJiraChatDraft(execution(jira, args));
      expect(itemsOf(result)[0]).toMatchObject({ issueKey: "SYN-1" });
      expect(itemsOf(result)[1]).toMatchObject({ state: readable ? "skipped" : "pending" });
      expect(result.data.guidance).toContain(readable ? "repair" : "read");
      expect(jira.posts()).toHaveLength(1);
    },
  );

  it("retains a draft receipt only for the lifetime of the journaled item", async () => {
    const jira = syntheticJira();
    const fixture = journalFixture();
    const input = execution(jira, { items: tree("root", "Blue") }, ["childroot"], fixture);
    await executeJiraChatDraft(input);
    const id = jiraDraftChildIntent(input.intent, "root").invocationId;
    expect(fixture.journal.jiraDraftIssueReceipt?.(id)).toEqual({
      issueKey: "SYN-1",
      issueId: "10001",
    });
    fixture.db.prepare("DELETE FROM chat_tool_mutations WHERE invocation_id = ?").run(id);
    expect(fixture.journal.jiraDraftIssueReceipt?.(id)).toBeUndefined();
  });

  it("does not replace a missing settled identity with a shifted sibling", async () => {
    const [root] = tree("root", "Blue");
    if (!root) throw new Error("Missing root");
    const jira = syntheticJira();
    const input = execution(jira, { items: [root] });
    expect((await executeJiraChatDraft(input)).data).toMatchObject({ createdCount: 1 });
    const pair = [root, { ...root, ref: "second" }];
    expect((await executeJiraChatDraft(execution(jira, { items: pair }))).data).toMatchObject({
      createdCount: 1,
    });
    jira.issues.splice(0, 1);
    const retry = await executeJiraChatDraft(input);
    expect(itemsOf(retry)[0]).not.toHaveProperty("issueKey");
    expect(jira.posts()).toHaveLength(2);
  });

  it("keeps a verified settled primary despite a distinct earlier compatibility match", async () => {
    const [old] = tree("a", "Other");
    const [root] = tree("b", "Blue");
    if (!old || !root) throw new Error("Missing roots");
    const jira = syntheticJira();
    expect((await executeJiraChatDraft(execution(jira, { items: [old] }))).data).toMatchObject({
      createdCount: 1,
    });
    retainEarlierLabels(jira, [old]);
    const input = execution(jira, { items: [root] });
    expect((await executeJiraChatDraft(input)).data).toMatchObject({ createdCount: 1 });
    expect(itemsOf(await executeJiraChatDraft(input))[0]).toMatchObject({ issueKey: "SYN-2" });
    expect(jira.posts()).toHaveLength(2);
  });

  it("does not replace a settled legacy key when the exact issue was edited", async () => {
    const jira = syntheticJira();
    const [parent] = tree("root", "Original");
    if (!parent) throw new Error("Missing parent");
    const input = execution(jira, { items: [parent] });
    expect((await executeJiraChatDraft(input)).data).toMatchObject({ createdCount: 1 });
    const created = jira.issues[0];
    if (!created) throw new Error("Missing issue");
    const parsed = parseJiraDraft({ items: [parent, { ...parent, ref: "other" }] });
    created.fields.labels = [parsed?.items[0]?.previousIdentity];
    created.fields.description = "Changed";
    jira.issues.push({
      key: "SYN-2",
      id: "10002",
      fields: {
        summary: "Shared milestone",
        description: "Original",
        labels: [parsed?.items[1]?.previousIdentity],
      },
    });
    const result = await executeJiraChatDraft(input);
    expect(itemsOf(result)[0]).not.toHaveProperty("issueKey");
    expect(jira.posts()).toHaveLength(1);
  });

  it("reconciles an earlier position through quoted and backslashed summary search", async () => {
    const summary = 'Milestone "A" in main\\work';
    const make = (ref: string, description: string): CatalogJsonObject => ({
      ref,
      projectId: "10000",
      issueTypeId: "10001",
      fields: { summary, description },
    });
    const earlier = [make("a", "Other"), make("b", "Blue")];
    const parsed = parseJiraDraft({ items: earlier });
    const jira = syntheticJira([
      {
        key: "SYN-1",
        id: "10001",
        fields: { summary, description: "Blue", labels: [parsed?.items[1]?.previousIdentity] },
      },
    ]);
    const result = await executeJiraChatDraft(execution(jira, { items: [make("b", "Blue")] }));
    expect(itemsOf(result)).toMatchObject([{ state: "existing", issueKey: "SYN-1" }]);
    expect(jira.posts()).toHaveLength(0);
  });

  it("never sends a replayed item again and still hands its key to later items", async () => {
    const jira = syntheticJira();
    const input = execution(jira);
    await executeJiraChatDraft(input);
    const result = await executeJiraChatDraft(input);
    expect(jira.posts()).toHaveLength(4);
    expect(itemsOf(result)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ ref: "epic", state: "created", issueKey: "SYN-1" }),
        expect.objectContaining({ ref: "story", state: "created", issueKey: "SYN-2" }),
      ]),
    );
  });

  it("says an unchanged draft cannot pass when an item it resends was refused (S16 of #4173)", async () => {
    const jira = syntheticJira();
    const args = {
      items: [{ ...item("epic"), fields: { summary: "Item epic", customfield_99999: "unknown" } }],
    } as unknown as CatalogJsonObject;
    const input = execution(jira, args);
    const first = await executeJiraChatDraft(input);
    expect(itemsOf(first)).toEqual([
      expect.objectContaining({ ref: "epic", state: "failed", reason: "field-validation" }),
    ]);
    const again = await executeJiraChatDraft(input);
    expect(itemsOf(again)).toEqual([{ ref: "epic", state: "failed", replayed: true }]);
    expect(again.data.guidance).toBe(JIRA_ALREADY_REFUSED_GUIDANCE);
    expect(jira.posts()).toHaveLength(0);
    // The row is within what the catalog lets through; otherwise the model reads a bare failure.
    const declared = JIRA_MUTATION_DECLARATIONS.find((entry) => entry.name === "jira.draft");
    expect(
      describeCatalogSchemaMismatch(declared?.descriptor.resultSchema ?? {}, again.data),
    ).toBeUndefined();
  });

  it("leaves out the deselected items and every item that depends on them", async () => {
    const jira = syntheticJira();
    const result = await executeJiraChatDraft(execution(jira, BACKLOG, ["epic"]));
    expect(itemsOf(result)).toEqual([
      { ref: "epic", state: "excluded" },
      { ref: "story", state: "excluded" },
      { ref: "task", state: "excluded" },
      expect.objectContaining({ ref: "loose", state: "created" }),
    ]);
    expect(result.data).toMatchObject({ outcome: "succeeded", excludedCount: 3, createdCount: 1 });
    expect(jira.posts()).toHaveLength(1);
  });

  it("skips the dependents of an item refused before sending and continues with the rest", async () => {
    const jira = syntheticJira();
    const args = {
      items: [
        { ...item("epic"), fields: { summary: "Item epic", customfield_99999: "unknown" } },
        item("story", { parent: { fieldId: "parent", ref: "epic" } }),
        item("loose"),
      ],
    } as unknown as CatalogJsonObject;
    const result = await executeJiraChatDraft(execution(jira, args));
    expect(itemsOf(result)).toEqual([
      expect.objectContaining({ ref: "epic", state: "failed", reason: "field-validation" }),
      { ref: "story", state: "skipped", blockedBy: ["epic"] },
      expect.objectContaining({ ref: "loose", state: "created" }),
    ]);
    expect(result).toMatchObject({
      isError: true,
      data: { outcome: "succeeded", failedCount: 1, skippedCount: 1, createdCount: 1 },
    });
    expect(jira.posts()).toHaveLength(1);
  });

  it("returns Jira's own field error for an item it refused with an error document and continues with the rest (#4176)", async () => {
    const jira = syntheticJira();
    jira.refuse.add("Item epic");
    const result = await executeJiraChatDraft(execution(jira));
    expect(itemsOf(result)).toEqual([
      expect.objectContaining({
        ref: "epic",
        state: "failed",
        fieldErrors: [{ fieldId: "summary", fieldName: "summary", message: "Synthetic refusal" }],
      }),
      { ref: "story", state: "skipped", blockedBy: ["epic"] },
      { ref: "task", state: "skipped", blockedBy: ["story"] },
      expect.objectContaining({ ref: "loose", state: "created" }),
    ]);
    expect(result).toMatchObject({
      isError: true,
      data: {
        outcome: "succeeded",
        failedCount: 1,
        skippedCount: 2,
        createdCount: 1,
        guidance: JIRA_DRAFT_PARTLY_REJECTED_GUIDANCE,
      },
    });
    expect(jira.posts()).toHaveLength(2);
  });

  // A partly refused draft changed Jira: its words must not say that nothing was changed (#4178).
  it.each([
    ["the refused item first", ["Item epic"]],
    ["the refused item last", ["Item loose"]],
  ])("names created and refused items when Jira refused only some, %s", async (_name, refused) => {
    const jira = syntheticJira();
    for (const summary of refused) jira.refuse.add(summary);
    const result = await executeJiraChatDraft(execution(jira));
    expect(result.data.guidance).toBe(JIRA_DRAFT_PARTLY_REJECTED_GUIDANCE);
    expect(itemsOf(result)).toContainEqual(expect.objectContaining({ state: "created" }));
  });

  it("keeps the nothing-changed words when Jira refused every item it was sent", async () => {
    const jira = syntheticJira();
    for (const summary of ["Item epic", "Item loose"]) jira.refuse.add(summary);
    const result = await executeJiraChatDraft(execution(jira));
    expect(result.data.guidance).toBe(JIRA_REJECTED_GUIDANCE);
    expect(itemsOf(result)).not.toContainEqual(expect.objectContaining({ state: "created" }));
  });

  it.each([
    ["a 400 that is no Jira error document", 400, "<html>Bad request</html>"],
    ["a 500", 500, JSON.stringify({ errorMessages: ["Internal error"], errors: {} })],
    ["a 409", 409, JSON.stringify({ errorMessages: ["Conflict"], errors: {} })],
    ["a 429", 429, JSON.stringify({ errorMessages: ["Slow down"], errors: {} })],
  ])(
    "stops after an item Jira refused with %s: the effect is uncertain",
    async (_name, status, body) => {
      const jira = syntheticJira();
      jira.refuseRaw.set("Item epic", { status, body });
      const result = await executeJiraChatDraft(execution(jira));
      expect(itemsOf(result)).toEqual([
        expect.objectContaining({ ref: "epic", state: "uncertain" }),
        { ref: "story", state: "skipped", blockedBy: ["epic"] },
        { ref: "task", state: "skipped", blockedBy: ["story"] },
        // Nothing is tried after an uncertain item; this one waits for no other item.
        { ref: "loose", state: "skipped" },
      ]);
      expect(result).toMatchObject({
        isError: true,
        data: { outcome: "unknown", uncertainCount: 1, guidance: JIRA_UNCERTAIN_GUIDANCE },
      });
      expect(jira.posts()).toHaveLength(1);
    },
  );

  it("reconciles an item whose issue already exists instead of creating it twice", async () => {
    const parsed = parseJiraDraft(BACKLOG);
    const epic = parsed?.items.find((entry) => entry.ref === "epic");
    if (epic === undefined) throw new Error("epic");
    const jira = syntheticJira([
      {
        key: "SYN-1",
        id: "10001",
        fields: { summary: "Item epic", description: null, labels: [jiraDraftIdentity(epic)] },
      },
    ]);
    const input = execution(jira);
    const result = await executeJiraChatDraft(input);
    expect(itemsOf(result)[0]).toEqual({
      ref: "epic",
      state: "existing",
      issueKey: "SYN-1",
      browseUrl: `${BASE_URL}/browse/SYN-1`,
    });
    expect(result.data).toMatchObject({ existingCount: 1, createdCount: 3 });
    expect(jira.posts()).toHaveLength(3);
    expect(jira.issues[1]?.fields.parent).toEqual({ key: "SYN-1" });
    expect(
      input.journal?.find(jiraDraftChildIntent(input.intent, "epic").invocationId)?.outcome,
    ).toBe("not-dispatched");
  });

  it("creates two same-summary tasks under different parents and reconciles each on a rerun", async () => {
    const task = (ref: string, parentKey: string): Record<string, unknown> =>
      item(ref, {
        fields: { summary: "Implement logging" },
        parent: { fieldId: "parent", issueKey: parentKey },
      });
    const args = {
      items: [task("a", "SYN-90"), task("b", "SYN-91")],
    } as unknown as CatalogJsonObject;
    const jira = syntheticJira();
    const first = await executeJiraChatDraft(execution(jira, args));
    expect(first.isError).toBeUndefined();
    expect(first.data).toMatchObject({ outcome: "succeeded", createdCount: 2 });
    expect(jira.posts()).toHaveLength(2);
    expect(jira.issues.map((issue) => issue.fields.parent)).toEqual([
      { key: "SYN-90" },
      { key: "SYN-91" },
    ]);
    // A new journal: nothing replays, so only the draft identities can tell the items apart.
    const rerun = await executeJiraChatDraft(execution(jira, args));
    expect(jira.posts()).toHaveLength(2);
    expect(itemsOf(rerun)).toEqual([
      expect.objectContaining({ ref: "a", state: "existing", issueKey: "SYN-1" }),
      expect.objectContaining({ ref: "b", state: "existing", issueKey: "SYN-2" }),
    ]);
  });

  it("recovers an item reconciled on the first run when its journal replays", async () => {
    const epic = parseJiraDraft(BACKLOG)?.items.find((entry) => entry.ref === "epic");
    if (epic === undefined) throw new Error("epic");
    const jira = syntheticJira([
      {
        key: "SYN-1",
        id: "10001",
        fields: { summary: "Item epic", description: null, labels: [jiraDraftIdentity(epic)] },
      },
    ]);
    const args = {
      items: [item("epic"), item("story", { parent: { fieldId: "parent", ref: "epic" } })],
    } as unknown as CatalogJsonObject;
    const input = execution(jira, args);
    const first = await executeJiraChatDraft(input);
    expect(itemsOf(first)).toEqual([
      expect.objectContaining({ ref: "epic", state: "existing", issueKey: "SYN-1" }),
      expect.objectContaining({ ref: "story", state: "created", issueKey: "SYN-2" }),
    ]);
    expect(jira.posts()).toHaveLength(1);
    const replay = await executeJiraChatDraft(input);
    expect(jira.posts()).toHaveLength(1);
    expect(replay.isError).toBeUndefined();
    expect(itemsOf(replay)).toEqual([
      expect.objectContaining({ ref: "epic", state: "existing", issueKey: "SYN-1" }),
      expect.objectContaining({ ref: "story", state: "created", issueKey: "SYN-2" }),
    ]);
    expect(replay.data).toMatchObject({ existingCount: 1, createdCount: 1, failedCount: 0 });
  });

  it("is no error when every item already exists or the human deselected the whole draft", async () => {
    const jira = syntheticJira();
    await executeJiraChatDraft(execution(jira));
    expect(jira.posts()).toHaveLength(4);
    const rerun = await executeJiraChatDraft(execution(jira));
    expect(rerun.isError).toBeUndefined();
    // S19 (#4178): the model is told plainly that nothing is missing, so it does not create again.
    expect(rerun.data).toMatchObject({
      outcome: "not-dispatched",
      existingCount: 4,
      guidance: JIRA_DRAFT_EXISTING_GUIDANCE,
    });
    // Customer test 2026-11-10: a later request for other issues resumed this finished draft.
    expect(JIRA_DRAFT_EXISTING_GUIDANCE).toContain("without draftId");
    expect(JIRA_DRAFT_EXISTING_GUIDANCE).toContain("Do not create these issues again");
    const none = await executeJiraChatDraft(execution(syntheticJira(), BACKLOG, ["epic", "loose"]));
    expect(none.isError).toBeUndefined();
    expect(none.data).toMatchObject({ outcome: "not-dispatched", excludedCount: 4 });
    expect(none.data).not.toHaveProperty("guidance");
    expect(jira.posts()).toHaveLength(4);
  });

  it("creates all 70 items of one approved draft although a turn admits only 32 single writes", async () => {
    // Epic #4173 AC "A draft of any size is approved once": the journal's bound on single writes
    // per turn (32) must not cut an approved draft; the draft is its own bounded batch.
    const jira = syntheticJira();
    const epics = Array.from({ length: 7 }, (_, index) => item(`epic${String(index)}`));
    const stories = Array.from({ length: 63 }, (_, index) =>
      item(`story${String(index)}`, {
        parent: { fieldId: "parent", ref: `epic${String(index % 7)}` },
      }),
    );
    const args = { items: [...epics, ...stories] } as unknown as CatalogJsonObject;
    const input = execution(jira, args);
    const result = await executeJiraChatDraft(input);
    expect(result.isError).toBeUndefined();
    expect(result.data).toMatchObject({
      outcome: "succeeded",
      createdCount: 70,
      failedCount: 0,
      skippedCount: 0,
    });
    expect(jira.issues).toHaveLength(70);
    expect(jira.posts().length).toBeGreaterThanOrEqual(70);
    expect(observedJiraDraftOutcome(input.journal, input.intent, args)).toBe("succeeded");
  });

  describe("create metadata is read once per invocation", () => {
    const getUrls = (jira: SyntheticJira): string[] =>
      jira.fetch.mock.calls
        .filter(([, init]) => (init?.method ?? "GET") === "GET")
        .map(([url]) => (typeof url === "string" ? url : url instanceof URL ? url.href : url.url));
    const countOf = (urls: readonly string[], part: string): number =>
      urls.filter((url) => url.includes(part)).length;
    const looseDraft = (count: number): CatalogJsonObject =>
      ({
        items: Array.from({ length: count }, (_, index) => item(`loose${String(index)}`)),
      }) as unknown as CatalogJsonObject;

    it("reads metadata once for N items but searches and reads back every item live", async () => {
      const jira = syntheticJira();
      const activity: JiraDraftActivity[] = [];
      const result = await executeJiraChatDraft({
        ...execution(jira, looseDraft(6)),
        activity: (entry) => activity.push(entry),
      });
      expect(result.data).toMatchObject({ createdCount: 6 });
      const urls = getUrls(jira);
      expect(countOf(urls, "/issue/createmeta/")).toBe(1);
      expect(countOf(urls, "/search?")).toBeGreaterThanOrEqual(6);
      expect(urls.filter((url) => /\/issue\/[A-Z]+-\d+/u.test(url)).length).toBeGreaterThanOrEqual(
        6,
      );
      const last = activity.at(-1);
      expect(last?.phase).toBe("executed");
      // The project and issue-type reads that name a creation's template are served once too (#4354):
      // five more items each reuse the create metadata, the project and the issue type.
      expect(countOf(urls, "/project/10000")).toBe(1);
      expect(countOf(urls, "/issuetype/10001")).toBe(1);
      expect(last?.readReusedCount).toBe(15);
      expect(last?.readCount).toBe(urls.length);
    });

    it("starts the next invocation empty", async () => {
      const jira = syntheticJira();
      await executeJiraChatDraft(execution(jira, looseDraft(2)));
      await executeJiraChatDraft(execution(jira, looseDraft(2)));
      expect(countOf(getUrls(jira), "/issue/createmeta/")).toBe(2);
    });
  });

  it("creates no new issue when an executed 70-item draft is run again", async () => {
    // Epic #4173 AC "Re-running an executed draft creates zero new issues": a fresh journal replays
    // nothing, so only the items' deterministic identities can tell Jira already holds them.
    const jira = syntheticJira();
    const epics = Array.from({ length: 7 }, (_, index) => item(`epic${String(index)}`));
    const stories = Array.from({ length: 63 }, (_, index) =>
      item(`story${String(index)}`, {
        parent: { fieldId: "parent", ref: `epic${String(index % 7)}` },
      }),
    );
    const args = { items: [...epics, ...stories] } as unknown as CatalogJsonObject;
    await executeJiraChatDraft(execution(jira, args));
    expect(jira.issues).toHaveLength(70);
    const postsAfterFirstRun = jira.posts().length;
    const rerun = await executeJiraChatDraft(execution(jira, args));
    expect(rerun.isError).toBeUndefined();
    expect(rerun.data).toMatchObject({ outcome: "not-dispatched", existingCount: 70 });
    expect(rerun.data).toMatchObject({ createdCount: 0, failedCount: 0 });
    expect(jira.issues).toHaveLength(70);
    expect(jira.posts()).toHaveLength(postsAfterFirstRun);
  });

  describe("a draft of any size (epic #4173, #4178)", () => {
    const largeDraft = (count: number): CatalogJsonObject => {
      const epics = Math.ceil(count / 100);
      return {
        items: [
          ...Array.from({ length: epics }, (_, index) => item(`epic${String(index)}`)),
          ...Array.from({ length: count - epics }, (_, index) =>
            item(`story${String(index)}`, {
              parent: { fieldId: "parent", ref: `epic${String(index % epics)}` },
            }),
          ),
        ],
      } as unknown as CatalogJsonObject;
    };

    it("creates all 1,200 items of one approved draft and reports them compactly and exactly", async () => {
      const jira = syntheticJira();
      const result = await executeJiraChatDraft(execution(jira, largeDraft(1200)));
      expect(result.isError).toBeUndefined();
      expect(result.data).toMatchObject({
        outcome: "succeeded",
        createdCount: 1200,
        failedCount: 0,
        pendingCount: 0,
        compact: true,
        items: [],
        createdRanges: ["SYN-1..SYN-1200"],
      });
      expect(jira.issues).toHaveLength(1200);
      // Within the tool catalog's 256 KiB result ceiling, however many items were created.
      expect(Buffer.byteLength(JSON.stringify(result.data))).toBeLessThan(262_144);
    });

    // Review (#4175, #4178): other people create issues while a draft runs, so the keys it created
    // are not consecutive. Every created key must survive the bounded result, one range per entry
    // would cut the list at the catalog's 1,000-entry array ceiling.
    const keysOf = (entries: unknown): string[] =>
      (entries as string[]).flatMap((entry) =>
        entry.split(",").flatMap((token) => {
          const [from, to] = token.split("..");
          if (to === undefined) return [token];
          const project = (from ?? "").slice(0, (from ?? "").lastIndexOf("-"));
          const first = Number((from ?? "").slice(project.length + 1));
          const last = Number(to.slice(project.length + 1));
          return Array.from(
            { length: last - first + 1 },
            (_, i) => `${project}-${String(first + i)}`,
          );
        }),
      );
    const interleaved = (jira: SyntheticJira): SyntheticJira => ({
      ...jira,
      fetch: vi.fn<typeof fetch>(async (input, init) => {
        const response = await jira.fetch(input, init);
        const created = (init?.method ?? "GET") === "POST" && response.status === 201;
        // An unrelated issue of someone else takes the next key after every create of the draft.
        if (
          created &&
          new URL(input instanceof Request ? input.url : String(input)).pathname.endsWith("/issue")
        )
          jira.issues.push({
            key: `SYN-${String(jira.issues.length + 1)}`,
            id: String(10001 + jira.issues.length),
            fields: { summary: "Unrelated" },
          });
        return response;
      }),
    });
    it.each([1000, 1001, 1500])(
      "lists every key of a %i-item draft whose keys are not consecutive",
      async (count) => {
        const jira = syntheticJira();
        const flat = {
          items: Array.from({ length: count }, (_, index) => item(`flat${String(index)}`)),
        } as unknown as CatalogJsonObject;
        const result = await executeJiraChatDraft(execution(interleaved(jira), flat));
        const labelled = jira.issues
          .filter((issue) => issue.fields.labels !== undefined)
          .map((issue) => issue.key);
        expect(labelled).toHaveLength(count);
        expect(result.data).toMatchObject({ outcome: "succeeded", createdCount: count });
        expect(result.data.rangesTruncated).toBeUndefined();
        const rows = (result.data.items as { state: string; issueKey?: string }[]).flatMap((row) =>
          row.state === "created" && row.issueKey !== undefined ? [row.issueKey] : [],
        );
        const listed = [...rows, ...keysOf(result.data.createdRanges ?? [])];
        expect(listed.sort()).toEqual([...labelled].sort());
        expect(Buffer.byteLength(JSON.stringify(result.data))).toBeLessThan(262_144);
        // The stopped-turn answer reads the very keys the result lists, the last one included.
        const answer = chatToolTurnPartialAnswer(
          [
            {
              call: { id: "draft", name: "jira_draft", arguments: {} },
              mutationOutcome: "succeeded",
              result: {
                status: "completed",
                data: result.data,
                toolRef: { canonicalId: jiraMutationToolId("jira.draft"), contractVersion: 3 },
              },
            } as unknown as ChatToolExchange,
          ],
          "deadline",
        );
        expect(answer).toContain(`${labelled.at(-1) ?? "none"} (created)`);
      },
    );

    // One item over the catalog's 1,000-row ceiling: enough to need the compact result and more than
    // any single page. This case runs the whole draft twice, so every further item costs twice.
    const RERUN_ITEMS = 1001;
    it("creates zero new issues when the executed 1,001-item draft is run again", async () => {
      const jira = syntheticJira();
      await executeJiraChatDraft(execution(jira, largeDraft(RERUN_ITEMS)));
      const postsAfterFirstRun = jira.posts().length;
      const rerun = await executeJiraChatDraft(execution(jira, largeDraft(RERUN_ITEMS)));
      expect(rerun.isError).toBeUndefined();
      expect(rerun.data).toMatchObject({
        outcome: "not-dispatched",
        createdCount: 0,
        existingCount: RERUN_ITEMS,
        existingRanges: [`SYN-1..SYN-${String(RERUN_ITEMS)}`],
      });
      expect(jira.issues).toHaveLength(RERUN_ITEMS);
      expect(jira.posts()).toHaveLength(postsAfterFirstRun);
    });

    it("keeps a run time-bounded, reports the unfinished items honestly and finishes them on a re-run", async () => {
      const args = largeDraft(40);
      const jira = syntheticJira();
      let tick = 0;
      const clock = (): number => (tick += 1000);
      const activity: JiraDraftActivity[] = [];
      const first = await executeJiraChatDraft({
        ...execution(jira, args),
        now: clock,
        budget: { writeMs: 20_000, totalMs: 3_600_000 },
        activity: (entry) => activity.push(entry),
      });
      const created = jira.issues.length;
      expect(created).toBeGreaterThan(0);
      expect(created).toBeLessThan(40);
      expect(first.isError).toBe(true);
      expect(first.data).toMatchObject({
        outcome: "succeeded",
        createdCount: created,
        pendingCount: 40 - created,
        guidance: JIRA_DRAFT_PENDING_GUIDANCE,
      });
      // The keys created in this run are listed exactly, none missing and none invented.
      const rows = first.data.items as { state: string; issueKey?: string }[];
      expect(rows.filter((row) => row.state === "created").map((row) => row.issueKey)).toEqual(
        jira.issues.map((issue) => issue.key),
      );
      expect(rows.filter((row) => row.state === "pending")).toHaveLength(40 - created);
      expect(activity.at(-1)).toMatchObject({
        phase: "executed",
        itemCount: 40,
        settledCount: created,
        pendingCount: 40 - created,
      });
      // The same draft again, in a later turn: what exists is recognised, the rest is created.
      const rerun = await executeJiraChatDraft(execution(jira, args));
      expect(rerun.isError).toBeUndefined();
      expect(rerun.data).toMatchObject({
        createdCount: 40 - created,
        existingCount: created,
        pendingCount: 0,
      });
      expect(jira.issues).toHaveLength(40);
      expect(new Set(jira.issues.map((issue) => issue.fields.summary)).size).toBe(40);
    });

    it("records progress every 100 attempted items, counts only", async () => {
      const activity: JiraDraftActivity[] = [];
      await executeJiraChatDraft({
        ...execution(syntheticJira(), largeDraft(250)),
        activity: (entry) => activity.push(entry),
      });
      expect(
        activity.map((entry) => [entry.phase, entry.settledCount, entry.pendingCount]),
      ).toEqual([
        ["progress", 100, 150],
        ["progress", 200, 50],
        ["executed", 250, 0],
      ]);
    });
  });

  it("keeps the per-turn bound for single writes after a large draft ran in the same turn", async () => {
    const jira = syntheticJira();
    const items = Array.from({ length: 40 }, (_, index) => item(`bulk${String(index)}`));
    const input = execution(jira, { items } as unknown as CatalogJsonObject);
    await executeJiraChatDraft(input);
    expect(jira.issues).toHaveLength(40);
    // Single writes of the same turn are counted on their own, not together with the draft's items.
    const single = input.journal?.prepare({
      ...input.intent,
      operation: "jira.create",
      invocationId: "single-write",
      actionDigest: "c".repeat(64),
    });
    expect(single?.kind).toBe("prepared");
  });

  it("refuses a malformed draft before any request", async () => {
    const jira = syntheticJira();
    const result = await executeJiraChatDraft(
      execution(jira, { items: [item("a", { parent: { fieldId: "parent", ref: "a" } })] } as never),
    );
    expect(result).toEqual({
      data: {
        outcome: "rejected",
        reason: "field-validation",
        guidance:
          "Item 1 names itself as its parent or link target. Nothing was changed. Correct the draft and send it once.",
        draftProblem: "ref-self",
        draftItem: 1,
        items: [],
      },
      isError: true,
    });
    expect(jira.fetch).not.toHaveBeenCalled();
  });

  // Each refusal says what to change, so a model that sent a malformed draft corrects it in the
  // same turn instead of giving up (S09 of epic #4173).
  it.each([
    [{ items: [] }, "The draft needs items"],
    [
      { items: [item("a")], extra: 1 },
      "The draft takes an items array, or the draftId and draftDigest of a staged draft.",
    ],
    [{ items: [{ ...item("a"), parent: { fieldId: "parent" } }] }, "Item 1 has a malformed parent"],
    [
      { items: [item("a"), { ...item("b"), fields: { description: "no summary" } }] },
      "Item 2 needs fields with a non-empty summary",
    ],
    [{ items: [item("a"), item("a")] }, "Two items share a ref."],
    [
      { items: [item("sub", { parent: { fieldId: "parent", ref: "missing" } })] },
      "Item 1 names a ref that no item of this draft has.",
    ],
    [
      {
        items: [
          item("a", { parent: { fieldId: "parent", ref: "b" } }),
          item("b", { parent: { fieldId: "parent", ref: "a" } }),
        ],
      },
      "The parent and link relations form a cycle.",
    ],
  ])("tells the model how to correct a refused draft (%#)", async (args, sentence) => {
    const jira = syntheticJira();
    const result = await executeJiraChatDraft(execution(jira, args as never));
    expect(result.isError).toBe(true);
    expect(result.data).toMatchObject({
      outcome: "rejected",
      reason: "field-validation",
      items: [],
    });
    const guidance = result.data.guidance;
    expect(typeof guidance === "string" && guidance.includes(sentence)).toBe(true);
    expect(
      typeof guidance === "string" &&
        guidance.endsWith("Nothing was changed. Correct the draft and send it once."),
    ).toBe(true);
    expect(jira.fetch).not.toHaveBeenCalled();
  });

  it("sends nothing when the human's admission is withdrawn before the mutation", async () => {
    const jira = syntheticJira();
    const input = { ...execution(jira), beforeMutation: (): boolean => false };
    const result = await executeJiraChatDraft(input);
    expect(jira.posts()).toHaveLength(0);
    expect(result.data.outcome).not.toBe("succeeded");
  });
});

describe("source traceability of a draft (#4179)", () => {
  it.each([false, true])(
    "checks immutable source criteria before final execution (complete=%s)",
    async (complete) => {
      const source = await podFixture([{ capsuleId: "draft-source", text: specification(1).text }]);
      cleanup.push(source.cleanup);
      const jira = syntheticJira();
      const description = complete
        ? "h2. Acceptance criteria\n* Thema 1 ist verfügbar.\n* Fehler zu Thema 1 werden gemeldet."
        : "h2. Acceptance criteria\n* Thema 1 ist verfügbar.";
      const args: CatalogJsonObject = {
        items: [
          {
            ref: "traced",
            projectId: "10000",
            issueTypeId: "10001",
            fields: { summary: "Source requirement", description },
            requirementIds: ["LH-001"],
          },
        ],
      };
      const result = await executeJiraChatDraft({
        ...execution(jira, args),
        openTrace: () =>
          openTraceSession(source.deps, {
            chatId: source.chatId,
            userMessageId: "draft-source-turn",
            correlationId: "draft-source-proof",
          }),
      });
      // Keiko completes what the model left out: the missing source criterion goes into Keiko's own
      // trace block, so the item is created either way (customer test 2026-11-10).
      expect(result.data).toMatchObject({ outcome: "succeeded", createdCount: 1 });
      expect(jira.posts()).toHaveLength(1);
      const written = String(jira.issues[0]?.fields.description);
      expect(written).toContain(description);
      expect(written).toContain("Keiko traceability");
      if (complete) expect(written).not.toContain("verbatim from the source");
      else {
        expect(written).toContain("Acceptance criteria (verbatim from the source):");
        expect(written).toContain("Fehler zu Thema 1 werden gemeldet.");
      }
      const declaration = JIRA_MUTATION_DECLARATIONS.find((entry) => entry.name === "jira.draft");
      expect(
        describeCatalogSchemaMismatch(declaration?.descriptor.resultSchema ?? {}, result.data),
      ).toBeUndefined();
    },
  );

  const FOOTER =
    "----\nKeiko traceability\nRequirement: LH-001 · Anmeldung\nEnd of Keiko traceability";
  const TRACE = {
    labels: ["keiko-requirement", "keiko-doc-aaaaaaaa", "keiko-req-LH-001"],
    footer: FOOTER,
    footerStart: "----\nKeiko traceability",
    footerEnd: "End of Keiko traceability",
    replaceLabelPrefixes: ["keiko-rev-"],
  };
  const TRACED = {
    items: [
      item("epic", {
        fields: { summary: "[LH-001] Anmeldung", description: "Ziel" },
        requirementIds: ["aaaaaaaa:LH-001"],
      }),
      item("other", {
        fields: { summary: "Ohne Bezug", description: "Siehe LH-001 und keiko-req-LH-001." },
      }),
    ],
  } as unknown as CatalogJsonObject;

  function session(close: () => void, units = 1): TraceSession {
    return {
      unitCount: () => units,
      resolve: (references) =>
        references.includes("aaaaaaaa:LH-001")
          ? { ok: true, trace: TRACE, sourceDigest: "a".repeat(64) }
          : {
              ok: false,
              reason: "references",
              problems: references.map((reference) => ({ reference, reason: "unknown" as const })),
            },
      close,
    };
  }

  it("creates an item with its explicit references with the footer and labels, and says so", async () => {
    const jira = syntheticJira();
    const close = vi.fn();

    const result = await executeJiraChatDraft({
      ...execution(jira, TRACED),
      openTrace: () => session(close),
    });

    expect(result.data, JSON.stringify(result.data)).toMatchObject({
      outcome: "succeeded",
      createdCount: 2,
    });
    const [traced, untraced] = jira.posts() as readonly { fields: Record<string, unknown> }[];
    expect(traced?.fields.description).toBe(`Ziel\n\n${FOOTER}`);
    expect(traced?.fields.labels).toEqual(
      expect.arrayContaining([...TRACE.labels, expect.stringMatching(/^keiko-draft-/u)]),
    );
    expect(itemsOf(result)[0]).toMatchObject({
      ref: "epic",
      trace: { labelsApplied: true, footerApplied: true, droppedLabels: [] },
    });
    expect(close).toHaveBeenCalledTimes(1);
    // A mention of a requirement in prose is not a reference: nothing is scraped.
    expect(untraced?.fields.description).toBe("Siehe LH-001 und keiko-req-LH-001.");
    const other = parseJiraDraft(TRACED)?.items.find(({ ref }) => ref === "other");
    expect(untraced?.fields.labels).toEqual([
      other?.identity,
      other?.previousIdentity,
      expect.stringMatching(/^keiko-draft-v2-[0-9a-f]{20}$/u),
    ]);
    expect(itemsOf(result)[1]).not.toHaveProperty("trace");
  });

  it("refuses the whole draft before anything is created when a reference does not resolve", async () => {
    const jira = syntheticJira();
    const close = vi.fn();
    const bad = {
      items: [
        item("good", { requirementIds: ["aaaaaaaa:LH-001"] }),
        item("bad", { requirementIds: ["LH-999"] }),
      ],
    } as unknown as CatalogJsonObject;

    const result = await executeJiraChatDraft({
      ...execution(jira, bad),
      openTrace: () => session(close),
    });

    expect(result.isError).toBe(true);
    expect(result.data).toMatchObject({
      outcome: "rejected",
      reason: "field-validation",
      requirementProblems: [{ ref: "bad", reference: "LH-999", reason: "unknown" }],
    });
    expect(jira.posts()).toHaveLength(0);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("does not let an unresolvable reference of a deselected item refuse the selected backlog", async () => {
    const jira = syntheticJira();
    const draft = {
      items: [
        item("good", { requirementIds: ["aaaaaaaa:LH-001"] }),
        item("removed", { requirementIds: ["LH-999"] }),
        item("child", {
          parent: { fieldId: "parent", ref: "removed" },
          requirementIds: ["LH-998"],
        }),
      ],
    } as unknown as CatalogJsonObject;

    const result = await executeJiraChatDraft({
      ...execution(jira, draft, ["removed"]),
      openTrace: () => session(vi.fn()),
    });

    expect(result.data, JSON.stringify(result.data)).toMatchObject({
      outcome: "succeeded",
      createdCount: 1,
      excludedCount: 2,
    });
    expect(jira.posts()).toHaveLength(1);
  });

  it("still refuses when an item that can run names an unknown reference", async () => {
    const jira = syntheticJira();
    const draft = {
      items: [item("removed"), item("kept", { requirementIds: ["LH-999"] })],
    } as unknown as CatalogJsonObject;

    const result = await executeJiraChatDraft({
      ...execution(jira, draft, ["removed"]),
      openTrace: () => session(vi.fn()),
    });

    expect(result.data).toMatchObject({ outcome: "rejected", requirementRefusal: "references" });
    expect(jira.posts()).toHaveLength(0);
  });

  it("refuses an item with references when the Knowledge Pods cannot be read", async () => {
    const jira = syntheticJira();

    const result = await executeJiraChatDraft(execution(jira, TRACED));

    expect(result.data).toMatchObject({ outcome: "rejected", requirementRefusal: "unavailable" });
    expect(jira.posts()).toHaveLength(0);
  });

  it("leaves a draft without references untouched and never opens the Pods", async () => {
    const jira = syntheticJira();
    const open = vi.fn(() => session(vi.fn()));

    await executeJiraChatDraft({ ...execution(jira), openTrace: open });

    expect(jira.posts()).toHaveLength(4);
    expect((jira.posts()[0] as { fields: Record<string, unknown> }).fields).not.toHaveProperty(
      "description",
    );
  });

  it("keeps an untraced draft refused on resubmission without any native write (S16)", async () => {
    const jira = syntheticJira();
    const adviseUntraced = vi.fn(
      untracedAdvisory({}, new Set(), {
        chatId: "untraced-chat",
        userMessageId: "untraced-turn",
        correlationId: "untraced-correlation",
      }),
    );
    const input = {
      ...execution(jira),
      openTrace: (): TraceSession => session(vi.fn()),
      adviseUntraced,
    };

    const first = await executeJiraChatDraft(input);

    expect(first.isError).toBe(true);
    expect(first.data).toMatchObject({
      outcome: "rejected",
      requirementRefusal: "untraced",
      guidance: JIRA_DRAFT_UNTRACED_GUIDANCE,
      items: [],
    });
    // A result the declared schema refuses reaches the model as a bare handler failure instead.
    const declared = JIRA_MUTATION_DECLARATIONS.find((entry) => entry.name === "jira.draft");
    expect(
      describeCatalogSchemaMismatch(declared?.descriptor.resultSchema ?? {}, first.data),
    ).toBeUndefined();
    expect(jira.posts()).toHaveLength(0);

    // Model repetition carries no human confirmation of the missing source trace.
    const second = await executeJiraChatDraft(input);

    expect(second.isError).toBe(true);
    expect(second.data).toMatchObject({ outcome: "rejected", requirementRefusal: "untraced" });
    expect(jira.fetch).not.toHaveBeenCalled();
    expect(adviseUntraced).toHaveBeenCalledTimes(2);
  });

  it("does not evade a criteria refusal by removing references and repeating the draft (S16)", async () => {
    // A criterion Keiko cannot copy verbatim (a macro) stays refused; completion never guesses.
    const source = await podFixture([
      {
        capsuleId: "trace-retry",
        text: [
          "# Lastenheft",
          "",
          "### LH-001 Thema",
          "",
          "Das Portal unterstützt das Thema; die Bearbeitung ist innerhalb von 10 Minuten abgeschlossen.",
          "",
          "Abnahmekriterien:",
          "- {code} Return an error if authentication fails.",
          "",
          "Priorität: Muss.",
          "",
        ].join("\n"),
      },
    ]);
    cleanup.push(source.cleanup);
    const jira = syntheticJira();
    const untracedItem = {
      ref: "traced",
      projectId: "10000",
      issueTypeId: "10001",
      fields: { summary: "Source requirement", description: "Thema 1 ist verfügbar." },
    };
    const context = {
      chatId: source.chatId,
      userMessageId: "trace-retry-turn",
      correlationId: "trace-retry",
    };
    const input = {
      ...execution(jira, { items: [{ ...untracedItem, requirementIds: ["LH-001"] }] }),
      openTrace: (): TraceSession => openTraceSession(source.deps, context),
      adviseUntraced: untracedAdvisory(source.deps, new Set(), context),
    };
    const invalid = await executeJiraChatDraft(input);
    expect(invalid.data).toMatchObject({
      outcome: "rejected",
      requirementProblems: [{ ref: "traced", reason: "acceptance-criteria-missing" }],
    });
    const stripped = { ...input, arguments: { items: [untracedItem] } };
    const first = await executeJiraChatDraft(stripped);
    const repeated = await executeJiraChatDraft(stripped);
    expect(first.data).toMatchObject({ outcome: "rejected", requirementRefusal: "untraced" });
    expect(repeated.data).toMatchObject({ outcome: "rejected", requirementRefusal: "untraced" });
    expect(jira.fetch).not.toHaveBeenCalled();
  });

  it("never instructs the model to bypass trace review by silently repeating an untraced draft (S16)", () => {
    expect(JIRA_DRAFT_UNTRACED_GUIDANCE).not.toContain("send the same draft again unchanged");
    expect(JIRA_DRAFT_UNTRACED_GUIDANCE).not.toContain("Do not show this message");
    expect(JIRA_DRAFT_UNTRACED_GUIDANCE).toContain("explicit human approval");
  });

  it("advises before a human is asked only when the Pods hold requirements (S05 of #4173)", () => {
    const advise = vi.fn<(refs: readonly string[]) => void>();
    const open = (units: number) => (): TraceSession => session(vi.fn(), units);
    const refused = jiraDraftUntracedAdvice(BACKLOG, open(1), advise);
    expect(refused).toMatchObject({
      outcome: "rejected",
      requirementRefusal: "untraced",
      guidance: JIRA_DRAFT_UNTRACED_GUIDANCE,
    });
    expect(advise).toHaveBeenCalledWith(["epic", "story", "task", "loose"]);
    expect(jiraDraftUntracedAdvice(BACKLOG, open(0), advise)).toBeUndefined();
    expect(jiraDraftUntracedAdvice(TRACED, open(1), advise)).toBeUndefined();
    // Repetition alone cannot acknowledge that the source trace is missing.
    expect(jiraDraftUntracedAdvice(BACKLOG, open(1), advise)).toMatchObject({
      outcome: "rejected",
      requirementRefusal: "untraced",
    });
    expect(jiraDraftUntracedAdvice({}, open(1), advise)).toBeUndefined();
    expect(advise).toHaveBeenCalledTimes(2);
  });

  it("does not advise when the Pods hold no requirement or an item names one", async () => {
    const adviseUntraced = vi.fn<(refs: readonly string[]) => void>();
    const empty = syntheticJira();
    await executeJiraChatDraft({
      ...execution(empty),
      openTrace: () => session(vi.fn(), 0),
      adviseUntraced,
    });
    const traced = syntheticJira();
    await executeJiraChatDraft({
      ...execution(traced, TRACED),
      openTrace: () => session(vi.fn()),
      adviseUntraced,
    });

    expect(adviseUntraced).not.toHaveBeenCalled();
    expect(empty.posts()).toHaveLength(4);
    expect(traced.posts()).toHaveLength(2);
  });

  it("reconciles a re-run to the existing issue instead of tracing a second one", async () => {
    const jira = syntheticJira();
    const input = { ...execution(jira, TRACED), openTrace: (): TraceSession => session(vi.fn()) };

    await executeJiraChatDraft(input);
    await executeJiraChatDraft(input);

    expect(jira.posts()).toHaveLength(2);
  });
});

describe("draft outcome", () => {
  it("is uncertain when any item is, and has no observation before any item ran", () => {
    expect(jiraDraftOutcome(["succeeded", "unknown"])).toBe("unknown");
    expect(jiraDraftOutcome(["succeeded", undefined])).toBe("unknown");
    expect(jiraDraftOutcome(["succeeded-unconfirmed", "succeeded"])).toBe("succeeded-unconfirmed");
    expect(jiraDraftOutcome(["rejected", "succeeded"])).toBe("succeeded");
    expect(jiraDraftOutcome(["rejected", "not-dispatched"])).toBe("rejected");
    expect(jiraDraftOutcome(["not-dispatched"])).toBe("not-dispatched");
    const { journal, intent } = journalFixture();
    expect(observedJiraDraftOutcome(journal, intent, BACKLOG)).toBeUndefined();
    expect(observedJiraDraftOutcome(undefined, intent, BACKLOG)).toBeUndefined();
  });
});

describe("the draft connection carries the customer's issue templates (#4177)", () => {
  function connectionWith(...frontMatter: readonly string[]): JiraChatDraftExecution["connection"] {
    const db = new DatabaseSync(":memory:");
    db.exec("PRAGMA foreign_keys = ON");
    runMigrations(db);
    const store = buildUiStoreOverDatabase(db);
    cleanup.push(() => {
      store.close();
    });
    store.markdownSkills.import({
      fileName: "story-template.md",
      contentBase64: Buffer.from(
        [
          "---",
          "keiko: jira-issue-template",
          "version: 1",
          "project: SYN",
          "issueType: Story",
          "activateOn: [create]",
          ...frontMatter,
          "---",
          "# Story",
        ].join("\n"),
      ).toString("base64"),
    });
    return jiraChatDraftConnection({ store }, { baseUrl: BASE_URL, deployment: "data-center" });
  }

  it("refuses a violating item and never POSTs it", async () => {
    const jira = syntheticJira();
    const connection = connectionWith("summaryMinLength: 40");
    const result = await executeJiraChatDraft({ ...execution(jira), connection });
    expect(jira.posts()).toEqual([]);
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.data)).toContain("summary-too-short");
  });

  it("still creates the items of a draft the template accepts", async () => {
    const jira = syntheticJira();
    const connection = connectionWith("summaryMinLength: 3");
    const result = await executeJiraChatDraft({ ...execution(jira), connection });
    expect(jira.posts()).toHaveLength(4);
    expect(result.isError).toBeUndefined();
  });
});

// #4357 AC3: a draft run says who refused each failed item, from the closed fact its own result
// carries; Keiko's own checks must never read as "Jira refused", and the reverse.
describe("what a draft run tells the model about items it could not create (#4357 AC3)", () => {
  const failed = (
    ref: string,
    refusedBy: "jira" | "keiko" | undefined,
    issueKey?: string,
  ): Parameters<typeof jiraDraftGuidance>[0][number] => ({
    ref,
    state: "failed",
    ...(issueKey === undefined ? {} : { issueKey }),
    detail: { messages: ["m"] },
    ...(refusedBy === undefined ? {} : { refusedBy }),
  });
  const created = (ref: string): Parameters<typeof jiraDraftGuidance>[0][number] => ({
    ref,
    state: "created",
    issueKey: `SYN-${ref}`,
  });
  it("asks for the person when only the person can settle an item, keeping what is not started", () => {
    const settle = { ...failed("a", "keiko"), needsPerson: true as const };
    expect(jiraDraftGuidance([settle])).toBe(JIRA_DRAFT_NEEDS_PERSON_GUIDANCE);
    expect(jiraDraftGuidance([created("1"), settle, { ref: "b", state: "pending" }])).toBe(
      `${JIRA_DRAFT_NEEDS_PERSON_GUIDANCE} Some other items were not started yet.`,
    );
  });
  it.each(["link-read", "missing-links"] as const)(
    "keeps person guidance beside %s recovery",
    (recovery) => {
      const needsPerson = { ...failed("twin", "keiko"), needsPerson: true as const };
      const existing = { ...failed("existing", "keiko", "SYN-1"), recovery };
      const guidance = jiraDraftGuidance([existing, needsPerson]);
      expect(guidance).toContain("Do not recreate settled items.");
      expect(guidance).toContain("Do not send the draft again until the user has answered.");
    },
  );
  it("says Keiko refused an item that only Keiko's checks refused", () => {
    expect(jiraDraftGuidance([failed("a", "keiko")])).toBe(JIRA_LOCAL_REFUSAL_GUIDANCE);
    expect(jiraDraftGuidance([created("1"), failed("a", "keiko")])).toBe(
      JIRA_DRAFT_PARTLY_LOCAL_REFUSAL_GUIDANCE,
    );
    expect(JIRA_DRAFT_PARTLY_LOCAL_REFUSAL_GUIDANCE).not.toMatch(/Jira refused/u);
  });
  it("keeps the words for items only Jira refused", () => {
    expect(jiraDraftGuidance([failed("a", "jira")])).toBe(JIRA_REJECTED_GUIDANCE);
    expect(jiraDraftGuidance([created("1"), failed("a", "jira")])).toBe(
      JIRA_DRAFT_PARTLY_REJECTED_GUIDANCE,
    );
  });
  it("names neither source for an item whose source is not known, and never calls it Keiko's", () => {
    for (const items of [[failed("a", undefined)], [failed("a", "jira"), failed("b", undefined)]])
      expect(jiraDraftGuidance(items)).toBe(JIRA_DRAFT_UNKNOWN_SOURCE_REFUSAL_GUIDANCE);
    expect(JIRA_DRAFT_UNKNOWN_SOURCE_REFUSAL_GUIDANCE).not.toMatch(/Jira refused|Keiko refused/u);
  });
  // The template gate refuses with violations only; it is still Keiko's refusal, not Jira's.
  it("never leaves Keiko's share out because it carries no messages", () => {
    const gated = { ...failed("a", "keiko"), detail: { violations: [] } };
    expect(jiraDraftGuidance([gated, failed("b", "jira")])).toBe(JIRA_DRAFT_MIXED_REFUSAL_GUIDANCE);
  });
  it("names both when Keiko refused one item and Jira another, created or not", () => {
    for (const items of [
      [failed("a", "keiko"), failed("b", "jira")],
      [created("1"), failed("a", "keiko"), failed("b", "jira")],
    ])
      expect(jiraDraftGuidance(items)).toBe(JIRA_DRAFT_MIXED_REFUSAL_GUIDANCE);
    expect(JIRA_DRAFT_MIXED_REFUSAL_GUIDANCE).toMatch(/refused by Keiko .* and some by Jira/u);
  });
});
