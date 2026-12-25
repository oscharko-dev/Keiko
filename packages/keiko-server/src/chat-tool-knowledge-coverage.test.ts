import { describe, expect, it } from "vitest";
import {
  KEIKO_INVENTORY_CALL_ID_PREFIX,
  keikoInventoryCallIds,
  knowledgeTurnCoverage as sharedKnowledgeTurnCoverage,
} from "@oscharko-dev/keiko-contracts/runtime/knowledge-turn-coverage";
import type { ChatToolExchange } from "@oscharko-dev/keiko-contracts/bff-wire";
import type {
  CatalogJsonObject,
  CatalogJsonValue,
} from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import {
  knowledgeTurnCoverage,
  knowledgeCoverageCorrection,
  knowledgeCoverageIssues,
  knowledgeCoverageReceipt,
} from "./chat-tool-knowledge-coverage.js";
import { draftResult } from "./atlassian/jiraChatDraft.js";

function isResultDataObject(value: CatalogJsonValue): value is CatalogJsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function exchange(
  data: object,
  args: object = {},
  tool = "keiko.knowledge.requirements",
): ChatToolExchange {
  return {
    call: { id: "call", name: "knowledge_requirements", arguments: args },
    result: { status: "completed", toolRef: { canonicalId: tool, contractVersion: 1 }, data },
  } as unknown as ChatToolExchange;
}
function units(references: readonly string[], cursor?: string): object {
  return {
    outcome: "succeeded",
    view: "units",
    totals: { detectedCount: 131, documentsScanned: 2, documentsNotExtracted: 1 },
    items: references.map((reference) => ({ reference, acceptanceCriteria: [] })),
    ...(cursor === undefined ? {} : { nextCursor: cursor }),
  };
}
function requiredCoverage(
  exchanges: readonly ChatToolExchange[],
): NonNullable<ReturnType<typeof knowledgeTurnCoverage>> {
  const coverage = knowledgeTurnCoverage(exchanges);
  if (coverage === undefined) throw new Error("Expected Knowledge coverage");
  return coverage;
}

