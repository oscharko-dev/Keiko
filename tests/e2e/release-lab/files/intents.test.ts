import { it, expect } from "vitest";
// Load the drivers with the suite. A first import inside a case would count against its time limit.
import "../../../../scripts/testing/release-lab/files/active-responses.mjs";
// jsdom takes seconds to load; the cases below only read it from the module cache.
import "jsdom";
import { refusedAttempt } from "../../../../scripts/testing/release-lab/files/evidence.mjs";
import { assertDecisions } from "../../../../scripts/testing/release-lab/files/intents.mjs";

function event(correlationId: string, decision: string): object {
  return {
    op: "client.files-scope.decision",
    correlationId,
    decision,
    loss: "none",
    completeness: "complete",
  };
}
it("LAB-0057 requires both pending owners, one failed request and independent recovery", () => {
  const ids = { first: ["first"], second: ["second"], recovery: "reconcile" };
  const begin = event("first", "intent-pending");
  const neighbor = event("second", "intent-pending");
  const secondApplied = event("second", "intent-applied");
  const failed = event("first", "intent-failed");
  const firstCancel = event("first", "intent-send-cancelled");
  const secondCancel = event("second", "intent-send-cancelled");
  const gate = [event("first", "intent-send-refused"), event("second", "intent-send-refused")];
  const recover = [event("reconcile", "intent-pending"), event("reconcile", "intent-applied")];
  const overlap = [begin, firstCancel, neighbor, secondCancel, ...gate];
  const rows = [...overlap, failed, secondApplied, ...recover];
  assertDecisions(rows, ids);
  for (const removed of rows) {
    expect(() => {
      assertDecisions(
        rows.filter((row) => row !== removed),
        ids,
      );
    }).toThrow();
  }
  for (const mutations of [
    [...overlap, { ...failed, loss: "unknown" }, secondApplied],
    [...overlap, failed, event("first", "intent-applied")],
    [...overlap, failed, failed, secondApplied],
    [...overlap, secondApplied, failed],
    [...overlap, failed, firstCancel, secondApplied],
  ]) {
    expect(() => {
      assertDecisions([...mutations, ...recover], ids);
    }).toThrow();
  }
  const acknowledged = event("second", "acknowledged");
  assertDecisions([...overlap, failed, acknowledged, secondApplied, ...recover], ids);
  expect(() => {
    assertDecisions([...overlap, failed, acknowledged, ...recover], ids);
  }).toThrow("files-outcomes");
});

it("LAB-0057 accepts an intent and the send it cancelled in either order, and no other swap", () => {
  const ids = { first: ["first"], second: ["second"], recovery: "reconcile" };
  const log = (...first: string[]): object[] => [
    ...first.map((decision) => event("first", decision)),
    event("second", "intent-pending"),
    event("second", "intent-send-cancelled"),
    event("second", "intent-send-refused"),
    event("first", "intent-failed"),
    event("second", "intent-applied"),
    event("reconcile", "intent-pending"),
    event("reconcile", "intent-applied"),
  ];
  assertDecisions(log("intent-pending", "intent-send-cancelled", "intent-send-refused"), ids);
  assertDecisions(log("intent-send-cancelled", "intent-pending", "intent-send-refused"), ids);
  for (const decisions of [
    ["intent-send-refused", "intent-pending", "intent-send-cancelled"],
    ["intent-send-cancelled", "intent-send-refused", "intent-pending"],
    ["intent-send-cancelled", "intent-send-refused"],
  ]) {
    expect(() => {
      assertDecisions(log(...decisions), ids);
    }).toThrow("files-uncorrelated");
  }
});

it("LAB-0057 keeps the order of two intents when the first one's cancelled send arrives early", () => {
  const ids = { first: ["first"], second: ["second"], recovery: "reconcile" };
  expect(() => {
    assertDecisions(
      [
        event("first", "intent-send-cancelled"),
        event("second", "intent-pending"),
        event("second", "intent-send-cancelled"),
        event("second", "intent-send-refused"),
        event("first", "intent-pending"),
        event("first", "intent-send-refused"),
        event("first", "intent-failed"),
        event("second", "intent-applied"),
        event("reconcile", "intent-pending"),
        event("reconcile", "intent-applied"),
      ],
      ids,
    );
  }).toThrow("files-intent-order");
});

