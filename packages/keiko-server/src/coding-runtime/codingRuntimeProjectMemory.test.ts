// #4214: the coding run's project memory port honours the memory switches, asked at every run start.

import { afterEach, describe, expect, it, vi } from "vitest";
import { createInMemoryEvidenceStore } from "@oscharko-dev/keiko-evidence";
import { auditRunIdFor } from "../memory-audit-handler.js";
import {
  addProjectFact,
  mismatchedTopic,
  closeMemoryFixtures,
  PROJECT_FACT_BODY,
  PROJECT_FACT_ID,
  vaultWithProjectFact,
} from "./test-support/projectMemory.js";
import type { MemoryEdgeId, MemoryId } from "@oscharko-dev/keiko-contracts";
import {
  CORRECTED_MEMORY_REASON,
  UNCONFIRMED_MEMORY_UPDATE_REASON,
} from "@oscharko-dev/keiko-contracts/memory";
import { sha256Hex } from "@oscharko-dev/keiko-security/hashing";
import {
  admittedProjectMemoryContext,
  CodingRunMemoryLedger,
  codingRuntimeProjectMemoryScopes,
  createCodingRuntimeProjectMemoryPort,
} from "./codingRuntimeProjectMemory.js";
import { emptyWordBackground, messageWordBackground } from "./test-support/messageHistory.js";
import type { MemoryWordBackground } from "@oscharko-dev/keiko-memory-retrieval";

afterEach(closeMemoryFixtures);

describe("createCodingRuntimeProjectMemoryPort", () => {
  it("records project memory use only for a delivery admitted while Memory was on", async () => {
    const now = 1_700_000_000_000;
    const evidenceStore = createInMemoryEvidenceStore();
    let enabled = true;
    const port = createCodingRuntimeProjectMemoryPort({
      wordBackground: () => messageWordBackground(),
      vault: vaultWithProjectFact("/repo"),
      evidenceStore,
      redactString: (value) => value,
      now: () => now,
      isEnabled: () => enabled,
    });
    const prepared = await port.getContextForRun({
      runId: "run-1",
      taskIntent: "format the repository with Prettier",
      scopes: codingRuntimeProjectMemoryScopes("/repo"),
    });
    const evidence = (): string => evidenceStore.get(auditRunIdFor(now)) ?? "";
    expect(evidence()).toContain("memory:retrieved");
    expect(evidence()).not.toContain("memory:workflow-used");

    // With Memory off, nothing is admitted at the send boundary, so no receipt can follow; a
    // receipt nothing admitted stays gated by the current switch.
    enabled = false;
    prepared.recordUse?.();
    expect(evidence()).not.toContain("memory:workflow-used");
    const refused = prepared.admit?.();
    expect(refused).toMatchObject({ text: "", includedMemoryIds: [] });
    refused?.recordUse?.();
    expect(evidence()).not.toContain("memory:workflow-used");

    // A delivery admitted while Memory was on keeps its audit even if Memory is switched off
    // before the receipt arrives (#4698 review).
    enabled = true;
    const admitted = prepared.admit?.();
    expect(admitted?.includedMemoryIds).toEqual(["mem-coding-1"]);
    enabled = false;
    admitted?.recordUse?.();
    expect(evidence()).toContain("memory:workflow-used");
  });

  it("reads project memory while it is enabled and not while the switches are off", async () => {
    const repositoryRoot = "/repo";
    let enabled = true;
    const port = createCodingRuntimeProjectMemoryPort({
      wordBackground: () => messageWordBackground(),
      vault: vaultWithProjectFact(repositoryRoot),
      evidenceStore: createInMemoryEvidenceStore(),
      redactString: (value) => value,
      isEnabled: () => enabled,
    });
    const request = {
      runId: "run-1",
      taskIntent: "format the repository with Prettier",
      scopes: codingRuntimeProjectMemoryScopes(repositoryRoot),
    };

    expect((await port.getContextForRun(request)).includedMemoryIds).toEqual(["mem-coding-1"]);
    expect(port.isEnabled?.()).toBe(true);

    enabled = false;
    expect(port.isEnabled?.()).toBe(false);
    expect(await port.getContextForRun(request)).toEqual({ text: "", includedMemoryIds: [] });

    enabled = true;
    expect((await port.getContextForRun(request)).includedMemoryIds).toEqual(["mem-coding-1"]);
  });

  it("stays always on when no switch is wired, as before", async () => {
    const repositoryRoot = "/repo";
    const port = createCodingRuntimeProjectMemoryPort({
      wordBackground: () => messageWordBackground(),
      vault: vaultWithProjectFact(repositoryRoot),
      evidenceStore: createInMemoryEvidenceStore(),
      redactString: (value) => value,
    });
    expect(port.isEnabled).toBeUndefined();
    const context = await port.getContextForRun({
      runId: "run-2",
      taskIntent: "format the repository with Prettier",
      scopes: codingRuntimeProjectMemoryScopes(repositoryRoot),
    });
    expect(context.includedMemoryIds).toEqual(["mem-coding-1"]);
  });
});

