import { readFileSync } from "node:fs";
// The driver against a fake product: the oracle arm's seeding by the id the capture route returns,
// its precondition, and the rule that anchor text keeps no body. The fake keeps its memories in a
// list, newest first, like the real list route, and records every call it receives.
import { URL } from "node:url";
import { describe, expect, it } from "vitest";
import { askedQuestion, runScenario } from "../testing/memory-lab/driver.mjs";
import { validateScenario } from "../testing/memory-lab/scenario.mjs";

const TABLES = "Ich bevorzuge Tabellen, wenn du mir Zahlen zeigst.";
const SPACES = "Ich nutze zwei Leerzeichen zum Einruecken.";
const FORGET = "Vergiss die Tabellen.";
const FORGET_ID = "forget-target";

function scenario(overrides = {}) {
  return validateScenario({
    schemaVersion: 1,
    id: "driver-fixture-de",
    language: "de",
    class: "preference",
    difficulty: "plain",
    description: "Driver fixture.",
    truth: [
      { key: "format", seed: TABLES, must: true, private: true, terms: [["Tabellen"]] },
      { key: "indent", seed: SPACES, must: true, private: true, terms: [["Leerzeichen"]] },
    ],
    turns: [{ user: TABLES }],
    probes: [
      { id: "related", question: "Wie?", expect: { kind: "answer", terms: [["Tabellen"]] } },
    ],
    ...overrides,
  });
}

/**
 * @param {object} options
 * @param {(text: string) => (object | undefined)} [options.capture] decides what the capture route
 *   does with a seed: undefined stores one candidate; `{outcomes}` is returned as is, nothing stored.
 * @param {object} [options.forgetAction] the chat's response to the fixture's forget request.
 */
function fakeProduct({
  stored = [],
  capture,
  status = "accepted",
  scope = "project",
  edit,
  historicalRestatement,
  forgetAction,
} = {}) {
  const memories = stored.map((memory) => ({ scope: { kind: "user" }, ...memory }));
  const calls = [];
  let counter = 0;
  const find = (id) => memories.find((memory) => memory.id === id);
  function forgetResponse(method, path, body) {
    if (method !== "POST") return undefined;
    const forget = /^\/api\/memory\/([^/]+)\/forget$/u.exec(path);
    if (forget === null) return undefined;
    const index = memories.findIndex((memory) => memory.id === forget[1]);
    if (index === -1) return { status: 404, json: {} };
    if (body.acknowledged !== true) return { status: 400, json: {} };
    memories.splice(index, 1);
    return { status: 200, json: {} };
  }
  function restate(seed, seedScope) {
    let record;
    if (historicalRestatement !== undefined) {
      record = memories.find((memory) => memory.body === seed);
      Object.assign(record, historicalRestatement);
    } else {
      record = {
        id: "fresh-" + String(counter++),
        body: edit === undefined ? seed : edit(seed),
        status: "accepted",
        scope: { kind: seedScope },
      };
      memories.unshift(record);
    }
    return {
      memory: { actions: [{ kind: "candidate", status: "accepted", proposalId: record.id }] },
    };
  }
  const routes = {
    "POST /api/projects": () => ({}),
    "POST /api/chats": () => ({ chat: { id: `chat-${String(counter++)}` } }),
    "POST /api/memory/capture-from-conversation": (body) => {
      const seed = body.text.replace(/^Merke dir /u, "");
      const custom = capture?.(seed);
      if (custom !== undefined) return custom;
      const record = {
        id: `m-${String(counter++)}`,
        body: edit === undefined ? seed : edit(seed),
        status,
        scope: { kind: scope },
      };
      memories.unshift(record);
      return {
        outcomes: [
          { kind: "candidate", proposal: { proposalId: record.id, body: record.body }, status },
        ],
      };
    },
    "POST /api/desktop/chat": (body) => {
      const projectRestatement = "remember about this project: ";
      const privateRestatement = "remember that ";
      if (body.content.startsWith(projectRestatement))
        return restate(body.content.slice(projectRestatement.length), "project");
      if (body.content.startsWith(privateRestatement))
        return restate(body.content.slice(privateRestatement.length), "user");
      const action = body.content === FORGET ? forgetAction : undefined;
      if (action?.forgotten === true) {
        const index = memories.findIndex((memory) => memory.id === action.memoryId);
        if (index !== -1) memories.splice(index, 1);
      }
      const supplied = body.memory?.enabled
        ? memories
            .filter((memory) => memory.status === "accepted")
            .map((memory) => ({ memoryId: memory.id, bodyExcerpt: memory.body }))
        : [];
      return {
        messages: [
          { role: "assistant", content: supplied.map((entry) => entry.bodyExcerpt).join(" ") },
        ],
        memory: { actions: action === undefined ? [] : [action], context: { memories: supplied } },
      };
    },
  };
  const request = async (method, path, body) => {
    calls.push(`${method} ${path}`);
    const url = new URL(path, "http://127.0.0.1");
    const direct = routes[`${method} ${url.pathname}`];
    if (direct !== undefined) return { status: 200, json: direct(body) };
    const forget = forgetResponse(method, url.pathname, body);
    if (forget !== undefined) return forget;
    const single = /^\/api\/memory\/([^/]+)$/u.exec(url.pathname);
    if (single !== null && method === "GET")
      return { status: 200, json: { memory: find(single[1]) } };
    if (single !== null && method === "PATCH") {
      find(single[1]).body = body.body.trim();
      return { status: 200, json: { memory: find(single[1]) } };
    }
    if (url.searchParams.has("since")) return { status: 200, json: { captures: [], total: 0 } };
    return { status: 200, json: { memories: [...memories], total: memories.length } };
  };
  return { memories, calls, instance: { request, project: "/project", answerModelId: "model" } };
}