it("LAB-0057 follows a refused edge to its one suppressed repeat and to no other failure", () => {
  const attempt = (id: string, decision: string): object[] => [
    event(id, "intent-pending"),
    event(id, decision),
    event(id, "intent-failed"),
  ];
  const refused = attempt("first", "blocked-ambiguous");
  const repeated = [...refused, ...attempt("repeat", "automatic-suppressed")];
  const overtaken = [
    event("first", "intent-pending"),
    event("repeat", "intent-pending"),
    event("first", "blocked-ambiguous"),
    event("repeat", "automatic-suppressed"),
    event("repeat", "intent-failed"),
  ];
  expect(refusedAttempt(refused)).toBe("first");
  expect(refusedAttempt(repeated)).toBe("repeat");
  expect(refusedAttempt(overtaken)).toBe("repeat");
  // A repeat still under way, a second or missing warning, an accepted edge and another failure are no such end.
  for (const rows of [
    [],
    repeated.slice(0, -1),
    overtaken.slice(0, -1),
    [...refused, ...attempt("warned", "blocked-ambiguous")],
    [event("first", "intent-applied"), ...repeated],
    [...refused, ...attempt("other", "acknowledged")],
    attempt("unwarned", "automatic-suppressed"),
  ])
    expect(refusedAttempt(rows)).toBeUndefined();
});

it("rejects unchanged scope, an uncancelled turn and duplicate writes in a Files replay", async () => {
  const observed = { cancelled: true, writes: 1, before: "a".repeat(64), after: "b".repeat(64) };
  const { assertSameFingerprintScopeMutation } =
    (await import("../../../../scripts/testing/release-lab/files/active-responses.mjs")) as unknown as {
      assertSameFingerprintScopeMutation: (proof: typeof observed) => void;
    };
  expect(() => {
    assertSameFingerprintScopeMutation(observed);
  }).not.toThrow();
  for (const invalid of [
    { ...observed, after: observed.before },
    { ...observed, cancelled: false },
    { ...observed, writes: 0 },
    { ...observed, writes: 2 },
  ]) {
    expect(() => {
      assertSameFingerprintScopeMutation(invalid);
    }).toThrow("files-fingerprint-scope-change");
  }
});

it("LAB-0437 rejects any scope write, edge, or durable scope before Chat creation settles", async () => {
  const observed = { writes: 0, edges: 0, scopes: 0 };
  const { assertFilesCreationBindRefused } =
    (await import("../../../../scripts/testing/release-lab/files/active-responses.mjs")) as unknown as {
      assertFilesCreationBindRefused: (proof: typeof observed) => void;
    };
  expect(() => {
    assertFilesCreationBindRefused(observed);
  }).not.toThrow();
  for (const admitted of [
    { ...observed, writes: 1 },
    { ...observed, edges: 1 },
    { ...observed, scopes: 1 },
    { writes: 1, edges: 1, scopes: 1 },
  ]) {
    expect(() => {
      assertFilesCreationBindRefused(admitted);
    }).toThrow("files-create-bind-not-refused");
  }
});

it("LAB-0437 latches an added and removed real SVG edge with no badge", async () => {
  const { filesCreationEdgeSelector, matchesFilesCreationEdge, observeFilesCreationEdges } =
    (await import("../../../../scripts/testing/release-lab/files/active-responses.mjs")) as unknown as {
      filesCreationEdgeSelector: string;
      matchesFilesCreationEdge: (paths: readonly Element[], expectedId: string) => boolean;
      observeFilesCreationEdges: (
        root: Element,
        selector: string,
      ) => { published(): boolean; stop(): void };
    };
  const jsdomPath = "jsdom";
  const { JSDOM } = (await import(jsdomPath)) as {
    JSDOM: new () => { window: Window };
  };
  const { window } = new JSDOM();
  const root = window.document.documentElement;
  const svg = window.document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.innerHTML = '<path class="conn-path conn-temp" d="M1,1 C2,1 3,1 4,1" />';
  window.document.body.append(svg);
  const history = observeFilesCreationEdges(root, filesCreationEdgeSelector);
  try {
    expect(history.published()).toBe(false);
    svg.insertAdjacentHTML(
      "beforeend",
      '<g><path id="conn-path-files~chat" class="conn-path" d="M1,1 C2,1 3,1 4,1" /></g>',
    );
    const paths = [...svg.querySelectorAll(filesCreationEdgeSelector)];
    expect(matchesFilesCreationEdge(paths, "conn-path-files~chat")).toBe(true);
    expect(matchesFilesCreationEdge(paths, "conn-path-chat~files")).toBe(false);
    expect(matchesFilesCreationEdge([...paths, ...paths], "conn-path-files~chat")).toBe(false);
    paths[0]?.removeAttribute("d");
    expect(matchesFilesCreationEdge(paths, "conn-path-files~chat")).toBe(false);
    svg.querySelector("g")?.remove();
    expect(root.querySelector(filesCreationEdgeSelector)).toBeNull();
    expect(root.querySelector(".conn-badge")).toBeNull();
    expect(history.published()).toBe(true);
  } finally {
    history.stop();
    window.close();
  }
});