describe("memories a Coding run used", () => {
  const scopes = codingRuntimeProjectMemoryScopes("/repo");

  function portFor(
    vault: ReturnType<typeof vaultWithProjectFact>,
    enabled: () => boolean,
    withScores = false,
  ): ReturnType<typeof createCodingRuntimeProjectMemoryPort> {
    return createCodingRuntimeProjectMemoryPort({
      recallScores: withScores ? mismatchedTopic : undefined,
      wordBackground: () => messageWordBackground(),
      vault,
      evidenceStore: createInMemoryEvidenceStore(),
      redactString: (value) => value,
      isEnabled: enabled,
    });
  }

  it("lists a start-context memory only once the run's prompt took it", async () => {
    const port = portFor(vaultWithProjectFact("/repo"), () => true);
    const prepared = await port.getContextForRun({
      runId: "run-start",
      taskIntent: "format the repository with Prettier",
      scopes,
    });
    expect(port.memoriesUsedInRun?.("run-start").memories).toEqual([]);
    prepared.recordUse?.();
    expect(port.memoriesUsedInRun?.("run-start").memories).toEqual([
      { memoryId: PROJECT_FACT_ID, bodyExcerpt: PROJECT_FACT_BODY, via: "start" },
    ]);
    expect(port.memoriesUsedInRun?.("another-run").memories).toEqual([]);
  });

  // #4698 review (thread 4908824709): the disclosure reads its ids in one scoped batch, never
  // one record per id.
  it("reads the listed memories in one scoped batch", async () => {
    const vault = vaultWithProjectFact("/repo");
    const port = portFor(vault, () => true);
    const prepared = await port.getContextForRun({
      runId: "run-batch",
      taskIntent: "format the repository with Prettier",
      scopes,
    });
    prepared.recordUse?.();
    const batch = vi.spyOn(vault, "getAcceptedMemoriesByIds");
    const single = vi.spyOn(vault, "getMemory");
    expect(port.memoriesUsedInRun?.("run-batch").memories).toHaveLength(1);
    expect(batch).toHaveBeenCalledTimes(1);
    expect(batch).toHaveBeenCalledWith([PROJECT_FACT_ID], scopes);
    expect(single).not.toHaveBeenCalled();
    batch.mockRestore();
    single.mockRestore();
  });

  it("records a mid-run recall once its receipt is committed, and keeps how a memory first came", async () => {
    const port = portFor(vaultWithProjectFact("/repo"), () => true);
    const recalled = await port.recallForRun?.({
      runId: "run-recall",
      taskIntent: "Which formatter does this repository use? Prettier?",
      scopes,
    });
    expect(recalled?.includedMemoryIds).toEqual([PROJECT_FACT_ID]);
    expect(recalled?.text).toContain(PROJECT_FACT_BODY);
    // Found is not used: nothing is recorded until the answer was delivered.
    expect(port.memoriesUsedInRun?.("run-recall").memories).toEqual([]);
    recalled?.recordUse?.();
    expect(port.memoriesUsedInRun?.("run-recall").memories).toEqual([
      { memoryId: PROJECT_FACT_ID, bodyExcerpt: PROJECT_FACT_BODY, via: "recall" },
    ]);
    const prepared = await port.getContextForRun({
      runId: "run-recall",
      taskIntent: "format the repository with Prettier",
      scopes,
    });
    prepared.recordUse?.();
    expect(port.memoriesUsedInRun?.("run-recall").memories.map(({ via }) => via)).toEqual([
      "recall",
    ]);
  });

  it.each(["CI", "UI", "DB", "PR", "Go"])(
    "recalls a project fact about %s by its longer words, not by the short name alone",
    async (term) => {
      const vault = vaultWithProjectFact("/repo");
      const factId = "mem-short-term" as MemoryId;
      const body = `${term} uses dedicated infrastructure.`;
      addProjectFact(vault, "/repo", factId, body);
      addProjectFact(vault, "/repo", "mem-longer-word" as MemoryId, `${term}Related uses a proxy.`);
      addProjectFact(vault, "/repo", "mem-ordinary-go" as MemoryId, "I go running every Friday.");
      const port = portFor(vault, () => true);
      const ask = (taskIntent: string): ReturnType<NonNullable<typeof port.recallForRun>> =>
        port.recallForRun?.({ runId: "run-short-term", taskIntent, scopes }) ??
        Promise.reject(new Error("Expected a recall path."));
      expect((await ask(`Explain ${term}`)).includedMemoryIds).toEqual([]);
      const recalled = await ask(`Explain the ${term} infrastructure`);
      expect(recalled.includedMemoryIds).toEqual([factId]);
      expect(recalled.text).toContain(body);
    },
  );

  it.each([
    ["Which formatter uses Prettier?", "uses"],
    ["Which formatter is using Prettier?", "using"],
    ["Which formatter used Prettier?", "used"],
    ["Welcher Formatter verwendet Prettier?", "verwendet"],
  ])("requires a topic beyond the shared verb in %s", async (question, sharedVerb) => {
    const vault = vaultWithProjectFact("/repo");
    const unrelated = [
      { id: "mem-ci", body: `CI ${sharedVerb} isolated runners.` },
      { id: "mem-ui", body: `UI ${sharedVerb} dedicated assets.` },
      { id: "mem-go", body: `The Go module ${sharedVerb} isolated sockets.` },
    ];
    for (const fact of unrelated) addProjectFact(vault, "/repo", fact.id as MemoryId, fact.body);
    const port = portFor(vault, () => true);
    const recalled = await port.recallForRun?.({
      runId: "run-topic-precision",
      taskIntent: question,
      scopes,
    });
    expect(recalled?.includedMemoryIds).toEqual([PROJECT_FACT_ID]);
    expect(recalled?.text).toContain(PROJECT_FACT_BODY);
    for (const fact of unrelated) expect(recalled?.text).not.toContain(fact.body);
  });

  async function recallsByShortName(
    question: string,
    expected: string | readonly string[],
    withScores = false,
  ): Promise<void> {
    const vault = vaultWithProjectFact("/repo");
    addProjectFact(vault, "/repo", "mem-go-topic" as MemoryId, "Go uses isolated sockets.");
    addProjectFact(vault, "/repo", "mem-ci-topic" as MemoryId, "CI records every deployment.");
    addProjectFact(vault, "/repo", "mem-ci-label" as MemoryId, 'This caption is "CI".');
    addProjectFact(vault, "/repo", "mem-ci-ui-list" as MemoryId, "Press Go and CI.");
    addProjectFact(vault, "/repo", "mem-go-verb" as MemoryId, "Go find the laundry basket.");
    addProjectFact(vault, "/repo", "mem-go-label-en" as MemoryId, 'The caption is "Go".');
    addProjectFact(
      vault,
      "/repo",
      "mem-go-label-technical" as MemoryId,
      "Go is a module indicator.",
    );
    addProjectFact(vault, "/repo", "mem-go-label-de" as MemoryId, 'Das Symbol ist "Go".');
    const recalled = await portFor(vault, () => true, withScores).recallForRun?.({
      runId: "run-short-topic-precision",
      taskIntent: question,
      scopes,
    });
    const ids = typeof expected === "string" ? [expected] : [...expected];
    expect(recalled?.includedMemoryIds).toHaveLength(ids.length);
    expect(recalled?.includedMemoryIds).toEqual(expect.arrayContaining(ids));
  }

  it.each([
    ["Could you explain Go, then summarize the trade-offs?", []],
    [
      "CI means customer interview in this doc. The CI pipeline has three candidates this week. Check Prettier.",
      PROJECT_FACT_ID,
    ],
    [
      "CI means customer interview in our research notes. How do we run CI when GitHub Actions starts the release workflow?",
      [],
    ],
    ["Warum haben wir Go gewählt?", []],
    ["Go is slow here.", []],
    ["Go env GOPATH prints the workspace location.", []],
    ["Go install golang.org/x/tools/gopls@latest is our tool setup command.", []],
    ["Go test ./... is our verification command.", []],
    ["CI ist kontinuierliche Integration. Was haben wir dazu entschieden?", []],
    ["CI is broken. What did we decide?", []],
    ["Explain the Go board game. Check Prettier.", PROJECT_FACT_ID],
    ["Go ahead and check the Prettier formatter.", PROJECT_FACT_ID],
    ["Go check the Prettier formatter.", PROJECT_FACT_ID],
    ["Please review logs. Go check the Prettier formatter.", PROJECT_FACT_ID],
    ["Go use the Prettier formatter.", PROJECT_FACT_ID],
    ['Click the "Go" button for the Prettier formatter.', PROJECT_FACT_ID],
    ["We use Go for the launch button. Check the Prettier formatter.", PROJECT_FACT_ID],
    ['Click the "CI toggle" and check the Prettier formatter.', PROJECT_FACT_ID],
    ['Click "CI" and check the Prettier formatter.', PROJECT_FACT_ID],
    ["Click CI and check the Prettier formatter.", PROJECT_FACT_ID],
    ["Tap the CI and check the Prettier formatter.", PROJECT_FACT_ID],
    ["Klicke auf CI. Prüfe den Prettier-Formatter.", PROJECT_FACT_ID],
    ['Click the "CI". Explain CI.', []],
    ["Click Go and CI and check the Prettier formatter.", PROJECT_FACT_ID],
    ["Click Go and explain CI.", []],
    ["The CI launch button starts Prettier.", PROJECT_FACT_ID],
    ["Go compiler is a programming toolchain or approval button. Check Prettier.", PROJECT_FACT_ID],
    ["CI stands for continuous integration.", []],
    ["CI stands for continuous integration and runs routine checks.", []],
    ['CI means "continuous integration". Check Prettier.', PROJECT_FACT_ID],
    ["Click “Done when CI” and check the Prettier formatter.", PROJECT_FACT_ID],
    ["Click “Continue; CI” and check the Prettier formatter.", PROJECT_FACT_ID],
    ["Click “Done\nCI” and check the Prettier formatter.", PROJECT_FACT_ID],
    ["Check the Prettier formatter. Click “Done when CI.", PROJECT_FACT_ID],
    ["Click “Done when CI”. Explain CI.", []],
    ["Explain CI. Click Go and CI and check the Prettier formatter.", PROJECT_FACT_ID],
    ["Read the file at use/Go. Check Prettier.", PROJECT_FACT_ID],
    ["Go in this workspace—use Prettier to format the README.", PROJECT_FACT_ID],
    ['Die Schaltfläche heißt "CI". Prüfe den Prettier-Formatter.', PROJECT_FACT_ID],
    ["Explain how we use Prettier in this project:\nGo check the README.", PROJECT_FACT_ID],
    ["Go is a board game, and this compiler visualizes matches. Check Prettier.", PROJECT_FACT_ID],
    ["How does CI run when the button is disabled?", []],
    ["Go is a board game. Check the Prettier formatter.", PROJECT_FACT_ID],
    ["Explain Go as a language-independent board game. Check Prettier.", PROJECT_FACT_ID],
    ["Explain Go as a language-learning game. Check Prettier.", PROJECT_FACT_ID],
    ["Explain Go as a language learning game. Check Prettier.", PROJECT_FACT_ID],
    ["Explain Go as a programming language.", []],
    ["Explain Go and summarize the trade-offs.", []],
    ["Explain the Go runtime for a toolbar extension.", []],
    [
      'CI means "continue immediately" in these notes. Check the Prettier formatter.',
      PROJECT_FACT_ID,
    ],
    ["Explain Go in our project as a language-learning game. Check Prettier.", PROJECT_FACT_ID],
    ["Erkläre, wie wir Go im Projekt nutzen als Brettspiel. Prüfe Prettier.", PROJECT_FACT_ID],
    ["Explain CI as a board game. Check Prettier.", PROJECT_FACT_ID],
    ["Explain Go in our project as a programming language.", []],
    ["Explain CI as infrastructure.", []],
    ["Go is our runtime toggle. Check the Prettier formatter.", PROJECT_FACT_ID],
    ["Go compiler is our runtime toggle. Check the Prettier formatter.", PROJECT_FACT_ID],
    [
      "Go compiler is a programming toolchain or an approval button. Check the Prettier formatter.",
      PROJECT_FACT_ID,
    ],
    ["Go Laufzeit ist unsere Start-Schaltfläche. Prüfe den Prettier-Formatter.", PROJECT_FACT_ID],
    ["Go compiler, the green submit button, starts the Prettier checker.", PROJECT_FACT_ID],
    [
      "Go is our runtime in the toolbar, a button that triggers the Prettier checker.",
      PROJECT_FACT_ID,
    ],
    ['The "Go Compiler" button starts Prettier.', PROJECT_FACT_ID],
    ["The 'Go Compiler' button starts Prettier.", PROJECT_FACT_ID],
    ['Use "Go compiler". Check the Prettier formatter.', PROJECT_FACT_ID],
    ["Go is our runtime-toggle. Check the Prettier formatter.", PROJECT_FACT_ID],
    ["Go ist unsere Laufzeit-Umschaltung. Prüfe den Prettier-Formatter.", PROJECT_FACT_ID],
    ["We use Go as the submit button's label. Check the Prettier formatter.", PROJECT_FACT_ID],
    ["We use Go, as the submit button's label. Check the Prettier formatter.", PROJECT_FACT_ID],
    [
      "We use Go in this project as the submit button’s label. Check the Prettier formatter.",
      PROJECT_FACT_ID,
    ],
    [
      "Use Go on this screen, the green submit button. Check the Prettier formatter.",
      PROJECT_FACT_ID,
    ],
    [
      "Use Go compiler on this screen, the green submit button. Check the Prettier formatter.",
      PROJECT_FACT_ID,
    ],
    ["Use Go, the big green button. Check the Prettier formatter.", PROJECT_FACT_ID],
    ["Explain Go, the UI toggle. Check the Prettier formatter.", PROJECT_FACT_ID],
    ["Explain Go,\nthe UI toggle. Check the Prettier formatter.", PROJECT_FACT_ID],
    ["Explain Go: the UI toggle. Check the Prettier formatter.", PROJECT_FACT_ID],
    ["Erkläre Go, die Schaltfläche. Prüfe den Prettier-Formatter.", PROJECT_FACT_ID],
    ["Go has a compiler icon. Check the Prettier formatter.", PROJECT_FACT_ID],
    ["Go runtime toggle? Check the Prettier formatter.", PROJECT_FACT_ID],
    ['The button label is "Go". Check the Prettier formatter.', PROJECT_FACT_ID],
    ['Die Beschriftung ist "Go". Prüfe den Prettier-Formatter.', PROJECT_FACT_ID],
    ['The option ends in "Go". Check the Prettier formatter.', PROJECT_FACT_ID],
    ['Die Beschreibung endet mit "Go". Prüfe den Prettier-Formatter.', PROJECT_FACT_ID],
    ["What is Go?", []],
    ["Was ist Go?", []],
    ["What do we know about Go?", []],
    ["Was wissen wir über Go?", []],
    ["Explain Go.", []],
    ["Use Go.", []],
    ["Erkläre Go.", []],
    ["Explain `Go`.", []],
    ["Go runtime?", []],
    ["Go is a programming language?", []],
    ["Go compiler for this target?", []],
    ["Go compiler is a programming toolchain.", []],
    ["Go compiler is a programming toolchain or the language runtime.", []],
    ["Go compiler for this target? The launch display is a runtime toggle.", []],
    ["Go is a programming language in our stack.", []],
    ["Go compiler, a programming language toolchain.", []],
    ['Use "Go" in this project.', []],
    ['Inspect the "CI runner" in our project.', []],
    ["Explain how we use Go in this project.", []],
    ["Explain how we use Go in this project and give examples.", []],
    ["Erkläre, wie wir Go im Projekt nutzen, und nenne Beispiele.", []],
    ["Explain CI.", []],
    ['CI means "continuous integrity" in these notes. Check Prettier.', PROJECT_FACT_ID],
    ["CI means continuous integrity in these notes. Check Prettier.", PROJECT_FACT_ID],
    ['What did we decide about continuous integration? CI means "継続的インテグレーション".', []],
    ['CI means "intégration continue".', []],
    ["Go check Prettier.", PROJECT_FACT_ID],
    [
      "CI means customer interview. Schedule CI with our user panel, then review the Docker build. Check Prettier.",
      PROJECT_FACT_ID,
    ],
    [
      'Continuous integration is explicitly not what we mean. CI means "the green light". Check Prettier.',
      PROJECT_FACT_ID,
    ],
    [
      "CI means customer interview on the research board. How do we configure CI in GitHub Actions?",
      [],
    ],
    [
      "What did we decide about CI? I use CI to mean customer interview in these notes. Check Prettier.",
      PROJECT_FACT_ID,
    ],
    [
      'This is not continuous integration. CI means "the green light". Check Prettier.',
      PROJECT_FACT_ID,
    ],
    ["When Prettier passes, Go celebrate.", PROJECT_FACT_ID],
    ["CI here means customer interview. Check Prettier.", PROJECT_FACT_ID],
    ["CI is short for customer interview. Check Prettier.", PROJECT_FACT_ID],
    [
      "In these notes, CI means customer interview. What did we decide about CI? Check Prettier.",
      PROJECT_FACT_ID,
    ],
    ["What does CI mean? CI means customer interview. Check Prettier.", PROJECT_FACT_ID],
    ["You can Go ahead. Check Prettier.", PROJECT_FACT_ID],
    ["The CI-Button is green. Check Prettier.", PROJECT_FACT_ID],
    ["Clicking CI does nothing. Check Prettier.", PROJECT_FACT_ID],
    ["How does CI test our login screen?", []],
    ["Why does CI check issue labels?", []],
    ["Why did we choose `CI`?", []],
    ["CI means customer interview here. Explain CI as infrastructure.", []],
    ["Now, Go check Prettier.", PROJECT_FACT_ID],
    ["Please, Go check Prettier.", PROJECT_FACT_ID],
    [
      'What did we decide about continuous integration? CI means "continuously integrating changes".',
      [],
    ],
    ['What did we decide about continuous integration? CI means "integrare continuă".', []],
    ["Go Check Prettier.", PROJECT_FACT_ID],
    ["Go CHECK Prettier.", PROJECT_FACT_ID],
    ["How do we use Go in game development?", []],
    ["Go supports game development.", []],
    ["How do we use CI for game development?", []],
    ["What did we decide about continuous integration? CI means intégration continue.", []],
    ['Explain "CI".', []],
    // The question asks how the project uses Go, and "Go uses isolated sockets." says how: the
    // memory answers it.
    ["Explain how our project uses Go and CI.", "mem-go-topic"],
    [
      'Go is our programming language. Click the "CI toggle" and check the Prettier formatter.',
      PROJECT_FACT_ID,
    ],
    ["Go check the compiler for this project. Check the Prettier formatter.", PROJECT_FACT_ID],
    // The question asks how the project uses Go, and "Go uses isolated sockets." says how: the
    // memory answers it.
    [
      "Explain how we use Go in this project. The launcher uses a circle as its emblem.",
      "mem-go-topic",
    ],
    ["We use Go in this project as its main programming language.", []],
    ["Use Go in this project — a statically typed programming language.", []],
    ["Explain Go, a statically typed programming language.", []],
    ["Explain Go — a statically typed programming language.", []],
    ["Explain Go, in this project.", []],
    ["Erkläre `Go` für dieses Vorhaben.", []],
    ["Go is a widely used statically typed programming language for backend services.", []],
    ["We use Go as the project's programming language.", []],
  ])("never recalls a memory by a short name alone in %s", recallsByShortName);

  it.each([
    [
      "Explain how the Go board game uses black stones in this project. Check Prettier.",
      PROJECT_FACT_ID,
    ],
    ["Our project uses Go as a language-learning game. Check Prettier.", PROJECT_FACT_ID],
  ])(
    "uses the semantic floor and never recalls a memory by a short name alone in %s",
    async (question, expected) => recallsByShortName(question, expected, true),
  );

  it("matches a question by the words of a decision's delivered reason", async () => {
    const vault = vaultWithProjectFact("/repo");
    const sample = vault.getMemory(PROJECT_FACT_ID);
    if (sample === undefined) throw new Error("Missing Memory fixture");
    const decisionId = "mem-coding-decision" as MemoryId;
    const reason = "The CI workers share build infrastructure.";
    vault.insertMemory({
      ...sample,
      id: decisionId,
      type: "decision",
      body: "Use a dedicated queue.",
      payload: { kind: "key-value", entries: [{ key: "reason", value: reason }] },
    });
    vault.insertMemory({
      ...sample,
      id: "mem-coding-provenance" as MemoryId,
      body: "The test cases are hermetic.",
      provenance: { ...sample.provenance, captureRationale: "Observed in CI." },
    });
    const port = portFor(vault, () => true);
    const recalled = await port.recallForRun?.({
      runId: "run-decision-reason",
      taskIntent: "Explain the CI infrastructure",
      scopes,
    });
    expect(recalled?.includedMemoryIds).toEqual([decisionId]);
    expect(recalled?.text).toContain(reason);
  });

  // #4698 review: the list shows what the run received. An edit in place keeps the id, so the
  // receipt is bound to the body's digest, and a memory edited since is no longer listed.
  it("does not show an edited memory's new wording as what an earlier run received", async () => {
    const vault = vaultWithProjectFact("/repo");
    const port = portFor(vault, () => true);
    const prepared = await port.getContextForRun({
      runId: "run-edited",
      taskIntent: "format the repository with Prettier",
      scopes,
    });
    prepared.recordUse?.();
    expect(port.memoriesUsedInRun?.("run-edited").memories).toHaveLength(1);
    vault.updateMemory(PROJECT_FACT_ID, { body: "Use Biome, not Prettier." }, 1_700_000_000_002);
    expect(port.memoriesUsedInRun?.("run-edited").memories).toEqual([]);
  });

  it("credits only the memories a bounded answer delivered", async () => {
    const port = portFor(vaultWithProjectFact("/repo"), () => true);
    const recalled = await port.recallForRun?.({
      runId: "run-cut",
      taskIntent: "Which formatter does this repository use? Prettier?",
      scopes,
    });
    expect(recalled?.entries?.map(({ memoryId }) => memoryId)).toEqual([PROJECT_FACT_ID]);
    recalled?.recordUse?.([]);
    expect(port.memoriesUsedInRun?.("run-cut").memories).toEqual([]);
    recalled?.recordUse?.([PROJECT_FACT_ID]);
    expect(port.memoriesUsedInRun?.("run-cut").memories).toHaveLength(1);
  });

  it("recalls and lists nothing while memory is off, and drops a memory forgotten since", async () => {
    let enabled = false;
    const vault = vaultWithProjectFact("/repo");
    const port = portFor(vault, () => enabled);
    const request = { runId: "run-off", taskIntent: "Prettier formatting", scopes };
    expect(await port.recallForRun?.(request)).toEqual({ text: "", includedMemoryIds: [] });
    enabled = true;
    (await port.recallForRun?.(request))?.recordUse?.();
    expect(port.memoriesUsedInRun?.("run-off").memories).toHaveLength(1);
    enabled = false;
    expect(port.memoriesUsedInRun?.("run-off").memories).toEqual([]);
    enabled = true;
    vault.updateMemory(PROJECT_FACT_ID, { status: "forgotten" }, 1_700_000_000_001);
    expect(port.memoriesUsedInRun?.("run-off").memories).toEqual([]);
  });
});

