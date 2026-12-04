import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RouteContext } from "./routes.js";
import { API_ROUTES } from "./routes.js";
import { createInMemoryUiStore } from "./store/index.js";
import {
  handleListMarkdownSkills,
  handleReadMarkdownSkill,
  handleImportMarkdownSkill,
  handleReplaceMarkdownSkill,
  handleDeleteMarkdownSkill,
  handleExportMarkdownSkill,
  handleReadMarkdownSkillSelection,
  handleSelectMarkdownSkill,
} from "./markdown-skill-routes.js";
import { createCodingAppSessionChannel } from "./coding-app-session/sessionChannel.js";
import { createSessionRegistry } from "./coding-app-session/sessionRegistry.js";
import {
  createFakeSessionPairingPort,
  fakePairingRequestBody,
} from "./coding-app-session/_support.js";
import { APP_SESSION_COOKIE_NAME } from "./coding-app-session/sessionCookie.js";
import { createServerLogger, setServerLogger } from "./observability/index.js";
import {
  resetServerLogger,
  resetServerLogFailureNotices,
} from "../../../tests/support/activity-log-test-support.js";
import { MARKDOWN_SKILL_REFUSAL_REASONS } from "@oscharko-dev/keiko-contracts/bff-wire";
import { logMarkdownSkillOperation } from "./markdown-skill-log.js";
import { activityLogLossCounters } from "@oscharko-dev/keiko-contracts/runtime/observability";
import { createBufferedServerLogSink } from "../../../tests/support/buffered-server-log.js";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../tests/support/activity-log-proof.js";
import type { UiStore } from "./store/types.js";

const BODY = "# Synthetic review\nList missing assumptions before suggesting tests.\n";
const UPLOAD = { fileName: "method.md", contentBase64: Buffer.from(BODY).toString("base64") };
const stores: UiStore[] = [];
type RouteDeps = Parameters<typeof handleListMarkdownSkills>[1];

function fixture(): { deps: RouteDeps; cookie: string } {
  const channel = createCodingAppSessionChannel({
    registry: createSessionRegistry(),
    pairingPort: createFakeSessionPairingPort(),
  });
  const paired = channel.pair(fakePairingRequestBody());
  if (!paired.paired) throw new Error("Pairing fixture failed");
  const store = createInMemoryUiStore();
  stores.push(store);
  return {
    deps: { store, codingAppSessionChannel: channel },
    cookie: `${APP_SESSION_COOKIE_NAME}=${paired.cookieToken}`,
  };
}

function context(cookie: string, body: unknown = {}, id = "", revision?: number): RouteContext {
  const req = new IncomingMessage(new Socket());
  req.headers.cookie = cookie;
  req.headers["content-type"] = "application/json";
  req.push(JSON.stringify(body));
  req.push(null);
  return {
    req,
    res: new ServerResponse(req),
    params: { id },
    url: new URL(
      `http://localhost/api/skills/${id}?${revision === undefined ? "" : `revision=${String(revision)}`}`,
    ),
    correlationId: "skills-test",
  };
}

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  resetServerLogger();
  resetServerLogFailureNotices();
  vi.restoreAllMocks();
});

