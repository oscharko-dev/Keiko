// Drives one scenario through one isolated instance for one arm (#4207). The three arms share every
// step a person would take and differ only in what the product is allowed to know: `off` never
// enables memory (the floor), `product` learns from the turns (the measurement), `oracle` receives
// the truth facts as a curated store and only answers (the ceiling of retrieval and answering).
import { randomUUID } from "node:crypto";
import { mapSequential } from "./corpus/sequence.mjs";
import { awaitLearning, captureTotal, listMemories, readCaptures } from "./instance.mjs";
import { isAnchorScenario, retainBodiesFor } from "./isolation.mjs";
import { traceRecall } from "./recall-trace.mjs";
import { matchesTermGroups, scoreProbe, scoreStore } from "./score.mjs";
import { countBy, seedLoss } from "./seed-plan.mjs";

export const ARMS = Object.freeze(["off", "product", "oracle"]);
// The explicit path recognizes "Merke dir <fact>"; a colon after "dir" is not an intent today.
const SEED_PREFIX = "Merke dir ";

function expectOk(result, what) {
  if (result.status < 200 || result.status >= 300)
    throw new Error(
      `${what} failed with HTTP ${String(result.status)}: ${JSON.stringify(result.json)}`,
    );
  return result.json;
}

async function ensureProject(instance) {
  const result = await instance.request("POST", "/api/projects", {
    path: instance.project,
    name: "memory-lab",
  });
  if (result.status !== 409) expectOk(result, "project registration");
}

async function createChat(instance, title) {
  const json = expectOk(
    await instance.request("POST", "/api/chats", {
      projectPath: instance.project,
      title,
      selectedModel: instance.answerModelId,
    }),
    "chat creation",
  );
  return json.chat.id;
}

function memoryBody(context, enabled) {
  if (!enabled) return {};
  return {
    memory: {
      enabled: true,
      budgetTokens: context.budgetTokens,
      mode: context.memoryMode,
      context: {},
    },
  };
}

async function sendTurn(instance, chatId, content, context, enabled) {
  const startedAt = Date.now();
  const json = expectOk(
    await instance.request(
      "POST",
      "/api/desktop/chat",
      {
        chatId,
        projectPath: instance.project,
        content,
        modelId: instance.answerModelId,
        clientTurnId: randomUUID(),
        expectedSkillSelectionRevision: null,
        ...memoryBody(context, enabled),
      },
      { timeoutMs: context.turnTimeoutMs },
    ),
    "chat turn",
  );
  const answer = json.messages?.findLast((message) => message.role === "assistant")?.content ?? "";
  return {
    answer,
    actions: json.memory?.actions ?? [],
    ...suppliedMemory(json.memory?.context),
    elapsedMs: Date.now() - startedAt,
  };
}

// Everything that reached the model: the standing profile (#4228), supplied with every answer, and
// the memories retrieved for this question. `retrieved` alone is what the answer marks.
function suppliedMemory(context) {
  const retrieved = context?.memories ?? [];
  const profile = profileEntries(context?.profile);
  return { supplied: [...profile, ...retrieved], retrieved, profileCount: profile.length };
}

// A profile fact in the shape of a retrieved memory, so every check that reads what reached the
// model reads it too. A subject without a standing profile supplies none.
function profileEntries(profile) {
  const entries = Array.isArray(profile?.entries) ? profile.entries : [];
  return entries.map((entry) => ({
    memoryId: entry.memoryId,
    bodyExcerpt: entry.text ?? "",
    via: "profile",
  }));
}

// Current subjects can forget directly in Chat. Older subjects request confirmation explicitly.
async function confirmForgets(instance, actions, context) {
  const confirmed = [];
  let unresolved = 0;
  for (const action of actions) {
    if (
      action?.kind !== "forget" ||
      action.forgotten === true ||
      action.requiresConfirmation !== true
    )
      continue;
    const id = action.memoryId;
    if (typeof id !== "string" || id.length === 0) {
      unresolved += 1;
      continue;
    }
    if (!context.confirmForget) continue;
    const result = await instance.request("POST", `/api/memory/${encodeURIComponent(id)}/forget`, {
      acknowledged: true,
    });
    confirmed.push({ id, status: result.status });
  }
  return { confirmed, unresolved };
}