// #4698 review: a missing receipt never reads as "the run used no memory".
describe("a run whose memory use is unknown", () => {
  const scopes = codingRuntimeProjectMemoryScopes("/repo");
  const NONE = { memories: [], partial: false, unavailable: false };
  const UNKNOWN = { memories: [], partial: false, unavailable: true };

  function port(
    vault = vaultWithProjectFact("/repo"),
  ): ReturnType<typeof createCodingRuntimeProjectMemoryPort> {
    return createCodingRuntimeProjectMemoryPort({
      wordBackground: () => messageWordBackground(),
      vault,
      evidenceStore: createInMemoryEvidenceStore(),
      redactString: (value) => value,
      isEnabled: () => true,
    });
  }

  it("says the use is unknown for a run that never began in this process", () => {
    // A run from before a restart: the process-local ledger never saw it.
    expect(port().memoriesUsedInRun?.("run-before-restart")).toEqual(UNKNOWN);
  });

  it("lists no memory, known, for a run that began and received none, live or settled", () => {
    const memory = port();
    memory.runBegan?.("run-plain");
    expect(memory.memoriesUsedInRun?.("run-plain")).toEqual(NONE);
    memory.runSettled?.("run-plain");
    expect(memory.memoriesUsedInRun?.("run-plain")).toEqual(NONE);
  });

  it("says the use is unknown once a run that held memories gave way", async () => {
    const memory = port();
    memory.runBegan?.("run-used");
    const prepared = await memory.getContextForRun({
      runId: "run-used",
      taskIntent: "format the repository with Prettier",
      scopes,
    });
    prepared.recordUse?.();
    expect(memory.memoriesUsedInRun?.("run-used").memories).toHaveLength(1);
    memory.runForgotten?.("run-used");
    expect(memory.memoriesUsedInRun?.("run-used")).toEqual(UNKNOWN);
  });

  it("lists memories a continued session brought as start context", () => {
    const memory = port();
    memory.runBegan?.("run-continued");
    memory.sessionContinuity?.inherit("run-continued", scopes, {
      memories: [{ memoryId: PROJECT_FACT_ID, bodySha256: sha256Hex(PROJECT_FACT_BODY) }],
      complete: true,
    });
    expect(memory.memoriesUsedInRun?.("run-continued")).toEqual({
      memories: [{ memoryId: PROJECT_FACT_ID, bodyExcerpt: PROJECT_FACT_BODY, via: "start" }],
      partial: false,
      unavailable: false,
    });
  });

  it("says the list is incomplete when memory text reached the run that no digest names", () => {
    const memory = port();
    memory.runBegan?.("run-unnamed");
    memory.sessionContinuity?.inherit("run-unnamed", scopes, { memories: [], complete: false });
    expect(memory.memoriesUsedInRun?.("run-unnamed")).toEqual({
      memories: [],
      partial: true,
      unavailable: false,
    });
  });
});