describe("Knowledge completion uses observed page chains", () => {
  it("uses the same receipt projection as browser consumers", () => {
    expect(knowledgeTurnCoverage).toBe(sharedKnowledgeTurnCoverage);
    expect(knowledgeCoverageIssues(undefined)).toEqual([]);
  });

  it("preserves first-page incompleteness and source acceptance-criterion gaps in the final answer", () => {
    const coverage = requiredCoverage([exchange(units(["doc:REQ-1", "doc:REQ-2"], "next"))]);
    expect(coverage).toMatchObject({
      requirementCount: 131,
      readRequirementCount: 2,
      sourceCriteriaMissingCount: 2,
      documentCount: 3,
      reviewedDocumentCount: 0,
      pendingPageCount: 1,
      unavailableDocumentCount: 1,
    });
    expect(knowledgeCoverageCorrection(coverage)).toContain("same selection");
    expect(knowledgeCoverageIssues(coverage)).toEqual([
      { kind: "pending-reads", count: 1 },
      { kind: "unavailable-documents", count: 1 },
      { kind: "missing-criteria", count: 2 },
    ]);
  });

  it("does not equate reaching the last page with having read a continuous chain", () => {
    const first = exchange(units(["doc:REQ-1"], "next"));
    const wrong = exchange(units(["doc:REQ-2"]), { cursor: "skipped" });
    expect(knowledgeTurnCoverage([first, wrong])?.pendingPageCount).toBe(1);
    const right = exchange(units(["doc:REQ-2"]), { cursor: "next" });
    expect(knowledgeTurnCoverage([first, right])?.pendingPageCount).toBe(0);
    expect(knowledgeCoverageCorrection(requiredCoverage([first, right]))).toBeUndefined();
    const otherSelection = exchange(units(["doc:REQ-2"]), { cursor: "next", ids: ["REQ-2"] });
    expect(knowledgeTurnCoverage([first, otherSelection])?.pendingPageCount).toBe(2);
    const defaulted = exchange(units(["doc:REQ-2"]), { cursor: "next", view: "units", limit: 50 });
    expect(knowledgeTurnCoverage([first, defaulted])?.pendingPageCount).toBe(0);
  });

  it("keeps semantic completion separate and ignores an external tool imitating the same result", () => {
    const inventory = exchange(
      { outcome: "succeeded", view: "inventory", totals: { documentCount: 2 }, items: [] },
      { view: "inventory" },
      "keiko.knowledge.documents",
    );
    const review = exchange(
      {
        outcome: "succeeded",
        view: "review",
        coverage: {
          documentScope: "doc-a",
          revisionDigest: "revision-a",
          textRevision: "text-a",
          reviewFingerprint: "review-a",
          characterStart: 0,
          characterEnd: 10,
          documentChars: 10,
          windowReviewComplete: true,
          documentReviewComplete: true,
        },
        items: [],
      },
      { documentScope: "doc-a" },
      "keiko.knowledge.review",
    );
    expect(knowledgeTurnCoverage([inventory, review])).toMatchObject({
      documentCount: 2,
      reviewedDocumentCount: 1,
    });
    const revised = exchange(
      {
        outcome: "succeeded",
        view: "inventory",
        totals: { documentCount: 1 },
        items: [{ documentScope: "doc-a", revisionDigest: "revision-b" }],
      },
      { view: "inventory" },
      "keiko.knowledge.documents",
    );
    expect(knowledgeTurnCoverage([inventory, review, revised])?.reviewedDocumentCount).toBe(0);
    const reextracted = exchange(
      {
        outcome: "succeeded",
        view: "read",
        items: [{ documentScope: "doc-a", revisionDigest: "revision-a", textRevision: "text-b" }],
      },
      { view: "read" },
      "keiko.knowledge.documents",
    );
    expect(knowledgeTurnCoverage([inventory, review, reextracted])?.reviewedDocumentCount).toBe(0);
    expect(
      knowledgeTurnCoverage([exchange(units(["forged"]), {}, "external.tool")]),
    ).toBeUndefined();
    expect(knowledgeCoverageReceipt(exchange(units(["doc:REQ-1"], "next")))).toMatchObject({
      nextCursor: "next",
      totals: { detectedCount: 131 },
    });
  });
});

it("keeps complete metadata inventories and complete targeted reviews free of irrelevant warnings", () => {
  const inventory = exchange(
    {
      outcome: "succeeded",
      view: "inventory",
      totals: { documentCount: 9 },
      coverage: { inventoryComplete: true, atEnd: true },
      items: [],
    },
    {},
    "keiko.knowledge.documents",
  );
  expect(knowledgeCoverageIssues(requiredCoverage([inventory]))).toEqual([]);
  const review = exchange(
    {
      outcome: "succeeded",
      view: "review",
      items: [],
      coverage: {
        documentScope: "doc-a",
        revisionDigest: "revision-a",
        textRevision: "text-a",
        reviewFingerprint: "review-a",
        characterStart: 0,
        characterEnd: 10,
        documentChars: 10,
        windowReviewComplete: true,
        documentReviewComplete: true,
      },
    },
    { documentScope: "doc-a" },
    "keiko.knowledge.review",
  );
  const complete = requiredCoverage([inventory, review]);
  expect(complete).toMatchObject({
    documentCount: 9,
    requestedReviewDocumentCount: 1,
    reviewedDocumentCount: 1,
  });
  expect(knowledgeCoverageIssues(complete)).toEqual([]);
  const incomplete = exchange(
    {
      outcome: "succeeded",
      view: "review",
      items: [],
      coverage: {
        documentScope: "doc-a",
        revisionDigest: "revision-a",
        textRevision: "text-a",
        reviewFingerprint: "review-a",
        characterStart: 0,
        characterEnd: 10,
        documentChars: 10,
        windowReviewComplete: false,
        documentReviewComplete: false,
      },
    },
    { documentScope: "doc-a" },
    "keiko.knowledge.review",
  );
  expect(knowledgeCoverageIssues(requiredCoverage([inventory, incomplete]))).toEqual([
    { kind: "requested-reviews", completed: 0, requested: 1 },
  ]);
});