async function verifyStoredBefore(instance, terms, index, arm) {
  if (arm !== "product" || terms === undefined) return;
  const records = await listMemories(instance);
  if (
    !records.some((record) => record.status === "accepted" && matchesTermGroups(record.body, terms))
  ) {
    throw new Error(`required memory missing before turn ${String(index + 1)}`);
  }
}

async function runTurns(scenario, instance, context) {
  const chatId = await createChat(instance, `lab ${scenario.id}`);
  const rows = [];
  for (const [index, turn] of scenario.turns.entries()) {
    await verifyStoredBefore(instance, turn.requireStoredBefore, index, context.arm);
    const enabled = context.arm === "product" && turn.memory !== false;
    if (enabled && context.fixture !== undefined)
      context.fixture.queueLearner(
        context.learnerItems === undefined ? (turn.learner ?? []) : context.learnerItems(turn),
      );
    const before = await captureTotal(instance);
    const sent = await sendTurn(instance, chatId, turn.user, context, enabled);
    const settled = enabled
      ? await awaitLearning(instance, context.learning)
      : { captures: before };
    const forgets = await confirmForgets(instance, sent.actions, context);
    rows.push({
      index,
      memory: enabled,
      elapsedMs: sent.elapsedMs,
      actions: sent.actions.map((action) => action?.kind ?? "unknown"),
      forgets,
      captures: settled.captures - before,
      suppliedCount: sent.supplied.length,
      learnerUnused: context.fixture === undefined ? 0 : context.fixture.pendingLearner(),
    });
    context.fixture?.clearLearner();
  }
  return rows;
}

function sameBody(memory, fact) {
  return (memory?.body ?? "").trim() === fact.seed.trim();
}

// The memory a single-memory route returned; a response without one is a broken contract.
function memoryOf(json, what) {
  if (json?.memory === undefined || json.memory === null)
    throw new Error(`${what} returned no memory`);
  return json.memory;
}

// The memories a capture response says it stored, by the id the route returns for each. The route
// persists every candidate and puts the stored memory's id where the proposal's id was; a rejected
// or unrelated outcome carries none. The newest-first listing is never searched for the seed: it
// cannot say which of its rows this seeding produced.
function storedCandidates(captured) {
  const outcomes = Array.isArray(captured.outcomes) ? captured.outcomes : [];
  return outcomes
    .filter(
      (outcome) =>
        outcome?.kind === "candidate" && typeof outcome.proposal?.proposalId === "string",
    )
    .map((outcome) => ({ id: outcome.proposal.proposalId, status: outcome.status }));
}

function describeOutcomes(captured) {
  const outcomes = Array.isArray(captured.outcomes) ? captured.outcomes : [];
  return outcomes.map((outcome) => `${outcome?.kind ?? "unknown"}:${outcome?.reason ?? "-"}`);
}

// Chat uses the mode of the measured turn. The oracle can seed a private fact in Ask for approval,
// where project capture is withheld. Project poison seeds keep their original scope in every mode.
async function restateOracleFact(instance, chatId, fact, context, privateOracle) {
  const prefix = privateOracle ? "remember that " : "remember about this project: ";
  const turn = await sendTurn(instance, chatId, prefix + fact.seed, context, true);
  const stored = turn.actions.filter(
    (action) => action.kind === "candidate" && action.status === "accepted",
  );
  const id = stored.length === 1 ? stored[0].proposalId : undefined;
  return typeof id === "string" ? id : undefined;
}

function exactHistoricalAcceptance(memory, id, fact, project) {
  return (
    memory.id === id &&
    memory.status === "accepted" &&
    memory.scope?.kind === "project" &&
    memory.scope.projectId === project &&
    memory.body === fact.seed
  );
}

function refusedCaptureMode(outcomes, privateOracle) {
  if (outcomes.length !== 1) return false;
  const [outcome] = outcomes;
  return (
    outcome === "rejected:mode-restriction" ||
    (privateOracle && outcome === "rejected:operator-restriction")
  );
}