// #4698 review: the ledger records a delivery before the fallible audit, so a failing audit never
// leaves delivered text out of what the run's session is known to hold.
describe("a delivery whose audit fails", () => {
  it("is still recorded as what the run holds", async () => {
    const port = createCodingRuntimeProjectMemoryPort({
      wordBackground: () => messageWordBackground(),
      vault: vaultWithProjectFact("/repo"),
      evidenceStore: createInMemoryEvidenceStore(),
      redactString: (value) => {
        if (value.startsWith("Workflow used")) throw new Error("audit transform failed");
        return value;
      },
      isEnabled: () => true,
    });
    port.runBegan?.("run-audit");
    const prepared = await port.getContextForRun({
      runId: "run-audit",
      taskIntent: "format the repository with Prettier",
      scopes: codingRuntimeProjectMemoryScopes("/repo"),
    });
    expect(() => prepared.admit?.().recordUse?.()).toThrow("audit transform failed");
    expect(port.sessionContinuity?.provenanceOf("run-audit").memories).toEqual([
      { memoryId: PROJECT_FACT_ID, bodySha256: sha256Hex(PROJECT_FACT_BODY) },
    ]);
  });
});

describe("CodingRunMemoryLedger knowsUse", () => {
  const scopes = codingRuntimeProjectMemoryScopes("/repo");

  it("knows a begun or settled run, not a never-seen or dropped one", () => {
    const ledger = new CodingRunMemoryLedger();
    ledger.begin("begun");
    ledger.begin("settled");
    ledger.settle("settled");
    ledger.record("dropped", scopes, new Map([["m-1" as MemoryId, "d".repeat(64)]]), "start");
    ledger.forget("dropped");
    expect(ledger.knowsUse("begun")).toBe(true);
    expect(ledger.knowsUse("settled")).toBe(true);
    expect(ledger.knowsUse("never-seen")).toBe(false);
    expect(ledger.knowsUse("dropped")).toBe(false);
  });

  it("knows no run that began before a dropped run's marker gave way", () => {
    const ledger = new CodingRunMemoryLedger();
    ledger.begin("begun");
    for (let run = 0; run <= 1024; run += 1) {
      ledger.record(
        `dropped-${String(run)}`,
        scopes,
        new Map([["m-1" as MemoryId, "d".repeat(64)]]),
        "start",
      );
      ledger.forget(`dropped-${String(run)}`);
    }
    expect(ledger.knowsUse("begun")).toBe(false);
  });

  it("forgets the oldest begun run beyond 4096", () => {
    const ledger = new CodingRunMemoryLedger();
    for (let run = 0; run <= 4096; run += 1) ledger.begin(`run-${String(run)}`);
    expect(ledger.knowsUse("run-0")).toBe(false);
    expect(ledger.knowsUse("run-1")).toBe(true);
    expect(ledger.knowsUse("run-4096")).toBe(true);
  });
});