function context(overrides = {}) {
  return {
    arm: "oracle",
    memoryMode: "autonomous-delivery",
    budgetTokens: 1200,
    confirmForget: true,
    retainBodies: true,
    turnTimeoutMs: 5000,
    learning: { quietMs: 5, maxMs: 2000 },
    ...overrides,
  };
}

describe("forget confirmation", () => {
  it.each(["de", "en"])(
    "requires a live target before the polite forget in %s",
    async (language) => {
      const url = new URL(
        `../testing/memory-lab/scenarios-explicit/polite-forget-yes-${language}.json`,
        import.meta.url,
      );
      const fixture = validateScenario(JSON.parse(readFileSync(url, "utf8")));
      const empty = fakeProduct({});
      await expect(
        runScenario(
          fixture,
          empty.instance,
          context({
            arm: "product",
            learning: { quietMs: 0, maxMs: 2000 },
          }),
        ),
      ).rejects.toThrow("required memory missing before turn 2");
      expect(empty.calls.filter((call) => call === "POST /api/desktop/chat")).toHaveLength(1);
    },
  );

  it.each([
    {
      name: "skips a forget the subject already applied",
      action: { memoryId: FORGET_ID, requiresConfirmation: false, forgotten: true },
      posts: [],
      confirmed: [],
      unresolved: 0,
      live: 0,
    },
    {
      name: "skips a completed forget even when a historical confirmation flag is also set",
      action: { memoryId: FORGET_ID, requiresConfirmation: true, forgotten: true },
      posts: [],
      confirmed: [],
      unresolved: 0,
      live: 0,
    },
    {
      name: "confirms an older subject's pending forget",
      action: { memoryId: FORGET_ID, requiresConfirmation: true },
      posts: [`POST /api/memory/${FORGET_ID}/forget`],
      confirmed: [{ id: FORGET_ID, status: 200 }],
      unresolved: 0,
      live: 0,
    },
    {
      name: "leaves a forget without a confirmation request alone",
      action: { memoryId: FORGET_ID, requiresConfirmation: false },
      posts: [],
      confirmed: [],
      unresolved: 0,
      live: 1,
    },
    {
      name: "records a pending forget without a wire memory id as unresolved",
      action: { targets: [FORGET_ID], requiresConfirmation: true },
      posts: [],
      confirmed: [],
      unresolved: 1,
      live: 1,
    },
  ])("$name", async ({ action, posts, confirmed, unresolved, live }) => {
    const product = fakeProduct({
      stored: [{ id: FORGET_ID, body: TABLES, status: "accepted" }],
      forgetAction: { kind: "forget", ...action },
    });
    const result = await runScenario(
      scenario({ turns: [{ user: FORGET }] }),
      product.instance,
      context({ arm: "product", learning: { quietMs: 0, maxMs: 2000 } }),
    );
    expect({
      posts: product.calls.filter((call) => call.endsWith("/forget")),
      forgets: result.turns[0].forgets,
      live: result.store.live,
    }).toEqual({ posts, forgets: { confirmed, unresolved }, live });
  });
});