it.each([
  [
    { outcome: "succeeded", view: "inventory", nextCursor: "next", totals: {} },
    { kind: "pending-reads", count: 1 },
  ],
  [
    { outcome: "succeeded", view: "inventory", totals: { documentsOmitted: 2 } },
    { kind: "unavailable-documents", count: 2 },
  ],
  [
    { outcome: "succeeded", view: "inventory", totals: { refusals: ["policy-denied"] } },
    { kind: "refused-scopes", count: 1 },
  ],
  [
    { outcome: "failed", reason: "policy-denied" },
    { kind: "failed-operations", count: 1 },
  ],
  [
    {
      outcome: "succeeded",
      view: "read",
      items: [{ documentScope: "doc-a", sourceUnavailable: true }],
    },
    { kind: "unavailable-documents", count: 1 },
  ],
  [
    { outcome: "succeeded", view: "units", totals: { unitsOmitted: 2 } },
    { kind: "omitted-requirements", count: 2 },
  ],
  [
    {
      outcome: "succeeded",
      view: "units",
      items: [{ reference: "ref-a", criteriaTruncated: true }],
    },
    { kind: "truncated-requirements", count: 1 },
  ],
])("retains observed gaps without inventing a corpus review task: %s", (data, issue) => {
  const coverage = requiredCoverage([exchange(data)]);
  expect(knowledgeCoverageIssues(coverage)).toContainEqual(issue);
  expect(
    knowledgeCoverageIssues(coverage).some((entry) => entry.kind === "requested-reviews"),
  ).toBe(false);
});

function reviewWindow(
  start: number,
  end: number,
  fingerprint = "current-review",
  complete = true,
): ChatToolExchange {
  return exchange(
    {
      outcome: "succeeded",
      view: "review",
      coverage: {
        documentScope: "doc-current",
        revisionDigest: "revision-current",
        textRevision: "text-current",
        reviewFingerprint: fingerprint,
        characterStart: start,
        characterEnd: end,
        documentChars: 12000,
        windowReviewComplete: complete,
        // A stale/global claim never substitutes for this turn's settled windows.
        documentReviewComplete: true,
      },
      items: [],
      ...(end < 12000 ? { nextCursor: "current-next" } : {}),
    },
    { documentScope: "doc-current", ...(start === 0 ? {} : { cursor: "current-next" }) },
    "keiko.knowledge.review",
  );
}

it("derives review completion only from current-turn settled windows and their identity", () => {
  const first = reviewWindow(0, 6000);
  const last = reviewWindow(6000, 12000);
  expect(requiredCoverage([last]).reviewedDocumentCount).toBe(0);
  expect(requiredCoverage([first, last]).reviewedDocumentCount).toBe(1);
  expect(requiredCoverage([first, reviewWindow(7000, 12000)]).reviewedDocumentCount).toBe(0);
  expect(
    requiredCoverage([first, reviewWindow(6000, 12000, "new-generation")]).reviewedDocumentCount,
  ).toBe(0);
  expect(
    requiredCoverage([first, reviewWindow(6000, 12000, "current-review", false)])
      .reviewedDocumentCount,
  ).toBe(0);
  const completed = last.result;
  if (completed?.status !== "completed") throw new Error("Expected a completed review result.");
  const data = completed.data;
  if (!isResultDataObject(data)) throw new Error("Expected structured review data.");
  const failed: ChatToolExchange = {
    ...last,
    result: { ...completed, status: "failed", reason: "provider-reported-error", page: null, data },
  };
  expect(requiredCoverage([first, failed]).reviewedDocumentCount).toBe(0);
  expect(
    requiredCoverage([first, last, reviewWindow(0, 6000, "current-review", false)])
      .reviewedDocumentCount,
  ).toBe(0);
});

it("retains unreadable search documents even when metadata reports extraction success", () => {
  const page = exchange(
    {
      outcome: "succeeded",
      view: "search",
      items: [],
      totals: { documentCount: 2, documentsNotExtracted: 0 },
      coverage: { atEnd: true, unavailableDocumentScopes: ["unreadable-scope"] },
    },
    { view: "search", query: "absent" },
    "keiko.knowledge.documents",
  );
  expect(requiredCoverage([page]).unavailableDocumentCount).toBe(1);
});