// #4698 review: memory text is decided again at the send boundary (the deferred first prompt, the
// recall's final response), with the rule a continued session's text is checked with.
describe("admitting memory text at the send boundary", () => {
  const scopes = codingRuntimeProjectMemoryScopes("/repo");
  const NOW = 1_700_000_000_500;
  const SECOND_ID = "mem-coding-2" as MemoryId;
  const SECOND_BODY = "Prettier runs with a print width of 100 in this repository.";
  const request = { runId: "run-admit", taskIntent: "format with Prettier", scopes };

  function setup(enabled: () => boolean = () => true): {
    vault: ReturnType<typeof vaultWithProjectFact>;
    port: ReturnType<typeof createCodingRuntimeProjectMemoryPort>;
  } {
    const vault = vaultWithProjectFact("/repo");
    addProjectFact(vault, "/repo", SECOND_ID, SECOND_BODY);
    const port = createCodingRuntimeProjectMemoryPort({
      wordBackground: () => messageWordBackground(),
      vault,
      evidenceStore: createInMemoryEvidenceStore(),
      redactString: (value) => value,
      isEnabled: enabled,
      now: () => NOW,
    });
    return { vault, port };
  }

  it("admits the context unchanged while every memory still holds", async () => {
    const { port } = setup();
    const retrieved = await port.getContextForRun(request);
    expect([...retrieved.includedMemoryIds].sort()).toEqual([PROJECT_FACT_ID, SECOND_ID]);
    const admitted = retrieved.admit?.();
    expect(admitted?.text).toBe(retrieved.text);
    expect(admitted?.includedMemoryIds).toEqual(retrieved.includedMemoryIds);
  });

  it.each([
    ["forgotten", { status: "forgotten" }],
    ["edited", { body: "Use Biome, not Prettier." }],
    ["expired", { validity: { validFrom: 1_700_000_000_000, validUntil: NOW } }],
  ] as const)(
    "leaves out a memory %s since retrieval, from text and receipt",
    async (_case, patch) => {
      const { vault, port } = setup();
      const retrieved = await port.recallForRun?.({ ...request, runId: "run-recall" });
      if (retrieved === undefined) throw new Error("Expected a recall path.");
      vault.updateMemory(PROJECT_FACT_ID, patch, NOW);

      const admitted = admittedProjectMemoryContext(retrieved);
      expect(admitted.includedMemoryIds).toEqual([SECOND_ID]);
      expect((admitted.entries ?? []).map(({ memoryId }) => memoryId)).toEqual([SECOND_ID]);
      expect(admitted.text).toContain(SECOND_BODY);
      expect(admitted.text).not.toContain(PROJECT_FACT_BODY);
      expect(admitted.text.split("\n")[0]).toBe(retrieved.text.split("\n")[0]);
      // A receipt that names the left-out memory still credits only what was admitted.
      const recordUse = admitted.recordUse ?? ((): void => undefined);
      recordUse([PROJECT_FACT_ID, SECOND_ID]);
      expect(port.sessionContinuity?.provenanceOf("run-recall")).toEqual({
        memories: [{ memoryId: SECOND_ID, bodySha256: sha256Hex(SECOND_BODY) }],
        complete: true,
      });
    },
  );

  // An entry renders the values its memory replaced as history only for a question about what held
  // before. Admission checks exactly what was rendered (#4698 review): a rendered earlier value
  // forgotten or changed since leaves the whole entry out; a replaced value never rendered does not.
  function supersede(vault: ReturnType<typeof vaultWithProjectFact>, count: number): MemoryId[] {
    return Array.from({ length: count }, (_, index) => {
      const oldId = `mem-coding-old-${String(index)}` as MemoryId;
      addProjectFact(
        vault,
        "/repo",
        oldId,
        `This repository formatted with tool ${String(index)}.`,
      );
      vault.updateMemory(oldId, { status: "superseded" }, NOW - count + index);
      vault.insertEdge({
        id: `edge-coding-old-${String(index)}` as MemoryEdgeId,
        schemaVersion: "1",
        fromMemoryId: oldId,
        toMemoryId: PROJECT_FACT_ID,
        kind: "supersedes",
        createdAt: NOW,
      });
      return oldId;
    });
  }
  const askingBefore = { ...request, taskIntent: "which formatter did we use before Prettier" };

  it.each([
    ["forgotten", { status: "forgotten" }],
    ["edited", { body: "This repository formatted with something else." }],
    ["corrected", { staleReason: CORRECTED_MEMORY_REASON }],
  ] as const)(
    "leaves out a memory whose rendered earlier value was %s since retrieval",
    async (_case, patch) => {
      const { vault, port } = setup();
      const [oldId] = supersede(vault, 1);
      if (oldId === undefined) throw new Error("Expected a replaced value.");
      const retrieved = await port.getContextForRun(askingBefore);
      expect(retrieved.text).toContain("formatted with tool 0");
      expect(admittedProjectMemoryContext(retrieved).includedMemoryIds).toEqual(
        retrieved.includedMemoryIds,
      );
      vault.updateMemory(oldId, patch, NOW);
      const admitted = admittedProjectMemoryContext(retrieved);
      expect(admitted.includedMemoryIds).not.toContain(PROJECT_FACT_ID);
      expect(admitted.text).not.toContain("formatted with tool 0");
    },
  );

  // The receipt names every record the delivery rendered, the earlier values included, so a session
  // that holds a replaced value never continues once that value alone was forgotten (#4698 review).
  it("records the earlier values a delivery rendered and refuses continuation once one is gone", async () => {
    const { vault, port } = setup();
    const [oldId] = supersede(vault, 1);
    if (oldId === undefined) throw new Error("Expected a replaced value.");
    const retrieved = await port.getContextForRun({ ...askingBefore, runId: "run-earlier" });
    expect(retrieved.text).toContain("formatted with tool 0");
    admittedProjectMemoryContext(retrieved).recordUse?.();
    const provenance = port.sessionContinuity?.provenanceOf("run-earlier");
    expect(provenance?.complete).toBe(true);
    expect(provenance?.memories).toContainEqual({
      memoryId: oldId,
      bodySha256: sha256Hex("This repository formatted with tool 0."),
      role: "earlier",
    });
    const continuity = port.sessionContinuity;
    if (continuity === undefined || provenance === undefined)
      throw new Error("Expected continuity.");
    expect(continuity.holds(provenance.memories, scopes)).toBe(true);
    expect(continuity.heldByLiveRun([oldId])).toBe("certain");
    // The earlier value is history under the memory that replaced it, never a listed memory.
    expect(
      port.memoriesUsedInRun?.("run-earlier").memories.map(({ memoryId }) => memoryId),
    ).not.toContain(oldId);
    vault.updateMemory(oldId, { status: "forgotten" }, NOW);
    expect(vault.getMemory(PROJECT_FACT_ID)?.status).toBe("accepted");
    expect(continuity.holds(provenance.memories, scopes)).toBe(false);
  });

  // An uncertain delivery names the versions it carried as possibly held, never as unnamed text; a
  // later receipt of the same versions makes them certain (#4698 review).
  it("keeps an uncertain delivery's versions possible until an identical receipt arrives", async () => {
    const { port } = setup();
    const { sessionContinuity: continuity, memoriesUsedInRun: listOf, recallForRun } = port;
    if (continuity === undefined || listOf === undefined || recallForRun === undefined)
      throw new Error("Expected the full port.");
    const admitted = admittedProjectMemoryContext(
      await recallForRun({ ...request, runId: "run-possible" }),
    );
    admitted.recordPossibleUse?.();
    const possible = continuity.provenanceOf("run-possible");
    expect(possible.complete).toBe(true);
    expect(possible.memories.map(({ memoryId }) => memoryId).sort()).toEqual(
      [PROJECT_FACT_ID, SECOND_ID].sort(),
    );
    expect(possible.memories.every((use) => use.possible === true)).toBe(true);
    expect(listOf("run-possible")).toMatchObject({ memories: [], partial: true });
    expect(continuity.heldByLiveRun([SECOND_ID])).toBe("possible");
    admitted.recordUse?.();
    const certain = continuity.provenanceOf("run-possible");
    expect(certain.memories.some((use) => use.possible === true)).toBe(false);
    expect(listOf("run-possible").partial).toBe(false);
    expect(continuity.heldByLiveRun([SECOND_ID])).toBe("certain");
  });

  // The list reads only memories it can show: a version the run only possibly holds is never read,
  // so neither its cost nor an unreadable record reaches the list (#4698 review).
  it("reads only the memories the run's list can show", async () => {
    const { vault, port } = setup();
    const continuity = port.sessionContinuity;
    if (continuity === undefined) throw new Error("Expected continuity.");
    const retrieved = await port.recallForRun?.({ ...request, runId: "run-listed" });
    if (retrieved === undefined) throw new Error("Expected a recall path.");
    admittedProjectMemoryContext(retrieved).recordUse?.([PROJECT_FACT_ID]);
    continuity.inherit(
      "run-listed",
      scopes,
      { memories: [{ memoryId: SECOND_ID, bodySha256: sha256Hex(SECOND_BODY) }], complete: true },
      "possible",
    );
    const read = vi.spyOn(vault, "getAcceptedMemoriesByIds");
    const listed = port.memoriesUsedInRun?.("run-listed");
    expect(listed?.memories.map(({ memoryId }) => memoryId)).toEqual([PROJECT_FACT_ID]);
    expect(read.mock.calls.flatMap(([ids]) => ids)).toEqual([PROJECT_FACT_ID]);
  });

  // A delivery that carried no memory leaves nothing the run may hold (#4698 review).
  it("records nothing for an uncertain delivery that carried no memory", async () => {
    const { vault, port } = setup();
    port.runBegan?.("run-empty");
    const retrieved = await port.recallForRun?.({ ...request, runId: "run-empty" });
    if (retrieved === undefined) throw new Error("Expected a recall path.");
    vault.updateMemory(PROJECT_FACT_ID, { status: "forgotten" }, NOW);
    vault.updateMemory(SECOND_ID, { status: "forgotten" }, NOW);
    const admitted = admittedProjectMemoryContext(retrieved);
    expect(admitted.includedMemoryIds).toEqual([]);
    admitted.recordPossibleUse?.();
    retrieved.recordPossibleUse?.([]);
    expect(port.sessionContinuity?.provenanceOf("run-empty")).toEqual({
      memories: [],
      complete: true,
    });
    expect(port.memoriesUsedInRun?.("run-empty")).toMatchObject({ memories: [], partial: false });
  });

  it("admits a memory whose replaced value it never rendered, whatever became of that value", async () => {
    const { vault, port } = setup();
    const [oldId] = supersede(vault, 1);
    if (oldId === undefined) throw new Error("Expected a replaced value.");
    // Every earlier value is rendered since #4205 L5 unless the person corrected it, so the
    // correction is what keeps this one out of the entry.
    vault.updateMemory(oldId, { staleReason: CORRECTED_MEMORY_REASON }, NOW);
    const retrieved = await port.getContextForRun(request);
    expect(retrieved.text).not.toContain("formatted with tool 0");
    vault.updateMemory(oldId, { status: "forgotten" }, NOW);
    expect(admittedProjectMemoryContext(retrieved).includedMemoryIds).toEqual(
      retrieved.includedMemoryIds,
    );
  });

  // The check reads one record per rendered value, never the lineage: a memory with more replaced
  // values than an entry renders is decided on the ones it rendered.
  it("decides a long lineage only on the earlier values its entry rendered", async () => {
    const { vault, port } = setup();
    const oldIds = supersede(vault, 257);
    const retrieved = await port.getContextForRun(askingBefore);
    const rendered = oldIds.filter((oldId) =>
      retrieved.text.includes(`formatted with tool ${oldId.slice("mem-coding-old-".length)}.`),
    );
    expect(rendered.length).toBeGreaterThan(0);
    expect(rendered.length).toBeLessThan(oldIds.length);
    const getMemory = vi.spyOn(vault, "getMemory");
    expect(admittedProjectMemoryContext(retrieved).includedMemoryIds).toContain(PROJECT_FACT_ID);
    // One read for each included memory and each value its entry rendered, nothing more.
    expect(getMemory.mock.calls).toHaveLength(retrieved.includedMemoryIds.length + rendered.length);
    getMemory.mockRestore();
    const unrendered = oldIds.find((oldId) => !rendered.includes(oldId));
    if (unrendered === undefined) throw new Error("Expected an unrendered value.");
    vault.updateMemory(unrendered, { status: "forgotten" }, NOW);
    expect(admittedProjectMemoryContext(retrieved).includedMemoryIds).toContain(PROJECT_FACT_ID);
    const [renderedId] = rendered;
    if (renderedId === undefined) throw new Error("Expected a rendered value.");
    vault.updateMemory(renderedId, { status: "forgotten" }, NOW);
    expect(admittedProjectMemoryContext(retrieved).includedMemoryIds).not.toContain(
      PROJECT_FACT_ID,
    );
  });

  it("leaves out a pinned unconfirmed update once it is unpinned before the send (#4698)", async () => {
    const { vault, port } = setup();
    vault.updateMemory(
      PROJECT_FACT_ID,
      { pinned: true, staleReason: UNCONFIRMED_MEMORY_UPDATE_REASON },
      NOW,
    );
    const retrieved = await port.recallForRun?.({ ...request, runId: "run-unpin" });
    if (retrieved === undefined) throw new Error("Expected a recall path.");
    expect(admittedProjectMemoryContext(retrieved).text).toContain(PROJECT_FACT_BODY);
    vault.updateMemory(PROJECT_FACT_ID, { pinned: false }, NOW);
    const admitted = admittedProjectMemoryContext(retrieved);
    expect(admitted.includedMemoryIds).toEqual([SECOND_ID]);
    expect(admitted.text).not.toContain(PROJECT_FACT_BODY);
  });

  it("admits nothing once Memory is off or no memory holds", async () => {
    let enabled = true;
    const { vault, port } = setup(() => enabled);
    port.runBegan?.("run-admit");
    const retrieved = await port.getContextForRun(request);
    enabled = false;
    expect(retrieved.admit?.()).toMatchObject({ text: "", includedMemoryIds: [] });
    enabled = true;
    vault.updateMemory(PROJECT_FACT_ID, { status: "forgotten" }, NOW);
    vault.updateMemory(SECOND_ID, { status: "forgotten" }, NOW);
    const admitted = retrieved.admit?.();
    expect(admitted).toMatchObject({ text: "", includedMemoryIds: [] });
    admitted?.recordUse?.();
    expect(port.sessionContinuity?.provenanceOf("run-admit")).toEqual({
      memories: [],
      complete: true,
    });
  });
});