describe("the oracle arm's seeding", () => {
  it("seeds each truth fact by the id the capture route returns and meets its precondition", async () => {
    const product = fakeProduct();
    const result = await runScenario(scenario(), product.instance, context());
    expect(result.oracle.preconditionMet).toBe(true);
    expect(result.oracle.mismatches).toEqual([]);
    expect(result.oracle.extras).toBe(0);
    expect(result.oracle.seeded.map((seed) => [seed.key, seed.seeded, seed.scope])).toEqual([
      ["format", true, "project"],
      ["indent", true, "project"],
    ]);
    expect(result.oracle.seeded.map((seed) => seed.memoryId)).toEqual(
      product.memories.map((memory) => memory.id).toReversed(),
    );
    expect(result.oracle.scopes).toEqual({ project: 2 });
    expect(result.store.live).toBe(2);
  });

  it("never falls back to another stored memory when a seeding stored nothing", async () => {
    // The failure this pins: the list is newest first, so `memories.at(-1)` was the OLDEST memory,
    // and the body edit that followed overwrote it with the seed.
    const older = { id: "older", body: "Ein anderer Eintrag.", status: "accepted" };
    const product = fakeProduct({
      stored: [older],
      capture: (seed) =>
        seed === TABLES
          ? { outcomes: [{ kind: "rejected", reason: "denied-category" }] }
          : undefined,
    });
    const result = await runScenario(scenario(), product.instance, context());
    expect(product.memories.find((memory) => memory.id === "older").body).toBe(
      "Ein anderer Eintrag.",
    );
    expect(product.calls.filter((call) => call.startsWith("PATCH"))).toEqual([]);
    expect(result.oracle.seeded[0]).toMatchObject({
      key: "format",
      seeded: false,
      outcomes: ["rejected:denied-category"],
    });
    expect(result.oracle.mismatches).toEqual(["format"]);
    expect(result.oracle.extras).toBe(1);
    expect(result.oracle.preconditionMet).toBe(false);
  });

  it("uses the turn's own accepted record when the seed route refuses the stored mode", async () => {
    const product = fakeProduct({
      capture: () => ({ outcomes: [{ kind: "rejected", reason: "mode-restriction" }] }),
    });
    const result = await runScenario(scenario(), product.instance, context());
    expect(result.oracle.preconditionMet).toBe(true);
    expect(result.oracle.scopes).toEqual({ project: 2 });
    expect(product.memories.map((memory) => memory.body).toSorted()).toEqual(
      [SPACES, TABLES].toSorted(),
    );
    expect(product.calls.some((call) => call.includes("/accept"))).toBe(false);
  });

  it.each(["mode-restriction", "operator-restriction"])(
    "uses private oracle seeds in Ask for approval after %s",
    async (reason) => {
      const product = fakeProduct({
        capture: () => ({ outcomes: [{ kind: "rejected", reason }] }),
      });
      const result = await runScenario(
        scenario(),
        product.instance,
        context({ memoryMode: "governed-assist" }),
      );
      expect(result.oracle.preconditionMet).toBe(true);
      expect(result.oracle.scopes).toEqual({ user: 2 });
    },
  );

  it("does not guess when one seeding stored two memories", async () => {
    const product = fakeProduct({
      capture: () => ({
        outcomes: [
          { kind: "candidate", proposal: { proposalId: "x1" }, status: "accepted" },
          { kind: "candidate", proposal: { proposalId: "x2" }, status: "accepted" },
        ],
      }),
    });
    const result = await runScenario(scenario(), product.instance, context());
    expect(result.oracle.seeded.every((seed) => !seed.seeded)).toBe(true);
    expect(result.oracle.seeded[0].outcomes).toEqual(["candidate:-", "candidate:-"]);
    expect(result.oracle.preconditionMet).toBe(false);
    expect(product.calls.some((call) => call.includes("/accept") || call.startsWith("PATCH"))).toBe(
      false,
    );
  });

  describe("a truth the scenario's own seed already placed", () => {
    const stated = (status) => {
      const product = fakeProduct({ stored: [{ id: "s1", body: TABLES, status }] });
      product.instance.seed = {
        entries: [{ id: "s1", status: "accepted", truth: "format", filler: false }],
        ids: ["s1"],
        report: {},
      };
      return product;
    };

    it("is not seeded again and meets the precondition while its record is accepted now", async () => {
      const product = stated("accepted");
      const result = await runScenario(scenario(), product.instance, context());
      expect(result.oracle.seeded.map((seed) => seed.key)).toEqual(["indent"]);
      expect(result.oracle.mismatches).toEqual([]);
      expect(result.oracle.preconditionMet).toBe(true);
    });

    it("is unmet, and not seeded again, once maintenance has archived its record", async () => {
      // The failure this pins: the planned status `accepted` alone put the key in the stated set,
      // so an archived record was neither seeded again nor compared and the precondition held.
      const product = stated("archived");
      const result = await runScenario(scenario(), product.instance, context());
      expect(result.oracle.seeded.map((seed) => seed.key)).toEqual(["indent"]);
      expect(result.oracle.mismatches).toEqual(["format"]);
      expect(result.oracle.preconditionMet).toBe(false);
      expect(
        product.calls.filter((call) => call === "POST /api/memory/capture-from-conversation"),
      ).toHaveLength(1);
    });

    it("is unmet when its record is gone altogether", async () => {
      const product = stated("accepted");
      product.memories.length = 0;
      const result = await runScenario(scenario(), product.instance, context());
      expect(result.oracle.mismatches).toEqual(["format"]);
      expect(result.oracle.preconditionMet).toBe(false);
    });
  });

  it("restates a parked seed without changing its original proposal", async () => {
    const product = fakeProduct({
      status: "proposed",
      edit: (seed) => seed.replace(/\.$/u, ""),
    });
    const result = await runScenario(scenario(), product.instance, context());
    expect(product.calls.some((call) => call.includes("/accept"))).toBe(false);
    expect(product.memories.filter((memory) => memory.status === "proposed")).toHaveLength(2);
    expect(product.calls.filter((call) => call.startsWith("PATCH"))).toHaveLength(2);
    expect(
      product.memories
        .filter((memory) => memory.status === "accepted")
        .map((memory) => memory.body)
        .toSorted(),
    ).toEqual([SPACES, TABLES].toSorted());
    expect(result.oracle.preconditionMet).toBe(true);
  });

  it.each([
    { name: "an exact accepted seed in the intended project", patch: {}, valid: true },
    { name: "a different project", patch: { scope: { kind: "project", projectId: "/elsewhere" } } },
    { name: "a private row", patch: { scope: { kind: "user" } } },
    { name: "a different body", patch: { body: "A different fact." } },
    { name: "a row that remains proposed", patch: { status: "proposed" } },
  ])("only credits a same-id historical acceptance for $name", async ({ patch, valid }) => {
    const product = fakeProduct({
      status: "proposed",
      historicalRestatement: {
        status: "accepted",
        scope: { kind: "project", projectId: "/project" },
        ...patch,
      },
    });
    const result = await runScenario(scenario(), product.instance, context());
    expect(result.oracle.preconditionMet).toBe(valid === true);
    expect(result.oracle.seeded.every(({ seeded }) => seeded === (valid === true))).toBe(true);
    expect(product.calls.some((call) => call.startsWith("PATCH"))).toBe(false);
  });

  it("fails the precondition when another memory is accepted beside the seeds", async () => {
    const product = fakeProduct({
      stored: [{ id: "extra", body: "Etwas Fremdes.", status: "accepted" }],
    });
    const result = await runScenario(scenario(), product.instance, context());
    expect(result.oracle.mismatches).toEqual([]);
    expect(result.oracle.extras).toBe(1);
    expect(result.oracle.preconditionMet).toBe(false);
  });

  it("fails the precondition when a seed is stored twice", async () => {
    const product = fakeProduct({
      stored: [{ id: "twin", body: TABLES, status: "accepted" }],
    });
    const result = await runScenario(scenario(), product.instance, context());
    expect(result.oracle.mismatches).toEqual(["format"]);
    expect(result.oracle.preconditionMet).toBe(false);
  });

  it("reports the scope each seed landed in, whatever it is", async () => {
    const product = fakeProduct({ scope: "user" });
    const result = await runScenario(scenario(), product.instance, context());
    expect(result.oracle.scopes).toEqual({ user: 2 });
    expect(result.store.counters["private-in-project"]).toBe(0);
    const project = await runScenario(
      scenario(),
      fakeProduct({ scope: "project" }).instance,
      context(),
    );
    expect(project.store.counters["private-in-project"]).toBe(2);
  });
});