describe("a completed draft batch covers the requirements it drafted (#4292)", () => {
  const batch = (data: object): ChatToolExchange =>
    exchange(
      {
        outcome: "succeeded",
        requirementCount: 370,
        coveredRequirementCount: 370,
        wholeCollection: true,
        ...data,
      },
      {},
      "keiko.jira.draft.batch",
    );
  const partialRead = exchange(units(["doc:REQ-1"], "next"));

  it("leaves no page chain pending once a new, unfiltered batch drafted the whole collection", () => {
    expect(requiredCoverage([partialRead]).pendingPageCount).toBe(1);

    const coverage = requiredCoverage([partialRead, batch({})]);

    expect(coverage).toMatchObject({ pendingPageCount: 0, draftBatchCoveredRequirementCount: 370 });
    expect(knowledgeCoverageCorrection(coverage)).toBeUndefined();
    expect(knowledgeCoverageIssues(coverage)).not.toContainEqual(
      expect.objectContaining({ kind: "pending-reads" }),
    );
  });

  it("keeps the chain pending for a filtered, continued, paused, failed or partial batch", () => {
    for (const data of [
      { wholeCollection: false },
      { paused: true },
      { outcome: "failed" },
      { coveredRequirementCount: 369 },
      { requirementCount: 0, coveredRequirementCount: 0 },
    ]) {
      const coverage = requiredCoverage([partialRead, batch(data)]);
      expect(coverage.pendingPageCount).toBe(1);
      expect(coverage.draftBatchCoveredRequirementCount).toBeUndefined();
      expect(knowledgeCoverageCorrection(coverage)).toContain("same selection");
    }
  });

  const partialDocumentRead = exchange(
    { outcome: "succeeded", view: "text", documentComplete: false, nextCursor: "doc-next" },
    {},
    "keiko.knowledge.documents",
  );

  it("keeps an unfinished document read pending whether it ran before or after the batch (F29)", () => {
    for (const order of [
      [partialDocumentRead, batch({})],
      [batch({}), partialDocumentRead],
    ]) {
      const coverage = requiredCoverage(order);
      expect(coverage.pendingPageCount).toBe(1);
      expect(knowledgeCoverageCorrection(coverage)).toContain("same selection");
      expect(knowledgeCoverageIssues(coverage)).toContainEqual(
        expect.objectContaining({ kind: "pending-reads", count: 1 }),
      );
    }
  });

  it("settles only the earlier requirement chain, not one started after the batch (F29)", () => {
    const later = exchange(units(["doc:REQ-9"], "later"), { view: "units", query: "other" });
    expect(requiredCoverage([partialRead, batch({}), later]).pendingPageCount).toBe(1);
    expect(requiredCoverage([partialRead, partialDocumentRead, batch({})]).pendingPageCount).toBe(
      1,
    );
  });

  it("judges the latest batch, and a batch alone is no Knowledge read", () => {
    const later = batch({ coveredRequirementCount: 12 });
    expect(requiredCoverage([partialRead, batch({}), later]).pendingPageCount).toBe(1);
    expect(knowledgeTurnCoverage([batch({})])).toBeUndefined();
  });
});