describe("private Markdown skill routes (#4023)", () => {
  it.each([undefined, [], "skill", {}, { id: 1, revision: 1, digest: "digest" }])(
    "rejects malformed selection references without changing the selection: %j",
    async (skill) => {
      const { deps, cookie } = fixture();
      const project = deps.store.createProject(process.cwd());
      const chat = deps.store.createChat(project.path, "Selection validation", "test-model");
      const result = await handleSelectMarkdownSkill(
        {
          ...context(cookie, { skill, expectedRevision: 0 }, chat.id),
          correlationId: undefined,
        },
        deps,
      );
      expect(result.status).toBe(400);
      expect(deps.store.markdownSkills.selection(chat.id)).toEqual({ revision: 0, skill: null });
    },
  );
  it("refuses a mutation when the session is revoked while its body is being read", async () => {
    const { deps, cookie } = fixture();
    const pending = handleImportMarkdownSkill(context(cookie, UPLOAD), deps);
    deps.codingAppSessionChannel?.signOut(cookie.split("=")[1]);
    expect((await pending).status).toBe(404);
    expect(deps.store.markdownSkills.list()).toEqual([]);
  });
  it("mounts library and explicit selection operations in the actual dispatcher", () => {
    const handlers = [
      handleListMarkdownSkills,
      handleReadMarkdownSkill,
      handleImportMarkdownSkill,
      handleReplaceMarkdownSkill,
      handleDeleteMarkdownSkill,
      handleExportMarkdownSkill,
      handleReadMarkdownSkillSelection,
      handleSelectMarkdownSkill,
    ];
    for (const handler of handlers)
      expect(API_ROUTES.some((route) => route.handler === handler)).toBe(true);
  });

  it("refuses unpaired access before resolving any skill or reading a body", async () => {
    const { deps } = fixture();
    const read = vi.spyOn(deps.store.markdownSkills, "get");
    const list = vi.spyOn(deps.store.markdownSkills, "list");
    const create = vi.spyOn(deps.store.markdownSkills, "import");
    for (const handler of [
      handleListMarkdownSkills,
      handleReadMarkdownSkill,
      handleImportMarkdownSkill,
      handleReplaceMarkdownSkill,
      handleDeleteMarkdownSkill,
      handleExportMarkdownSkill,
      handleReadMarkdownSkillSelection,
      handleSelectMarkdownSkill,
    ]) {
      expect((await handler(context("", UPLOAD), deps)).status).toBe(404);
    }
    expect(read).not.toHaveBeenCalled();
    expect(list).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  });

  it("imports, reads and explicitly exports a file without any project", async () => {
    const { deps, cookie } = fixture();
    expect((await handleImportMarkdownSkill(context(cookie, UPLOAD), deps)).status).toBe(201);
    const metadata = deps.store.markdownSkills.list()[0];
    if (metadata === undefined) throw new Error("Missing imported fixture");
    const read = await handleReadMarkdownSkill(context(cookie, {}, metadata.id, 1), deps);
    expect(read.body).toEqual({ skill: deps.store.markdownSkills.get(metadata.id, 1) });
    expect(
      (await handleExportMarkdownSkill(context(cookie, {}, metadata.id, 1), deps)).body,
    ).toEqual({ fileName: "skill.md", content: BODY });
    const listed = await handleListMarkdownSkills(context(cookie), deps);
    expect(listed.headers?.["Cache-Control"]).toBe("no-store");
    expect(JSON.stringify(listed.body)).not.toContain("missing assumptions");
  });

  const reviewTemplate = [
    "---",
    "keiko: github-review-template",
    "name: Shared Review",
    "version: 1",
    "language: en",
    "summarySection: Summary",
    "---",
    "## Summary",
    "Describe the change plainly.",
    "## Risks",
  ].join("\n");

  it("imports, selects, and round-trips the declared GitHub review template", async () => {
    const { deps, cookie } = fixture();
    const input = {
      fileName: "unrelated-file-name.md",
      contentBase64: Buffer.from(reviewTemplate).toString("base64"),
    };
    expect((await handleImportMarkdownSkill(context(cookie, input), deps)).status).toBe(201);
    const template = deps.store.markdownSkills.githubReviewTemplates()[0];
    if (template === undefined) throw new Error("Missing GitHub review template");
    expect(template).toMatchObject({ name: "Shared Review", revision: 1, body: reviewTemplate });
    const output = await handleExportMarkdownSkill(context(cookie, {}, template.id, 1), deps);
    expect(output.body).toEqual({ fileName: "skill.md", content: reviewTemplate });
    const exported: unknown = output.body;
    if (
      typeof exported !== "object" ||
      exported === null ||
      !("content" in exported) ||
      typeof exported.content !== "string"
    )
      throw new Error("Missing exported template");
    const reimported = await handleImportMarkdownSkill(
      context(cookie, {
        fileName: "roundtrip.md",
        contentBase64: Buffer.from(exported.content).toString("base64"),
      }),
      deps,
    );
    expect(reimported.body).toMatchObject({
      skill: { id: template.id, digest: template.digest, revision: 1 },
    });
    expect(deps.store.markdownSkills.githubReviewTemplates()).toEqual([template]);
  });

  it.each([
    [reviewTemplate.replace("version: 1", "version: invalid"), "template-invalid-value", 4],
    ["# Review\nkeiko: github-review-template\n## Summary", "template-marker-misplaced", undefined],
  ] as const)("refuses an invalid or misplaced GitHub template", async (content, reason, line) => {
    const { deps, cookie } = fixture();
    const result = await handleImportMarkdownSkill(
      context(cookie, {
        fileName: "attempt.md",
        contentBase64: Buffer.from(content).toString("base64"),
      }),
      deps,
    );
    expect(result.status).toBe(400);
    expect(result.body).toMatchObject({
      error: { code: "INVALID_REQUEST", reason, ...(line === undefined ? {} : { line }) },
    });
    expect(deps.store.markdownSkills.githubReviewTemplates()).toEqual([]);
  });

  it("persists explicit selection with optimistic concurrency and truthful unavailable state", async () => {
    const { deps, cookie } = fixture();
    const project = deps.store.createProject(process.cwd());
    const chat = deps.store.createChat(project.path, "Selection check", "test-model");
    const skill = deps.store.markdownSkills.import(UPLOAD);
    const chosen = await handleSelectMarkdownSkill(
      context(cookie, { skill, expectedRevision: 0 }, chat.id),
      deps,
    );
    expect(chosen.status).toBe(200);
    expect(chosen.body).toMatchObject({
      availability: "available",
      selection: { revision: 1, skill: { id: skill.id } },
    });
    expect(JSON.stringify(chosen.body)).not.toContain(BODY);
    expect(
      (
        await handleSelectMarkdownSkill(
          context(cookie, { skill: null, expectedRevision: 0 }, chat.id),
          deps,
        )
      ).status,
    ).toBe(409);
    deps.store.markdownSkills.delete(skill.id, 1);
    expect(
      (await handleReadMarkdownSkillSelection(context(cookie, {}, chat.id), deps)).body,
    ).toMatchObject({ availability: "unavailable" });
    expect(
      (
        await handleSelectMarkdownSkill(
          context(cookie, { skill: null, expectedRevision: 1 }, chat.id),
          deps,
        )
      ).body,
    ).toEqual({ availability: "none", selection: { revision: 2, skill: null } });
  });

  it("rejects stale writes, malformed requests and missing revisions without losing data", async () => {
    const { deps, cookie } = fixture();
    const skill = deps.store.markdownSkills.import(UPLOAD);
    const replacement = {
      ...UPLOAD,
      contentBase64: Buffer.from("New instructions").toString("base64"),
      expectedRevision: 1,
    };
    expect(
      (await handleReplaceMarkdownSkill(context(cookie, replacement, skill.id), deps)).status,
    ).toBe(200);
    expect(
      (await handleReplaceMarkdownSkill(context(cookie, replacement, skill.id), deps)).status,
    ).toBe(409);
    expect((await handleDeleteMarkdownSkill(context(cookie, {}, skill.id), deps)).status).toBe(400);
    expect(
      (await handleImportMarkdownSkill(context(cookie, { fileName: "x.md" }), deps)).status,
    ).toBe(400);
    expect((await handleReadMarkdownSkill(context(cookie, {}, skill.id, 9), deps)).status).toBe(
      404,
    );
    expect(
      (await handleDeleteMarkdownSkill(context(cookie, { expectedRevision: 2 }, skill.id), deps))
        .status,
    ).toBe(204);
    expect((await handleReadMarkdownSkill(context(cookie, {}, skill.id, 1), deps)).status).toBe(
      404,
    );
  });

  it("records a body-free lifecycle through the production Activity Log", async () => {
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "debug" }));
    const { deps, cookie } = fixture();
    await handleImportMarkdownSkill(context(cookie, UPLOAD), deps);
    await handleImportMarkdownSkill(context("", UPLOAD), deps);
    const events = sink.events.filter((entry) => entry.op === "skills.library.operation");
    expect(events.map((entry) => entry.extra?.phase)).toEqual([
      "started",
      "completed",
      "started",
      "rejected",
    ]);
    for (const event of events) {
      const persisted = expectActivityLogProof(
        "skills.library.operation.lifecycle",
        formatActivityLogProofLine(event),
      );
      expect(persisted.correlationId).toBe("skills-test");
    }
    const serialized = JSON.stringify(events);
    expect(serialized).not.toContain(BODY);
    expect(serialized).not.toContain(UPLOAD.contentBase64);
    expect(serialized).not.toContain(UPLOAD.fileName);
  });

  // F31: a refused template save named only "INVALID_REQUEST" plus English text, so the browser
  // could offer nothing but "reload". The body now carries a closed reason (and the line), and the
  // Activity Log the same closed reason, never the text.
  describe("a refused save names a closed reason", () => {
    const TEMPLATE = [
      "---",
      "keiko: jira-issue-template",
      "version: 1",
      "project: SYN",
      "issueType: Story",
      "activateOn: [create]",
      "---",
      "# Story",
      "## Acceptance criteria",
    ];
    const upload = (lines: readonly string[]): typeof UPLOAD => ({
      fileName: "template.md",
      contentBase64: Buffer.from(lines.join("\n")).toString("base64"),
    });

    it.each([
      ["front matter not at the top", ["", ...TEMPLATE], "template-marker-misplaced", undefined],
      [
        "an unknown key",
        [...TEMPLATE.slice(0, 6), "colour: red", ...TEMPLATE.slice(6)],
        "template-unknown-key",
        7,
      ],
      [
        "an unclosed front matter",
        TEMPLATE.slice(0, 6),
        "template-front-matter-unterminated",
        undefined,
      ],
      ["only whitespace", ["  ", ""], "text-empty", undefined],
    ] as const)("for %s", async (_name, lines, reason, line) => {
      const { deps, cookie } = fixture();
      const result = await handleImportMarkdownSkill(context(cookie, upload(lines)), deps);
      expect(result.status).toBe(400);
      expect(result.body).toMatchObject({
        error: {
          code: "INVALID_REQUEST",
          reason,
          ...(line === undefined ? {} : { line }),
        },
      });
      expect(deps.store.markdownSkills.list()).toEqual([]);
    });

    it("answers a stale revision as a plain conflict, without a reason", async () => {
      const { deps, cookie } = fixture();
      const skill = deps.store.markdownSkills.import(UPLOAD);
      const stale = { ...UPLOAD, expectedRevision: 7 };
      const result = await handleReplaceMarkdownSkill(context(cookie, stale, skill.id), deps);
      expect(result.status).toBe(409);
      expect(JSON.stringify(result.body)).not.toContain("reason");
    });

    // The registered operation lists the reasons literally; one the contract adds without being
    // added there would be refused by the writer and lose the evidence line.
    it.each(MARKDOWN_SKILL_REFUSAL_REASONS)(
      "logs the reason %s through the registered operation",
      (reason) => {
        const sink = createBufferedServerLogSink();
        setServerLogger(createServerLogger({ sink, level: "debug" }));
        logMarkdownSkillOperation("skills-test", "import", "rejected", 400, undefined, reason);
        const line = sink.events.find((entry) => entry.op === "skills.library.operation");
        expect(line?.extra).toMatchObject({ refusalReason: reason });
      },
    );

    it("records the closed reason, and no template text, on the rejected lifecycle line", async () => {
      const sink = createBufferedServerLogSink();
      setServerLogger(createServerLogger({ sink, level: "debug" }));
      const { deps, cookie } = fixture();
      await handleImportMarkdownSkill(context(cookie, upload(["", ...TEMPLATE])), deps);
      const events = sink.events.filter((entry) => entry.op === "skills.library.operation");
      expect(events.map((entry) => entry.extra?.phase)).toEqual(["started", "rejected"]);
      const rejected = events.find((entry) => entry.extra?.phase === "rejected");
      if (rejected === undefined) throw new Error("expected a rejected lifecycle line");
      expect(rejected.extra).toMatchObject({ refusalReason: "template-marker-misplaced" });
      const persisted = expectActivityLogProof(
        "skills.library.operation.lifecycle",
        formatActivityLogProofLine(rejected),
      );
      expect(persisted.correlationId).toBe("skills-test");
      expect(JSON.stringify(events)).not.toContain("Acceptance criteria");
    });
  });

  it("propagates unexpected storage faults for the server's correlated diagnostic boundary", async () => {
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "debug" }));
    const { deps, cookie } = fixture();
    vi.spyOn(deps.store.markdownSkills, "list").mockImplementation(() => {
      throw new Error("private storage detail");
    });
    await expect(handleListMarkdownSkills(context(cookie), deps)).rejects.toThrow(
      "private storage detail",
    );
    expect(
      sink.events.filter((event) => event.op === "skills.library.operation").at(-1)?.extra,
    ).toMatchObject({ phase: "failed", httpStatus: 500 });
    expect(JSON.stringify(sink.events)).not.toContain("private storage detail");
  });

  it("retains committed state and reports evidence loss when the log sink fails", async () => {
    vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const before = activityLogLossCounters()["logger-write-failed"];
    setServerLogger(
      createServerLogger({
        level: "debug",
        sink: {
          write(): void {
            throw new Error("Synthetic unavailable sink");
          },
        },
      }),
    );
    const { deps, cookie } = fixture();
    expect((await handleImportMarkdownSkill(context(cookie, UPLOAD), deps)).status).toBe(201);
    expect(deps.store.markdownSkills.list()).toHaveLength(1);
    expect(activityLogLossCounters()["logger-write-failed"]).toBeGreaterThan(before);
  });

  it("refuses malformed revision queries and over-limit mutation bodies", async () => {
    const { deps, cookie } = fixture();
    const skill = deps.store.markdownSkills.import(UPLOAD);
    const invalidQuery = context(cookie, {}, skill.id);
    invalidQuery.url.searchParams.set("revision", "1e2");
    expect((await handleReadMarkdownSkill(invalidQuery, deps)).status).toBe(400);
    for (const expectedRevision of [0, -1, 1.5, "1"]) {
      expect(
        (await handleDeleteMarkdownSkill(context(cookie, { expectedRevision }, skill.id), deps))
          .status,
      ).toBe(400);
    }
    const oversized = { expectedRevision: 1, extra: "x".repeat(200_000) };
    for (const handler of [
      handleImportMarkdownSkill,
      handleReplaceMarkdownSkill,
      handleDeleteMarkdownSkill,
    ]) {
      expect((await handler(context(cookie, oversized, skill.id), deps)).status).toBe(413);
    }
    expect(deps.store.markdownSkills.get(skill.id)).toEqual(skill);
  });
});