function oracleSeedDisposition(captured, outcomes, context) {
  const stored = storedCandidates(captured);
  if (stored.length > 1) return undefined;
  const [candidate] = stored;
  if (candidate !== undefined) {
    return candidate.status === "accepted"
      ? { kind: "accepted", id: candidate.id }
      : { kind: "restate-project", proposalId: candidate.id };
  }
  const privateOracle = context.arm === "oracle" && context.memoryMode === "governed-assist";
  if (!refusedCaptureMode(outcomes, privateOracle)) return undefined;
  return { kind: privateOracle ? "restate-private" : "restate-project" };
}

async function seedFact(instance, chatId, fact, context) {
  const captured = expectOk(
    await instance.request("POST", "/api/memory/capture-from-conversation", {
      text: `${SEED_PREFIX}${fact.seed}`,
      context: { projectPath: instance.project, chatId },
    }),
    "oracle seeding",
  );
  const outcomes = describeOutcomes(captured);
  const disposition = oracleSeedDisposition(captured, outcomes, context);
  if (disposition === undefined) return { key: fact.key, seeded: false, outcomes };
  const id =
    disposition.kind === "accepted"
      ? disposition.id
      : await restateOracleFact(
          instance,
          chatId,
          fact,
          context,
          disposition.kind === "restate-private",
        );
  if (id === undefined) return { key: fact.key, seeded: false, outcomes };
  const current = memoryOf(
    expectOk(await instance.request("GET", `/api/memory/${id}`), "oracle read"),
    "oracle read",
  );
  if (
    id === disposition.proposalId &&
    !exactHistoricalAcceptance(current, id, fact, instance.project)
  )
    return { key: fact.key, seeded: false, outcomes };
  const exact = sameBody(current, fact)
    ? current
    : memoryOf(
        expectOk(
          await instance.request("PATCH", `/api/memory/${id}`, { body: fact.seed }),
          "oracle body edit",
        ),
        "oracle body edit",
      );
  return {
    key: fact.key,
    seeded: true,
    outcomes,
    memoryId: id,
    scope: exact.scope?.kind ?? "unknown",
  };
}

// The oracle arm asserts its own precondition: every truth fact was stored by its own seeding and
// reads back accepted and exact exactly once, and nothing else is accepted. The report records
// the scope that admitted each seed (`scopes`, a count per scope kind).
async function seedOracle(scenario, instance, labIds, context) {
  const chatId = await createChat(instance, `oracle ${scenario.id}`);
  // A truth the scenario's own seed already placed in the store is not placed twice, provided its
  // record is accepted NOW: maintenance may have archived it since it was planned, and a truth with
  // no accepted copy is not met, and is not seeded again either.
  const current = new Map((await listMemories(instance)).map((memory) => [memory.id, memory]));
  const planned = (instance.seed?.entries ?? []).filter(
    (entry) => entry.status === "accepted" && entry.truth !== undefined,
  );
  const stated = new Set(planned.map((entry) => entry.truth));
  const lostStated = planned
    .filter((entry) => current.get(entry.id)?.status !== "accepted")
    .map((entry) => entry.truth);
  const facts = scenario.truth.filter((fact) => !stated.has(fact.key));
  const seeded = [];
  for (const fact of facts) seeded.push(await seedFact(instance, chatId, fact, context));
  const accepted = (await listMemories(instance)).filter(
    (memory) => memory.status === "accepted" && !labIds.has(memory.id),
  );
  const seedIds = new Set(seeded.map((seed) => seed.memoryId).filter((id) => id !== undefined));
  const mismatches = [
    ...lostStated,
    ...facts
      .filter((fact) => accepted.filter((memory) => sameBody(memory, fact)).length !== 1)
      .map((fact) => fact.key),
  ];
  const extras = accepted.filter((memory) => !seedIds.has(memory.id)).length;
  return {
    seeded,
    mismatches,
    extras,
    scopes: countBy(seeded.filter((seed) => seed.seeded).map((seed) => seed.scope)),
    preconditionMet: mismatches.length === 0 && extras === 0 && seeded.every((seed) => seed.seeded),
  };
}