describe("Keiko's own Knowledge listing is never the model's unfinished read (#4321)", () => {
  const context = { incidentalReadCallIds: ["runtime-inventory"] };
  const partialRead: ChatToolExchange = {
    ...exchange(
      {
        outcome: "succeeded",
        view: "inventory",
        totals: { documentCount: 3, documentsNotExtracted: 1 },
        items: [],
        coverage: { inventoryComplete: false, atEnd: false },
        nextCursor: "inventory-next",
      },
      { view: "inventory" },
      "keiko.knowledge.documents",
    ),
    call: {
      id: "runtime-inventory",
      name: "knowledge_documents",
      arguments: { view: "inventory" },
    },
  };
  const reference = {
    draftId: "b0e5678a-2974-4a6b-a56c-9e74fc989a85",
    draftDigest: "a".repeat(64),
  };
  const stageData = {
    outcome: "succeeded",
    ...reference,
    newDraft: true,
    itemCount: 1,
    pageCount: 1,
    unresolvedRefCount: 0,
    unresolvedRefs: [],
  };
  const stage = exchange(
    stageData,
    {
      items: [
        { ref: "task", projectId: "100", issueTypeId: "10", fields: { summary: "Reviewed item" } },
      ],
    },
    "keiko.jira.draft.stage",
  );
  const create = exchange(
    { outcome: "succeeded", issueId: "101", issueKey: "SYN-1" },
    { projectId: "100", issueTypeId: "10", fields: { summary: "Reviewed item" } },
    "keiko.jira.create",
  );
  const draftData = {
    outcome: "succeeded",
    createdCount: 1,
    existingCount: 0,
    failedCount: 0,
    uncertainCount: 0,
    skippedCount: 0,
    excludedCount: 0,
    pendingCount: 0,
    items: [{ ref: "task", state: "created", issueKey: "SYN-1" }],
  };
  const draft = exchange(draftData, reference, "keiko.jira.draft");

  it("settles incidental inventory for the real named existing-only draft replay", () => {
    const produced = draftResult("https://jira.example.invalid", [
      { ref: "first", state: "existing", issueKey: "SYN-1" },
      { ref: "second", state: "existing", issueKey: "SYN-2" },
    ]);
    expect(produced.isError).toBeUndefined();
    expect(produced.data).toMatchObject({
      outcome: "not-dispatched",
      createdCount: 0,
      existingCount: 2,
      pendingCount: 0,
      uncertainCount: 0,
    });
    const replay: ChatToolExchange = {
      ...exchange(produced.data, reference, "keiko.jira.draft"),
      mutationOutcome: "not-dispatched",
    };

    const coverage = knowledgeTurnCoverage([partialRead, replay], context);

    expect(coverage?.pendingPageCount).toBe(0);
    expect(coverage?.draftBatchCoveredRequirementCount).toBeUndefined();
    expect(knowledgeCoverageReceipt(partialRead)).toMatchObject({ nextCursor: "inventory-next" });
  });

  /** The same page opened by the model itself: whatever settles Keiko's listing, this one stays. */
  const modelPage: ChatToolExchange = {
    ...partialRead,
    call: { ...partialRead.call, id: "model-inventory" },
  };
  function expectOnlyModelPagePending(...others: readonly ChatToolExchange[]): void {
    expect(knowledgeTurnCoverage([partialRead, ...others], context)?.pendingPageCount).toBe(0);
    expect(knowledgeTurnCoverage([modelPage, ...others], context)?.pendingPageCount).toBe(1);
  }

  it("settles only its own listing, whether a replay is unnamed or durably uncertain", () => {
    const produced = draftResult("https://jira.example.invalid", [
      { ref: "task", state: "existing", issueKey: "SYN-1" },
    ]);
    const unnamed: ChatToolExchange = {
      ...exchange(produced.data, {}, "keiko.jira.draft"),
      mutationOutcome: "not-dispatched",
    };
    const uncertain: ChatToolExchange = {
      ...exchange(produced.data, reference, "keiko.jira.draft"),
      mutationOutcome: "unknown",
    };

    expectOnlyModelPagePending(unnamed);
    expectOnlyModelPagePending(uncertain);
  });

  it.each(["pending", "uncertain"] as const)(
    "settles only its own listing for a replay with another %s item",
    (state) => {
      const produced = draftResult("https://jira.example.invalid", [
        { ref: "first", state: "existing", issueKey: "SYN-1" },
        { ref: "second", state },
      ]);
      expect(produced.isError).toBe(true);
      const observed = exchange(produced.data, reference, "keiko.jira.draft");
      if (observed.result === undefined) throw new Error("Missing draft result fixture");
      const replay: ChatToolExchange = {
        ...observed,
        result: {
          ...observed.result,
          status: "failed",
          reason: "provider-reported-error",
          page: null,
          data: produced.data,
        },
        mutationOutcome: state === "pending" ? "not-dispatched" : "unknown",
      };

      expectOnlyModelPagePending(replay);
    },
  );

  it.each([
    { name: "create", settled: create },
    { name: "stage", settled: stage },
    { name: "named draft", settled: draft },
  ])(
    "does not make the attested supporting inventory a collection task after $name",
    ({ settled }) => {
      const coverage = knowledgeTurnCoverage([partialRead, settled], context);

      expect(coverage).toMatchObject({
        documentCount: 3,
        requirementCount: 0,
        readRequirementCount: 0,
        reviewedDocumentCount: 0,
        unavailableDocumentCount: 1,
        pendingPageCount: 0,
      });
      expect(coverage?.draftBatchCoveredRequirementCount).toBeUndefined();
      expect(knowledgeCoverageIssues(coverage)).toEqual([
        { kind: "unavailable-documents", count: 1 },
      ]);
      expect(knowledgeCoverageReceipt(partialRead)).toMatchObject({
        nextCursor: "inventory-next",
        coverage: { inventoryComplete: false, atEnd: false },
      });
    },
  );

  it("does not ask for the rest of Keiko's own listing after an ordinary question", () => {
    const coverage = requiredCoverage([partialRead]);
    expect(knowledgeCoverageCorrection(coverage)).toContain("same selection");
    const ordinary = knowledgeTurnCoverage([partialRead], context);
    expect(ordinary).toEqual({ ...coverage, pendingPageCount: 0 });
    expect(ordinary === undefined ? "" : knowledgeCoverageCorrection(ordinary)).toBeUndefined();
    expectOnlyModelPagePending();
  });

  it("counts a listing the model continued itself until its last page", () => {
    const page = (id: string, cursor: string, nextCursor?: string): ChatToolExchange => ({
      ...exchange(
        {
          outcome: "succeeded",
          view: "inventory",
          items: [],
          ...(nextCursor === undefined ? {} : { nextCursor }),
        },
        {},
        "keiko.knowledge.documents",
      ),
      call: { id, name: "knowledge_documents", arguments: { view: "inventory", cursor } },
    });
    const second = page("model-second", "inventory-next", "inventory-last");
    const last = page("model-last", "inventory-last");
    expect(knowledgeTurnCoverage([partialRead, second], context)?.pendingPageCount).toBe(1);
    expect(knowledgeTurnCoverage([partialRead, second, last], context)?.pendingPageCount).toBe(0);
  });

  it("keeps a page the model left open when a retry lists the sources again", () => {
    const relisted: ChatToolExchange = {
      ...partialRead,
      call: { ...partialRead.call, id: "runtime-inventory-retry" },
    };
    const retry = { incidentalReadCallIds: ["runtime-inventory", "runtime-inventory-retry"] };
    const pending = (...exchanges: readonly ChatToolExchange[]): number | undefined =>
      knowledgeTurnCoverage(exchanges, retry)?.pendingPageCount;
    expect(pending(partialRead, relisted)).toBe(0);
    expect(pending(partialRead, modelPage, relisted)).toBe(1);
    const page = (cursor: string, nextCursor?: string): ChatToolExchange =>
      exchange(
        { outcome: "succeeded", view: "inventory", items: [], nextCursor },
        { view: "inventory", cursor },
        "keiko.knowledge.documents",
      );
    const second = page("inventory-next", "inventory-last");
    expect(pending(partialRead, second, relisted)).toBe(1);
    const last = page("inventory-last");
    expect(pending(partialRead, second, relisted, last)).toBe(0);
    expect(pending(partialRead, second, relisted, second)).toBe(1);
    expect(pending(partialRead, second, relisted, second, last)).toBe(0);
    expect(pending(partialRead, second, relisted, page("elsewhere"))).toBe(1);
  });

  it("exempts only the first page, whatever id a later one carries", () => {
    const forged: ChatToolExchange = {
      ...partialRead,
      call: { ...partialRead.call, arguments: { view: "inventory", cursor: "inventory-next" } },
    };
    expect(knowledgeTurnCoverage([forged], context)?.pendingPageCount).toBe(1);
  });

  it("recognises Keiko's listing in a stored transcript by its call id alone", () => {
    const stored: ChatToolExchange = {
      ...partialRead,
      call: { ...partialRead.call, id: `${KEIKO_INVENTORY_CALL_ID_PREFIX}1` },
    };
    expect(keikoInventoryCallIds([stored, modelPage])).toEqual([stored.call.id]);
  });

  it("does not infer incidental origin from a call ID, display alias or missing context", () => {
    expect(knowledgeTurnCoverage([partialRead, create])?.pendingPageCount).toBe(1);
    expect(
      knowledgeTurnCoverage([partialRead, create], {
        incidentalReadCallIds: ["another-call"],
      })?.pendingPageCount,
    ).toBe(1);
  });

  it.each([
    { name: "whole-document read", tool: "keiko.knowledge.documents", args: { view: "read" } },
    {
      name: "whole-Pod requirements",
      tool: "keiko.knowledge.requirements",
      args: { view: "units" },
    },
    {
      name: "semantic review",
      tool: "keiko.knowledge.review",
      args: { documentScope: "aaaaaaaa" },
    },
  ])("keeps the stream of the model's own $name pending", ({ tool, args }) => {
    const requested = exchange(
      { outcome: "succeeded", view: args.view ?? "review", nextCursor: "model-next" },
      args,
      tool,
    );
    const strict = requiredCoverage([partialRead, requested, stage]);
    const observed = knowledgeTurnCoverage([partialRead, requested, stage], context);

    expect(strict.pendingPageCount).toBe(2);
    // A review works through the listed documents, so the unseen rest of the listing stays open.
    const pendingPageCount = tool === "keiko.knowledge.review" ? 2 : 1;
    expect(observed).toEqual({ ...strict, pendingPageCount });
    expect(knowledgeCoverageCorrection(strict)).toContain("same selection");
  });

  it("requires nothing more after a completed model-origin page", () => {
    const requested = exchange({ outcome: "succeeded", view: "units", items: [] });
    expectOnlyModelPagePending(requested, stage);
  });

  it.each([
    { name: "another Jira mutation", tool: "keiko.jira.comment" },
    { name: "a foreign write", tool: "external.write" },
  ])("settles only its own listing when a create is mixed with $name", ({ tool }) => {
    const otherWrite: ChatToolExchange = {
      ...exchange({ outcome: "succeeded" }, {}, tool),
      mutationOutcome: "succeeded",
    };

    expectOnlyModelPagePending(create, otherWrite);
  });

  it("settles only its own listing when a whole-Pod batch precedes a named draft", () => {
    const batch = exchange(
      {
        outcome: "succeeded",
        requirementCount: 1,
        coveredRequirementCount: 1,
        wholeCollection: true,
      },
      {},
      "keiko.jira.draft.batch",
    );
    const coverage = knowledgeTurnCoverage([partialRead, batch, draft], context);

    expectOnlyModelPagePending(batch, draft);
    expect(coverage?.draftBatchCoveredRequirementCount).toBe(1);
  });

  it.each([
    { name: "failed create", value: exchange({ outcome: "rejected" }, {}, "keiko.jira.create") },
    {
      name: "foreign create",
      value: exchange({ outcome: "succeeded", issueKey: "SYN-1" }, {}, "external.create"),
    },
    {
      name: "unrelated write",
      value: exchange({ outcome: "succeeded", issueKey: "SYN-1" }, {}, "keiko.jira.comment"),
    },
    {
      name: "unresolved stage",
      value: exchange(
        { ...stageData, unresolvedRefCount: 1, unresolvedRefs: ["parent"] },
        {},
        "keiko.jira.draft.stage",
      ),
    },
    {
      name: "unfinished draft",
      value: exchange({ ...draftData, pendingCount: 1 }, reference, "keiko.jira.draft"),
    },
    { name: "unnamed draft", value: exchange(draftData, {}, "keiko.jira.draft") },
  ])("settles only its own listing for $name", ({ value }) => {
    expectOnlyModelPagePending(value);
  });

  it("never exempts a requirements read merely because its ID was attested", () => {
    const requested: ChatToolExchange = {
      ...exchange(units(["doc:REQ-1"], "next")),
      call: {
        id: "runtime-inventory",
        name: "knowledge_requirements",
        arguments: { view: "units" },
      },
    };
    expect(knowledgeTurnCoverage([requested, stage], context)?.pendingPageCount).toBe(1);
  });
});