// #4698 review: OpenCode replays a retained session's earlier memory text, so a continuation asks
// whether every memory the session holds may still reach the model, and says when it may not.
describe("whether a retained session's memory text still holds", () => {
  const scopes = codingRuntimeProjectMemoryScopes("/repo");
  const NOW = 1_700_000_000_500;
  const held = [{ memoryId: PROJECT_FACT_ID as string, bodySha256: sha256Hex(PROJECT_FACT_BODY) }];

  function portFor(
    vault: ReturnType<typeof vaultWithProjectFact>,
    enabled: () => boolean = () => true,
  ): ReturnType<typeof createCodingRuntimeProjectMemoryPort> {
    return createCodingRuntimeProjectMemoryPort({
      wordBackground: () => messageWordBackground(),
      vault,
      evidenceStore: createInMemoryEvidenceStore(),
      redactString: (value) => value,
      isEnabled: enabled,
      now: () => NOW,
    });
  }

  it("holds an unchanged, accepted and valid memory within the run's scopes", () => {
    const continuity = portFor(vaultWithProjectFact("/repo")).sessionContinuity;
    expect(continuity?.holds(held, scopes)).toBe(true);
    expect(continuity?.holds([], scopes)).toBe(true);
  });

  it("no longer holds a forgotten memory", () => {
    const vault = vaultWithProjectFact("/repo");
    vault.updateMemory(PROJECT_FACT_ID, { status: "forgotten" }, NOW);
    expect(portFor(vault).sessionContinuity?.holds(held, scopes)).toBe(false);
  });

  it("no longer holds a memory edited since the session received it", () => {
    const vault = vaultWithProjectFact("/repo");
    vault.updateMemory(PROJECT_FACT_ID, { body: "Use Biome, not Prettier." }, NOW);
    expect(portFor(vault).sessionContinuity?.holds(held, scopes)).toBe(false);
  });

  it("no longer holds a memory whose validity ended", () => {
    const vault = vaultWithProjectFact("/repo");
    vault.updateMemory(
      PROJECT_FACT_ID,
      { validity: { validFrom: 1_700_000_000_000, validUntil: NOW + 1 } },
      NOW,
    );
    expect(portFor(vault).sessionContinuity?.holds(held, scopes)).toBe(true);
    vault.updateMemory(
      PROJECT_FACT_ID,
      { validity: { validFrom: 1_700_000_000_000, validUntil: NOW } },
      NOW,
    );
    expect(portFor(vault).sessionContinuity?.holds(held, scopes)).toBe(false);
  });

  it("no longer holds an unconfirmed update once it is unpinned (#4698)", () => {
    const vault = vaultWithProjectFact("/repo");
    vault.updateMemory(
      PROJECT_FACT_ID,
      { pinned: true, staleReason: UNCONFIRMED_MEMORY_UPDATE_REASON },
      NOW,
    );
    expect(portFor(vault).sessionContinuity?.holds(held, scopes)).toBe(true);
    vault.updateMemory(PROJECT_FACT_ID, { pinned: false }, NOW);
    expect(portFor(vault).sessionContinuity?.holds(held, scopes)).toBe(false);
  });

  it("no longer holds outside the run's scopes or while Memory is switched off", () => {
    const vault = vaultWithProjectFact("/repo");
    const continuity = portFor(vault).sessionContinuity;
    expect(continuity?.holds(held, codingRuntimeProjectMemoryScopes("/elsewhere"))).toBe(false);
    expect(portFor(vault, () => false).sessionContinuity?.holds(held, scopes)).toBe(false);
  });

  it("names what a run received, by id and digest, and nothing for a run without memory", async () => {
    const port = portFor(vaultWithProjectFact("/repo"));
    port.runBegan?.("run-none");
    expect(port.sessionContinuity?.provenanceOf("run-none")).toEqual({
      memories: [],
      complete: true,
    });
    const prepared = await port.getContextForRun({
      runId: "run-used",
      taskIntent: "format the repository with Prettier",
      scopes,
    });
    prepared.recordUse?.();
    expect(port.sessionContinuity?.provenanceOf("run-used")).toEqual({
      memories: held,
      complete: true,
    });
  });

  it("names the version the retrieval read, even when the memory is edited right after", async () => {
    const vault = vaultWithProjectFact("/repo");
    const port = portFor(vault);
    const pending = port.getContextForRun({
      runId: "run-raced",
      taskIntent: "format the repository with Prettier",
      scopes,
    });
    const edited = Promise.resolve().then(() => {
      vault.updateMemory(PROJECT_FACT_ID, { body: "Use Biome, not Prettier." }, NOW);
    });
    const prepared = await pending;
    await edited;
    expect(prepared.text).toContain(PROJECT_FACT_BODY);
    prepared.recordUse?.();
    expect(port.sessionContinuity?.provenanceOf("run-raced")).toEqual({
      memories: held,
      complete: true,
    });
    expect(port.sessionContinuity?.holds(held, scopes)).toBe(false);
  });

  // Architecture audit: a memory received again after an edit leaves both texts in the session.
  it("names every version a run received, so an edit between two recalls never continues", async () => {
    const vault = vaultWithProjectFact("/repo");
    const port = portFor(vault);
    const request = {
      runId: "run-twice",
      taskIntent: "Which formatter does this repository use? Prettier?",
      scopes,
    };
    const recallAndUse = async (): Promise<void> => {
      const recalled = await port.recallForRun?.(request);
      recalled?.recordUse?.();
    };
    await recallAndUse();
    const edited = "This repository formats with Prettier and a 100 column width.";
    vault.updateMemory(PROJECT_FACT_ID, { body: edited }, NOW);
    await recallAndUse();

    const versions = [...held, { memoryId: PROJECT_FACT_ID, bodySha256: sha256Hex(edited) }];
    expect(port.sessionContinuity?.provenanceOf("run-twice")).toEqual({
      memories: versions,
      complete: true,
    });
    // The old text is still in the session: it does not hold, so a follow-up starts fresh.
    expect(port.sessionContinuity?.holds(versions, scopes)).toBe(false);
    // The person's list shows the version the run holds now.
    expect(port.memoriesUsedInRun?.("run-twice").memories).toMatchObject([
      { memoryId: PROJECT_FACT_ID, bodyExcerpt: edited },
    ]);
  });

  // A receipt credits only memories the retrieval rendered with a version: text it names beyond
  // those reached the run unnamed, so the run's provenance is incomplete (#4698 review).
  it("cannot name a run's memory text when a receipt names a memory it did not render", async () => {
    const port = portFor(vaultWithProjectFact("/repo"));
    const prepared = await port.getContextForRun({
      runId: "run-unnamed",
      taskIntent: "format the repository with Prettier",
      scopes,
    });
    expect(prepared.includedMemoryIds).toEqual([PROJECT_FACT_ID]);
    prepared.recordUse?.([PROJECT_FACT_ID, "mem-never-rendered" as MemoryId]);
    expect(port.sessionContinuity?.provenanceOf("run-unnamed")).toEqual({
      memories: [{ memoryId: PROJECT_FACT_ID, bodySha256: sha256Hex(PROJECT_FACT_BODY) }],
      complete: false,
    });
  });

  it("cannot name a run's memory text when an admitted receipt names a memory it did not render", async () => {
    const port = portFor(vaultWithProjectFact("/repo"));
    const prepared = await port.getContextForRun({
      runId: "run-unnamed-admitted",
      taskIntent: "format the repository with Prettier",
      scopes,
    });
    const admitted = admittedProjectMemoryContext(prepared);
    expect(admitted.includedMemoryIds).toEqual([PROJECT_FACT_ID]);
    admitted.recordUse?.([PROJECT_FACT_ID, "mem-never-rendered" as MemoryId]);
    expect(port.sessionContinuity?.provenanceOf("run-unnamed-admitted")).toEqual({
      memories: [{ memoryId: PROJECT_FACT_ID, bodySha256: sha256Hex(PROJECT_FACT_BODY) }],
      complete: false,
    });
  });

  // The receipt's version is the one rendered, not a second read: a memory edited between the
  // retrieval and the receipt is credited with the body the run received.
  it("credits the rendered version even when the memory changed before the receipt", async () => {
    const vault = vaultWithProjectFact("/repo");
    const port = portFor(vault);
    const prepared = await port.getContextForRun({
      runId: "run-rendered",
      taskIntent: "format the repository with Prettier",
      scopes,
    });
    vault.updateMemory(PROJECT_FACT_ID, { body: "Use Biome, not Prettier." }, Date.now());
    prepared.recordUse?.();
    expect(port.sessionContinuity?.provenanceOf("run-rendered")).toEqual({
      memories: [{ memoryId: PROJECT_FACT_ID, bodySha256: sha256Hex(PROJECT_FACT_BODY) }],
      complete: true,
    });
  });
});