it("keeps the first directory fault away from equal-root reconciliation", async () => {
  const docs = { kind: "directory", relativePaths: ["docs"] };
  const root = { kind: "workspace-root", relativePaths: [] };
  const write = (
    connectedScopes: readonly (typeof docs)[],
  ): { method(): string; url(): string; postDataJSON(): object } => ({
    method: (): string => "PATCH",
    url: (): string => "http://127.0.0.1:1983/api/chats?id=chat",
    postDataJSON: (): object => ({ connectedScopes }),
  });
  const { isSingleDirectoryScopeWrite } =
    (await import("../../../../scripts/testing/release-lab/files/intents.mjs")) as unknown as {
      isSingleDirectoryScopeWrite: (request: ReturnType<typeof write>, path: string) => boolean;
    };
  expect(isSingleDirectoryScopeWrite(write([docs]), "docs")).toBe(true);
  expect(isSingleDirectoryScopeWrite(write([docs, root]), "docs")).toBe(false);
});

it("requires both persisted scope and admission to agree with the compensation outcome", async () => {
  const restored = {
    settlement: 200,
    baseline: true,
    retainedCommit: false,
    blocked: false,
    timeoutRecovered: true,
    released: true,
  };
  const retained = {
    settlement: "net::ERR_FAILED",
    baseline: false,
    retainedCommit: true,
    blocked: true,
    timeoutRecovered: false,
    released: false,
  };
  const { assertBindCompensationOutcome } =
    (await import("../../../../scripts/testing/release-lab/files/intents.mjs")) as unknown as {
      assertBindCompensationOutcome: (
        proof: typeof restored | typeof retained,
        expectedRestore: boolean,
      ) => void;
    };
  assertBindCompensationOutcome(restored, true);
  assertBindCompensationOutcome(retained, false);
  for (const altered of [
    retained,
    { ...restored, baseline: false },
    { ...restored, released: false },
  ]) {
    expect(() => {
      assertBindCompensationOutcome(altered, true);
    }).toThrow("files-compensation-outcome");
  }
  for (const altered of [
    restored,
    { ...retained, blocked: false },
    { ...retained, retainedCommit: false },
  ]) {
    expect(() => {
      assertBindCompensationOutcome(altered, false);
    }).toThrow("files-compensation-outcome");
  }
});

it("keeps independent bind outcomes after an earlier arm fails", async () => {
  const { collectBindAdmissionOutcomes } =
    (await import("../../../../scripts/testing/release-lab/files/intents.mjs")) as unknown as {
      collectBindAdmissionOutcomes: (
        options: object,
        exercise: (arm: string) => Promise<void>,
      ) => Promise<unknown>;
    };
  const calls: string[] = [];
  const results = await collectBindAdmissionOutcomes({}, (arm) => {
    calls.push(arm);
    return arm === "initial"
      ? Promise.reject(new Error("untrusted test diagnostic"))
      : Promise.resolve();
  });
  expect(calls).toEqual([
    "initial",
    "equal-root",
    "settled-retired",
    "late-compensation",
    "failed-compensation",
  ]);
  expect(results).toEqual([
    {
      arm: "initial",
      status: "failed",
      negativeControl: "unproven",
      failureCode: "case-exception",
    },
    ...calls.slice(1).map((arm) => ({ arm, status: "passed", negativeControl: "passed" })),
  ]);
});