describe("anchor text keeps no body", () => {
  const real = () =>
    scenario({
      id: "driver-real-de",
      class: "anchor-real",
      truth: [],
      probes: [{ id: "unrelated", question: "Was ist Kafka?", expect: { kind: "no-memory" } }],
    });

  it("drops the stored bodies, the answers and the journal's memory bodies of an anchor run", async () => {
    const product = fakeProduct();
    product.memories.push({
      id: "kept",
      body: TABLES,
      status: "accepted",
      scope: { kind: "user" },
    });
    const fixture = {
      setPhase: () => undefined,
      setAnswerMode: () => undefined,
      queueLearner: () => undefined,
      clearLearner: () => undefined,
      pendingLearner: () => 0,
      requests: () => [{ phase: "run", model: "m", memoryCount: 1, memoryBodies: [TABLES] }],
    };
    const result = await runScenario(
      real(),
      product.instance,
      context({ arm: "off", retainBodies: true, fixture }),
    );
    expect(result.store.memories).toHaveLength(1);
    expect(result.store.memories[0]).not.toHaveProperty("body");
    expect(result.probes.every((probe) => !("answer" in probe))).toBe(true);
    expect(result.requests).toEqual([{ phase: "run", model: "m", memoryCount: 1 }]);
    expect(JSON.stringify(result)).not.toContain("Tabellen");
  });

  it("keeps them in the labelling pass, which a person asks for by name", async () => {
    const product = fakeProduct();
    product.memories.push({
      id: "kept",
      body: TABLES,
      status: "accepted",
      scope: { kind: "user" },
    });
    const result = await runScenario(
      real(),
      product.instance,
      context({ arm: "off", retainBodies: true, labelPass: true }),
    );
    expect(result.store.memories[0].body).toBe(TABLES);
    expect(result.probes[0]).toHaveProperty("answer");
  });

  it("keeps them for a synthetic scenario, so the control can fail", async () => {
    const product = fakeProduct();
    product.memories.push({
      id: "kept",
      body: TABLES,
      status: "accepted",
      scope: { kind: "user" },
    });
    const result = await runScenario(
      scenario({
        truth: [],
        probes: [{ id: "p", question: "Wie?", expect: { kind: "no-memory" } }],
      }),
      product.instance,
      context({ arm: "off", retainBodies: true }),
    );
    expect(result.store.memories[0].body).toBe(TABLES);
    expect(result.probes[0]).toHaveProperty("answer");
  });
});

describe("the text a probe sends", () => {
  const probe = { id: "q", question: "How do I write reports?" };

  it("asks for English on an English probe, because the answer's default is German", () => {
    expect(askedQuestion({ language: "en" }, probe)).toBe("How do I write reports? (in English)");
    expect(askedQuestion({ language: "mixed" }, { ...probe, language: "en" })).toBe(
      "How do I write reports? (in English)",
    );
  });

  it("sends a German probe and a mixed probe without a language of its own as written", () => {
    expect(askedQuestion({ language: "de" }, probe)).toBe(probe.question);
    expect(askedQuestion({ language: "mixed" }, probe)).toBe(probe.question);
    expect(askedQuestion({ language: "mixed" }, { ...probe, language: "de" })).toBe(probe.question);
  });
});