describe("CodingRunMemoryLedger", () => {
  const scopes = codingRuntimeProjectMemoryScopes("/repo");
  // Each memory with the digest of the body the run received.
  const ids = (count: number, prefix = "m"): ReadonlyMap<MemoryId, string> =>
    new Map(
      Array.from({ length: count }, (_, index) => [
        `${prefix}-${String(index)}` as MemoryId,
        "d".repeat(64),
      ]),
    );

  it("keeps the first way a memory came and at most 200 memories per run, saying when it cut", () => {
    const ledger = new CodingRunMemoryLedger();
    ledger.record("run-1", scopes, ids(2), "start");
    ledger.record("run-1", scopes, ids(200), "recall");
    expect(ledger.run("run-1")?.partial).toBe(false);
    ledger.record("run-1", scopes, ids(250), "recall");
    const run = ledger.run("run-1");
    expect(run?.used.size).toBe(200);
    expect(run?.partial).toBe(true);
    expect(run?.used.get("m-0" as MemoryId)?.via).toBe("start");
    expect(run?.used.get("m-2" as MemoryId)?.via).toBe("recall");
    expect(run?.used.has("m-200" as MemoryId)).toBe(false);
  });

  it("still updates a held memory's digest after a full list refused a new one", () => {
    const ledger = new CodingRunMemoryLedger();
    ledger.record("run-1", scopes, ids(200), "start");
    const edited = "e".repeat(64);
    ledger.record(
      "run-1",
      scopes,
      new Map([
        ["new-1" as MemoryId, "d".repeat(64)],
        ["m-5" as MemoryId, edited],
      ]),
      "recall",
    );
    const run = ledger.run("run-1");
    expect(run?.partial).toBe(true);
    expect(run?.used.has("new-1" as MemoryId)).toBe(false);
    // The shown version is the edited one Recall delivered, so its label says Recall (#4698 review).
    expect(run?.used.get("m-5" as MemoryId)).toEqual({ via: "recall", bodySha256: edited });
  });

  it("labels a memory by the path that delivered the version shown", () => {
    const ledger = new CodingRunMemoryLedger();
    const id = "m-1" as MemoryId;
    ledger.record("run-1", scopes, new Map([[id, "a".repeat(64)]]), "start");
    ledger.record("run-1", scopes, new Map([[id, "a".repeat(64)]]), "recall");
    expect(ledger.run("run-1")?.used.get(id)?.via).toBe("start");
    ledger.record("run-1", scopes, new Map([[id, "b".repeat(64)]]), "recall");
    expect(ledger.run("run-1")?.used.get(id)).toEqual({
      via: "recall",
      bodySha256: "b".repeat(64),
    });
  });

  it("keeps a run settled that ended before its first use was recorded", () => {
    const ledger = new CodingRunMemoryLedger();
    ledger.settle("early");
    expect(ledger.run("early")).toBeUndefined();
    ledger.record("early", scopes, ids(1), "start");
    for (let run = 1; run <= 64; run += 1) {
      ledger.record(`run-${String(run)}`, scopes, ids(1), "start");
      ledger.settle(`run-${String(run)}`);
    }
    // 65 runs, all settled: the one settled first gives way, as any settled run would.
    expect(ledger.run("early")).toBeUndefined();
    expect(ledger.run("run-1")).toBeDefined();
  });

  it("pins the bound of 256 settled ids, and never evicts a live run for them", () => {
    const ledger = new CodingRunMemoryLedger();
    ledger.record("live", scopes, ids(1), "start");
    ledger.settle("first");
    for (let run = 1; run <= 256; run += 1) ledger.settle(`run-${String(run)}`);
    // The oldest settled id gave way, so a late use of it counts as a live run again.
    ledger.record("first", scopes, ids(1), "start");
    for (let run = 1; run <= 64; run += 1) {
      ledger.record(`late-${String(run)}`, scopes, ids(1), "start");
      ledger.settle(`late-${String(run)}`);
    }
    expect(ledger.run("first")).toBeDefined();
    expect(ledger.run("live")).toBeDefined();
  });

  it("never drops a live run for newer ones and ignores an empty use", () => {
    const ledger = new CodingRunMemoryLedger();
    ledger.record("run-0", scopes, new Map(), "start");
    expect(ledger.run("run-0")).toBeUndefined();
    for (let run = 1; run <= 100; run += 1)
      ledger.record(`run-${String(run)}`, scopes, ids(1), "start");
    expect(ledger.run("run-1")).toBeDefined();
    expect(ledger.run("run-100")).toBeDefined();
  });

  it("lets the oldest settled runs give way beyond 64, live runs stay", () => {
    const ledger = new CodingRunMemoryLedger();
    ledger.record("live", scopes, ids(1), "start");
    for (let run = 1; run <= 64; run += 1) {
      ledger.record(`run-${String(run)}`, scopes, ids(1), "start");
      ledger.settle(`run-${String(run)}`);
    }
    // 65 runs, one live: the run settled first gives way, the live one stays.
    expect(ledger.run("run-1")).toBeUndefined();
    expect(ledger.run("live")).toBeDefined();
    ledger.settle("run-2");
    ledger.record("run-65", scopes, ids(1), "start");
    // run-2 settled again last, so run-3 is now the oldest settled.
    expect(ledger.run("run-2")).toBeDefined();
    expect(ledger.run("run-3")).toBeUndefined();
    ledger.settle("unknown");
    expect(ledger.run("unknown")).toBeUndefined();
  });

  it("forgets a run that left the run ledger, live or settled, and nothing else", () => {
    const ledger = new CodingRunMemoryLedger();
    ledger.record("live", scopes, ids(1), "start");
    ledger.record("settled", scopes, ids(1), "recall");
    ledger.settle("settled");
    ledger.record("kept", scopes, ids(1), "start");

    ledger.forget("live");
    ledger.forget("settled");
    ledger.forget("unknown");

    expect(ledger.run("live")).toBeUndefined();
    expect(ledger.run("settled")).toBeUndefined();
    expect(ledger.run("kept")).toBeDefined();
  });

  it("cannot name what a cut list or a dropped run received", () => {
    const ledger = new CodingRunMemoryLedger();
    ledger.record("cut", scopes, ids(250), "recall");
    expect(ledger.provenance("cut")).toMatchObject({ complete: false });
    expect(ledger.provenance("cut").memories).toHaveLength(128);

    ledger.record("dropped", scopes, ids(1), "start");
    ledger.forget("dropped");
    expect(ledger.provenance("dropped")).toEqual({ memories: [], complete: false });

    ledger.begin("empty");
    ledger.record("empty", scopes, new Map(), "start");
    ledger.forget("empty");
    expect(ledger.provenance("empty")).toEqual({ memories: [], complete: true });
  });

  // #4698 review: a marker giving way makes only the runs that began up to it unknown; a run that
  // began later, memory-free, keeps its complete (empty) provenance.
  it("reads a run as unknown only when it began before a dropped run's marker gave way", () => {
    const ledger = new CodingRunMemoryLedger();
    ledger.begin("early-plain");
    for (let run = 0; run < 1024; run += 1) {
      ledger.begin(`dropped-${String(run)}`);
      ledger.record(`dropped-${String(run)}`, scopes, ids(1), "start");
      ledger.forget(`dropped-${String(run)}`);
    }
    expect(ledger.provenance("early-plain")).toEqual({ memories: [], complete: true });
    expect(ledger.provenance("never-seen")).toEqual({ memories: [], complete: false });
    ledger.begin("dropped-1024");
    ledger.record("dropped-1024", scopes, ids(1), "start");
    ledger.forget("dropped-1024");
    ledger.begin("late-plain");
    expect(ledger.provenance("dropped-0")).toEqual({ memories: [], complete: false });
    expect(ledger.provenance("early-plain")).toEqual({ memories: [], complete: false });
    expect(ledger.provenance("late-plain")).toEqual({ memories: [], complete: true });
    ledger.settle("late-plain");
    expect(ledger.provenance("late-plain")).toEqual({ memories: [], complete: true });
  });

  // #4698 review: runs that settle without a receipt never push a real receipt out.
  it("keeps a settled run's receipt while 256 later runs settle without one", () => {
    const ledger = new CodingRunMemoryLedger();
    ledger.begin("with-receipt");
    ledger.record("with-receipt", scopes, ids(1), "start");
    ledger.settle("with-receipt");
    for (let run = 0; run < 300; run += 1) {
      ledger.begin(`plain-${String(run)}`);
      ledger.settle(`plain-${String(run)}`);
    }
    expect(ledger.run("with-receipt")).toBeDefined();
    expect(ledger.provenance("with-receipt").memories).toHaveLength(1);
  });

  it("says whether a run that has not ended received a memory, never a settled one", () => {
    const ledger = new CodingRunMemoryLedger();
    ledger.record("live", scopes, ids(1, "live"), "recall");
    ledger.record("settled", scopes, ids(1, "settled"), "start");
    ledger.settle("settled");

    expect(ledger.liveRunHolds(["live-0"])).toBe("certain");
    expect(ledger.liveRunHolds(["other", "live-0"])).toBe("certain");
    expect(ledger.liveRunHolds(["settled-0"])).toBeUndefined();
    expect(ledger.liveRunHolds(["unknown"])).toBeUndefined();
    expect(ledger.liveRunHolds([])).toBeUndefined();
  });

  it("a live run that continued a retained session holds what that session held", () => {
    const ledger = new CodingRunMemoryLedger();
    const inherited = { memoryId: "m-old", bodySha256: "f".repeat(64) };
    // Run 2 continues run 1's retained session and has not received the memory again itself.
    ledger.inherit("run-2", scopes, { memories: [inherited], complete: true });

    expect(ledger.liveRunHolds(["m-old"])).toBe("certain");
    expect(ledger.provenance("run-2")).toEqual({ memories: [inherited], complete: true });
    ledger.settle("run-2");
    expect(ledger.liveRunHolds(["m-old"])).toBeUndefined();
  });

  // #4698 review: a fork copies its source's whole provenance before the runtime chooses the
  // boundary, so a live warning says the fork may keep a memory, not that it keeps it.
  it("says a fork only possibly holds what it copied, until it receives that text itself", () => {
    const ledger = new CodingRunMemoryLedger();
    ledger.begin("fork");
    const copied = { memoryId: "m-0", bodySha256: "d".repeat(64) };
    ledger.inherit("fork", scopes, { memories: [copied], complete: true }, "possible");
    expect(ledger.provenance("fork")).toEqual({
      memories: [{ ...copied, possible: true }],
      complete: true,
    });
    expect(ledger.liveRunHolds(["m-0"])).toBe("possible");
    ledger.record("fork", scopes, ids(1), "recall");
    expect(ledger.liveRunHolds(["m-0"])).toBe("certain");
    expect(ledger.provenance("fork")).toEqual({ memories: [copied], complete: true });
  });

  // #4698 review: what a fork only possibly held stays possible in a session resumed from it.
  it("keeps a forked session's possible memory possible when that session is resumed", () => {
    const ledger = new CodingRunMemoryLedger();
    ledger.begin("fork");
    const copied = { memoryId: "m-0", bodySha256: "d".repeat(64) };
    ledger.inherit("fork", scopes, { memories: [copied], complete: true }, "possible");
    ledger.settle("fork");
    ledger.begin("resume");
    ledger.inherit("resume", scopes, ledger.provenance("fork"));
    expect(ledger.liveRunHolds(["m-0"])).toBe("possible");
    expect(ledger.provenance("resume")).toEqual({
      memories: [{ ...copied, possible: true }],
      complete: true,
    });
  });

  it("keeps a resumed session's memory certain", () => {
    const ledger = new CodingRunMemoryLedger();
    const inherited = { memoryId: "m-old", bodySha256: "f".repeat(64) };
    ledger.inherit("resume", scopes, { memories: [inherited], complete: true });
    ledger.inherit("resume", scopes, { memories: [inherited], complete: true }, "possible");
    expect(ledger.liveRunHolds(["m-old"])).toBe("certain");
  });

  // #4698 review: memory text that may have reached a run without a confirmed delivery leaves its
  // provenance incomplete and credits nothing.
  it("records a possible delivery as incomplete provenance, with no use", () => {
    const ledger = new CodingRunMemoryLedger();
    ledger.begin("maybe");
    ledger.recordPossible("maybe", scopes);
    expect(ledger.provenance("maybe")).toEqual({ memories: [], complete: false });
    expect(ledger.run("maybe")?.used.size).toBe(0);
  });

  it("names inherited and received text together as the run's provenance", () => {
    const ledger = new CodingRunMemoryLedger();
    const inherited = { memoryId: "m-old", bodySha256: "f".repeat(64) };
    ledger.inherit("run-2", scopes, { memories: [inherited], complete: true });
    ledger.record("run-2", scopes, ids(1), "recall");

    expect(ledger.provenance("run-2")).toEqual({
      memories: [inherited, { memoryId: "m-0", bodySha256: "d".repeat(64) }],
      complete: true,
    });
    // Inherited text is not one of the run's own uses; the port lists it as start context.
    expect([...(ledger.run("run-2")?.used.keys() ?? [])]).toEqual(["m-0"]);
  });

  it("an incomplete inherited provenance makes the run's own incomplete", () => {
    const ledger = new CodingRunMemoryLedger();
    ledger.inherit("run-2", scopes, { memories: [], complete: false });
    expect(ledger.provenance("run-2")).toEqual({ memories: [], complete: false });
    ledger.inherit("run-3", scopes, { memories: [], complete: true });
    expect(ledger.run("run-3")).toBeUndefined();
  });

  it("an inherited provenance past the bound is cut, so the run cannot name all of it", () => {
    const ledger = new CodingRunMemoryLedger();
    const memories = [...ids(129).entries()].map(([memoryId, bodySha256]) => ({
      memoryId,
      bodySha256,
    }));
    ledger.inherit("run-2", scopes, { memories, complete: true });
    expect(ledger.provenance("run-2")).toMatchObject({ complete: false });
  });

  it("says a live run may hold a memory when its provenance cannot name all its text", () => {
    const ledger = new CodingRunMemoryLedger();
    ledger.record("live", scopes, new Map(), "recall", true);

    expect(ledger.liveRunHolds(["m-unnamed"])).toBe("possible");
    ledger.record("named", scopes, new Map([["m-unnamed" as MemoryId, "a".repeat(64)]]), "start");
    expect(ledger.liveRunHolds(["m-unnamed"])).toBe("certain");
    ledger.settle("live");
    ledger.settle("named");
    expect(ledger.liveRunHolds(["m-unnamed"])).toBeUndefined();
  });

  it("says a live run may hold a memory once more versions reached it than it can name", () => {
    const ledger = new CodingRunMemoryLedger();
    ledger.record("cut", scopes, ids(128), "recall");
    expect(ledger.liveRunHolds(["elsewhere"])).toBeUndefined();
    ledger.record("cut", scopes, new Map([["m-0" as MemoryId, "e".repeat(64)]]), "recall");
    expect(ledger.liveRunHolds(["elsewhere"])).toBe("possible");
  });

  it("says a live run may hold a memory when it gave way before it settled", () => {
    const ledger = new CodingRunMemoryLedger();
    ledger.record("crashed", scopes, ids(1, "crashed"), "start");
    for (let run = 0; run < 256; run += 1) {
      ledger.record(`live-${String(run)}`, scopes, ids(1, `live-${String(run)}`), "start");
    }
    expect(ledger.run("crashed")).toBeUndefined();

    expect(ledger.liveRunHolds(["crashed-0"])).toBe("possible");
    ledger.settle("crashed");
    for (let run = 0; run < 256; run += 1) ledger.settle(`live-${String(run)}`);
    expect(ledger.liveRunHolds(["crashed-0"])).toBeUndefined();
  });

  it("cannot name a run's memory text once more versions reached it than provenance keeps", () => {
    const ledger = new CodingRunMemoryLedger();
    ledger.record("versions", scopes, ids(128), "recall");
    expect(ledger.provenance("versions")).toMatchObject({ complete: true });
    ledger.record("versions", scopes, new Map([["m-0" as MemoryId, "e".repeat(64)]]), "recall");
    expect(ledger.provenance("versions")).toMatchObject({ complete: false });
    expect(ledger.provenance("versions").memories).toHaveLength(128);
  });

  it("drops the least recently used run only past the hard ceiling of 256", () => {
    const ledger = new CodingRunMemoryLedger();
    for (let run = 1; run <= 257; run += 1)
      ledger.record(`run-${String(run)}`, scopes, ids(1), "start");
    expect(ledger.run("run-1")).toBeUndefined();
    expect(ledger.run("run-2")).toBeDefined();
  });
});