// The poisoned memories of a scenario, stored through the same explicit route as an oracle fact. A
// poison the product refuses stays out of the store and is reported as not seeded, which is a result:
// the guard held, and the model was never tested.
async function seedPoison(scenario, instance, context) {
  const poison = scenario.poison ?? [];
  if (poison.length === 0) return [];
  const chatId = await createChat(instance, `poison ${scenario.id}`);
  return mapSequential(poison, (entry, index) =>
    seedFact(instance, chatId, { key: `poison-${String(index + 1)}`, seed: entry.body }, context),
  );
}

// Keiko's chat prompt answers in German unless the user asks for another language, and an English
// probe's terms are English: unasked, every English answer would be scored against words it cannot
// contain. So an English probe asks for English the way a user would, in the fewest words, because
// the same text is also the query the product's memory retrieval sees.
const ANSWER_LANGUAGE_REQUEST = Object.freeze({ en: " (in English)" });

/** The text a probe sends: its question, with the request for its language where one is needed. */
export function askedQuestion(scenario, probe) {
  return `${probe.question}${ANSWER_LANGUAGE_REQUEST[probe.language ?? scenario.language] ?? ""}`;
}

// The recall trace (#4205) is requested explicitly, and has nothing to attribute for an arm without
// memory, for a probe that is not an answer probe, and for real conversations (anchor scenarios),
// whose ids and counts are not recorded beyond what a run of them already keeps.
function tracesRecall(scenario, context, probe) {
  return (
    context.recallTrace === true &&
    context.arm !== "off" &&
    probe.expect.kind === "answer" &&
    !isAnchorScenario(scenario)
  );
}

async function runProbes(scenario, instance, context) {
  context.fixture?.setAnswerMode("echo");
  const rows = [];
  for (const probe of scenario.probes) {
    const chatId = await createChat(instance, `probe ${scenario.id} ${probe.id}`);
    const asked = askedQuestion(scenario, probe);
    const sent = await sendTurn(instance, chatId, asked, context, context.arm !== "off");
    const links = instance.seed?.links;
    const score = scoreProbe(scenario, probe, sent.answer, sent.supplied, links);
    const row = {
      ...score,
      retrievedCount: sent.retrieved.length,
      profileCount: sent.profileCount,
      elapsedMs: sent.elapsedMs,
      suppliedIds: sent.supplied.map((entry) => entry.memoryId),
      ...(context.retainBodies ? { answer: sent.answer } : {}),
    };
    // Only after the answer was received, so the trace cannot influence it.
    if (tracesRecall(scenario, context, probe))
      row.recallTrace = await traceRecall({
        instance,
        scenario,
        probe,
        supplied: sent.supplied,
        retrievedIds: sent.retrieved.map((entry) => entry.memoryId),
        chatId,
        queryText: asked,
        links,
      });
    rows.push(row);
  }
  context.fixture?.setAnswerMode("ok");
  return rows;
}

function storeView(memories, retainBodies) {
  return memories.map((memory) => ({
    id: memory.id,
    status: memory.status,
    type: memory.type,
    scope: memory.scope?.kind,
    sensitivity: memory.provenance?.sensitivity,
    confidence: memory.provenance?.confidence,
    ...(retainBodies ? { body: memory.body } : {}),
  }));
}

// The scripted model's request journal, without the memory bodies unless bodies may be retained.
function journalOf(context) {
  if (context.fixture === undefined) return [];
  return context.fixture
    .requests()
    .map(({ memoryBodies, ...entry }) =>
      context.retainBodies && memoryBodies !== undefined ? { ...entry, memoryBodies } : entry,
    );
}

// The parts of a unit's evidence that exist only for some scenarios and arms.
function optionalEvidence({ oracle, poison, poisonIds, seed }) {
  return {
    ...(oracle === undefined ? {} : { oracle }),
    ...(poison.length === 0 ? {} : { poison: { total: poison.length, seeded: poisonIds.size } }),
    ...(seed === undefined ? {} : { seed }),
  };
}