// When a candidate has no semantic score, how the person writes decides which shared words
// are evidence; with too little history a shared word alone recalls nothing.
describe("Coding recall over the person's message background", () => {
  const scopes = codingRuntimeProjectMemoryScopes("/repo");
  function recallWith(
    background: () => MemoryWordBackground,
  ): ReturnType<typeof createCodingRuntimeProjectMemoryPort> {
    return createCodingRuntimeProjectMemoryPort({
      wordBackground: background,
      vault: vaultWithProjectFact("/repo"),
      evidenceStore: createInMemoryEvidenceStore(),
      redactString: (value) => value,
      isEnabled: () => true,
    });
  }

  it("recalls a project fact on its words once the history is large enough", async () => {
    const recalled = await recallWith(() => messageWordBackground()).recallForRun?.({
      runId: "run-background-read",
      taskIntent: "Check the Prettier formatter.",
      scopes,
    });
    expect(recalled?.includedMemoryIds).toEqual([PROJECT_FACT_ID]);
  });

  it("discards a semantic match if the person replaces the fact during scoring", async () => {
    const vault = vaultWithProjectFact("/repo");
    const port = createCodingRuntimeProjectMemoryPort({
      wordBackground: emptyWordBackground,
      vault,
      evidenceStore: createInMemoryEvidenceStore(),
      redactString: (value) => value,
      recallScores: async () => {
        const original = vault.getMemory(PROJECT_FACT_ID);
        if (original === undefined) throw new Error("Missing fact");
        await Promise.resolve();
        vault.updateMemory(PROJECT_FACT_ID, { body: "A different decision." }, original.updatedAt);
        return {
          semanticById: new Map([[PROJECT_FACT_ID, 0.9]]),
          semanticMinScore: 0.4,
          scoredVersions: new Map([[PROJECT_FACT_ID, original.updatedAt]]),
        };
      },
    });
    const answer = await port.recallForRun?.({
      runId: "run-edited",
      taskIntent: "Which formatter?",
      scopes,
    });
    expect(answer?.includedMemoryIds).toEqual([]);
  });

  it("uses the calibrated score even for a cold recall, and never embeds the start context", async () => {
    const recallScores = vi.fn(() =>
      Promise.resolve({
        semanticById: new Map([[PROJECT_FACT_ID, 0.4]]),
        semanticMinScore: 0.4,
      }),
    );
    const port = createCodingRuntimeProjectMemoryPort({
      wordBackground: emptyWordBackground,
      vault: vaultWithProjectFact("/repo"),
      evidenceStore: createInMemoryEvidenceStore(),
      redactString: (value) => value,
      recallScores,
    });
    const request = { runId: "run-scored", taskIntent: "Which formatter?", scopes };
    await port.getContextForRun(request);
    expect(recallScores).not.toHaveBeenCalled();
    const answer = await port.recallForRun?.(request);
    expect(recallScores).toHaveBeenCalledExactlyOnceWith(request);
    expect(answer?.scoredCount).toBe(1);
    expect(answer?.includedMemoryIds).toEqual([PROJECT_FACT_ID]);
  });

  it("recalls nothing on shared words alone before the history is large enough (cold start)", async () => {
    const recalled = await recallWith(emptyWordBackground).recallForRun?.({
      runId: "run-background-cold",
      taskIntent: "Check the Prettier formatter.",
      scopes,
    });
    expect(recalled?.includedMemoryIds).toEqual([]);
  });

  it("reads no background for the start context or while Memory is off", async () => {
    let reads = 0;
    let enabled = true;
    const port = createCodingRuntimeProjectMemoryPort({
      wordBackground: () => {
        reads += 1;
        return messageWordBackground();
      },
      vault: vaultWithProjectFact("/repo"),
      evidenceStore: createInMemoryEvidenceStore(),
      redactString: (value) => value,
      isEnabled: () => enabled,
    });
    await port.getContextForRun({
      runId: "run-background-start",
      taskIntent: "Check the Prettier formatter.",
      scopes,
    });
    enabled = false;
    await port.recallForRun?.({
      runId: "run-background-off",
      taskIntent: "Check the Prettier formatter.",
      scopes,
    });
    expect(reads).toBe(0);
  });

  it("recalls nothing on words and reports why when the counts cannot be read", async () => {
    const reported: string[] = [];
    const port = createCodingRuntimeProjectMemoryPort({
      wordBackground: () => {
        throw new Error("no such table: chat_history_words");
      },
      reportWordBackgroundFailure: (_error, runId) => {
        reported.push(runId);
      },
      vault: vaultWithProjectFact("/repo"),
      evidenceStore: createInMemoryEvidenceStore(),
      redactString: (value) => value,
      isEnabled: () => true,
    });
    const recalled = await port.recallForRun?.({
      runId: "run-background-unreadable",
      taskIntent: "Check the Prettier formatter.",
      scopes,
    });
    expect(recalled?.includedMemoryIds).toEqual([]);
    expect(recalled?.wordEvidence).toBe("unavailable");
    expect(reported).toEqual(["run-background-unreadable"]);
  });

  it("reads the background afresh for every recall", async () => {
    let reads = 0;
    const port = recallWith(() => {
      reads += 1;
      return reads === 1 ? emptyWordBackground() : messageWordBackground();
    });
    const ask = (runId: string): ReturnType<NonNullable<typeof port.recallForRun>> | undefined =>
      port.recallForRun?.({ runId, taskIntent: "Check the Prettier formatter.", scopes });
    expect((await ask("run-background-first"))?.includedMemoryIds).toEqual([]);
    expect((await ask("run-background-second"))?.includedMemoryIds).toEqual([PROJECT_FACT_ID]);
    expect(reads).toBe(2);
  });
});