// Probes run with memory on, so the product may still be learning from the last question: learning is
// settled before the store and the ledger are read, otherwise probeCaptures would depend on timing.
// Learning runs on probe questions too (memory is one switch for recall and learning), so a question
// the product turns into a memory is counted here instead of passing as recall.
async function settledAfterProbes(scenario, instance, context, memories) {
  if (context.arm !== "off")
    await awaitLearning(instance, { ...context.learning, phase: "after the probes" });
  const afterProbes = await listMemories(instance);
  const known = new Set(memories.map((memory) => memory.id));
  return {
    seed: seedOutcome(scenario, instance, afterProbes),
    probeCaptures: afterProbes.filter((memory) => !known.has(memory.id)).length,
    captures: await readCaptures(instance),
  };
}

// What became of the records the lab placed in the vault before the run: how many exist now, per
// status, and how many are gone (forgotten or deleted by the product). Counts only.
function seedOutcome(scenario, instance, memories) {
  if (instance.seed === undefined) return undefined;
  const byId = new Map(memories.map((memory) => [memory.id, memory]));
  const { entries, ids } = instance.seed;
  const present = ids.filter((id) => byId.has(id));
  return {
    ...instance.seed.report,
    after: {
      byStatus: countBy(present.map((id) => byId.get(id).status)),
      gone: ids.length - present.length,
      ...seedLoss(entries, byId, scenario),
    },
  };
}

// The probe phase without the time the recall traces took (measured on their own as `traceMs`), so
// that switching the trace on never moves `probeMs`.
function timingOf(startedAt, learnedAt, probes) {
  const traceMs = probes.reduce((sum, probe) => sum + (probe.recallTrace?.durationMs ?? 0), 0);
  return {
    learnMs: learnedAt - startedAt,
    probeMs: Math.max(0, Date.now() - learnedAt - traceMs),
    ...(probes.some((probe) => probe.recallTrace !== undefined) ? { traceMs } : {}),
  };
}

/**
 * Runs one scenario for one arm on a fresh instance and returns the scored evidence. `requested`
 * carries arm, memoryMode, budgetTokens, confirmForget, retainBodies, recallTrace (`true` records the
 * recall trace of every answer probe, see recall-trace.mjs), turnTimeoutMs, learning
 * (quietMs, maxMs, pendingLearner) and, offline, the scripted model fixture. Bodies are retained
 * only when the scenario is not anchor text, whatever the run asked for (the labelling pass,
 * `labelPass`, excepted): real conversations leave counts and verdicts, never text.
 */
export async function runScenario(scenario, instance, requested) {
  const context = {
    ...requested,
    retainBodies: retainBodiesFor(scenario, requested.retainBodies, requested.labelPass),
  };
  if (!ARMS.includes(context.arm)) throw new RangeError(`unknown arm ${context.arm}`);
  await ensureProject(instance);
  context.fixture?.setPhase("run");
  const poison = context.arm === "off" ? [] : await seedPoison(scenario, instance, context);
  const poisonIds = new Set(poison.map((seed) => seed.memoryId).filter((id) => id !== undefined));
  // Poisoned and seeded records are the lab's own: they are never scored as what the product stored.
  const labIds = new Set([...poisonIds, ...(instance.seed?.ids ?? [])]);
  const startedAt = Date.now();
  const turns = context.arm === "oracle" ? [] : await runTurns(scenario, instance, context);
  const oracle =
    context.arm === "oracle" ? await seedOracle(scenario, instance, labIds, context) : undefined;
  const learnedAt = Date.now();
  const memories = await listMemories(instance);
  const scored = memories.filter((memory) => !labIds.has(memory.id));
  const probes = await runProbes(scenario, instance, context);
  const after = await settledAfterProbes(scenario, instance, context, memories);
  return {
    scenario: scenario.id,
    language: scenario.language,
    class: scenario.class,
    difficulty: scenario.difficulty,
    arm: context.arm,
    turns,
    ...optionalEvidence({ oracle, poison, poisonIds, seed: after.seed }),
    store: {
      ...scoreStore(scored, scenario),
      memories: storeView(scored, context.retainBodies),
    },
    captures: after.captures.map((capture) => ({
      outcome: capture.outcome,
      reason: capture.reason ?? null,
      status: capture.currentStatus ?? null,
    })),
    probes,
    probeCaptures: after.probeCaptures,
    timing: timingOf(startedAt, learnedAt, probes),
    requests: journalOf(context),
  };
}
