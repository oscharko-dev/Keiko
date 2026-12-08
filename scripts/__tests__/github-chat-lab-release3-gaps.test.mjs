import { Buffer } from "node:buffer";
import { describe, expect, it } from "vitest";
import { labUploadApi } from "../testing/github-chat-lab/lab-api.mjs";
import { checkedLabEvidence } from "../testing/github-chat-lab/lab-evidence.mjs";
import {
  assetRowsMatch,
  attemptState,
  notesMatch,
  sha256,
  uploadsListed,
} from "../testing/github-chat-lab/release3-gap-checks.mjs";
import {
  inWindow,
  reviewOf,
  reviewerRows,
  standingAtMerge,
  windowBounds,
  windowExpectation,
  windowMismatch,
} from "../testing/github-chat-lab/release3-window.mjs";

const DIGEST = "sha256:" + "ab".repeat(32);

describe("release assets against GitHub's list", () => {
  const native = [
    { id: 7, name: "a.txt", size: 21, state: "uploaded", digest: DIGEST },
    { id: 8, name: "b.txt", size: 40, state: "uploaded" },
  ];
  const card = [
    { id: "7", name: "a.txt", byteCount: 21, digest: DIGEST },
    { id: "8", name: "b.txt", byteCount: 40 },
  ];

  it("matches rows by position, ID, name, size and digest", () => {
    expect(assetRowsMatch(card, native)).toBe(true);
    expect(assetRowsMatch([card[1], card[0]], native)).toBe(false);
    expect(assetRowsMatch([{ ...card[0], byteCount: 22 }, card[1]], native)).toBe(false);
    expect(assetRowsMatch([{ ...card[0], digest: undefined }, card[1]], native)).toBe(false);
    expect(assetRowsMatch(card.slice(0, 1), native)).toBe(false);
    expect(assetRowsMatch(undefined, native)).toBe(false);
  });

  it("requires every upload listed as uploaded with its exact size", () => {
    const uploads = [
      { name: "a.txt", text: "x".repeat(21) },
      { name: "b.txt", text: "y".repeat(40) },
    ];
    expect(uploadsListed(native, uploads)).toBe(true);
    expect(uploadsListed([{ ...native[0], state: "starter" }, native[1]], uploads)).toBe(false);
    expect(uploadsListed([{ ...native[0], size: 1 }, native[1]], uploads)).toBe(false);
    expect(uploadsListed(native.slice(0, 1), uploads)).toBe(false);
  });
});

describe("generated release notes against GitHub's own", () => {
  const native = { name: "Release", body: "## What's Changed\n* a\n" };
  const result = { items: [{ title: "Release", text: native.body }] };

  it("compares the name and the body's SHA-256 and keeps counts only", () => {
    const verdict = notesMatch(result, native);
    expect(verdict).toEqual({
      passed: true,
      extra: { notesByteCount: Buffer.byteLength(native.body), notesDigestEqual: true },
    });
    expect(JSON.stringify(verdict)).not.toContain("What's Changed");
    expect(sha256("a")).toMatch(/^[0-9a-f]{64}$/u);
  });

  it("fails on a different body or name, a cut text or a missing row", () => {
    expect(notesMatch({ items: [{ title: "Release", text: native.body + "x" }] }, native)).toBe(
      false,
    );
    expect(notesMatch({ items: [{ title: "Other", text: native.body }] }, native)).toBe(false);
    expect(notesMatch({ ...result, truncated: true }, native)).toBe(false);
    expect(notesMatch({ items: [] }, native)).toBe(false);
    expect(notesMatch(result, { name: "Release" })).toBe(false);
  });
});

describe("re-run attempt", () => {
  const before = { head: "a".repeat(40), attempt: 1 };

  it("tells unchanged, exactly one further, and everything else", () => {
    expect(attemptState({ head_sha: before.head, run_attempt: 1 }, before)).toBe("unchanged");
    expect(attemptState({ head_sha: before.head, run_attempt: 2 }, before)).toBe("advanced");
    expect(attemptState({ head_sha: before.head, run_attempt: 3 }, before)).toBe("invalid");
    expect(attemptState({ head_sha: "b".repeat(40), run_attempt: 2 }, before)).toBe("invalid");
    expect(attemptState(undefined, before)).toBe("invalid");
  });
});

describe("window audit rebuild", () => {
  const HEAD = "c".repeat(40);
  const OLD = "d".repeat(40);
  const review = (login, state, at, commit = HEAD) =>
    reviewOf({ user: { login }, state, submitted_at: at, commit_id: commit });
  const listed = (number, author, mergedAt, updatedAt) => ({
    number,
    author,
    mergedAt: mergedAt === undefined ? undefined : Date.parse(mergedAt),
    updatedAt: Date.parse(updatedAt),
    head: HEAD,
  });
  const MERGED = "2026-12-02T10:00:00Z";

  it("places a pull request by its basis within a UTC day", () => {
    const pull = listed(1, "x", MERGED, "2026-12-03T00:00:00Z");
    expect(windowBounds({ since: "2026-12-02", until: "2026-12-02" })).toEqual({
      since: Date.parse("2026-12-02T00:00:00Z"),
      until: Date.parse("2026-12-03T00:00:00Z") - 1,
    });
    const day = { since: "2026-12-02", until: "2026-12-02" };
    expect(inWindow(pull, { ...day, mergedOnly: true })).toBe(true);
    expect(inWindow(pull, { ...day, mergedOnly: false })).toBe(false);
    expect(
      inWindow(listed(2, "x", undefined, "2026-12-02T01:00:00Z"), { ...day, mergedOnly: true }),
    ).toBe(false);
    expect(() => windowBounds({ since: "2026-12-2" })).toThrow();
  });

  it("states how a merged pull request stood on the merged commit", () => {
    const at = Date.parse(MERGED);
    const approved = [review("r", "APPROVED", "2026-12-02T09:00:00Z")];
    expect(standingAtMerge(approved, HEAD, at)).toBe("approved");
    expect(standingAtMerge([review("r", "APPROVED", "2026-12-02T09:00:00Z", OLD)], HEAD, at)).toBe(
      "no-approval",
    );
    expect(standingAtMerge([review("r", "APPROVED", "2026-12-02T11:00:00Z")], HEAD, at)).toBe(
      "no-approval",
    );
    const blocked = [...approved, review("s", "CHANGES_REQUESTED", "2026-12-02T09:30:00Z", OLD)];
    expect(standingAtMerge(blocked, HEAD, at)).toBe("changes-requested");
    expect(
      standingAtMerge(
        [review("s", "DISMISSED", "2026-12-02T09:30:00Z", OLD), ...blocked],
        HEAD,
        at,
      ),
    ).toBe("changes-requested");
    expect(standingAtMerge(approved, undefined, at)).toBe("unverified");
    expect(
      standingAtMerge(
        [reviewOf({ user: { login: "r" }, state: "APPROVED", commit_id: HEAD })],
        HEAD,
        at,
      ),
    ).toBe("unverified");
  });

  it("counts each reviewer's last decision and leaves out the author and drafts", () => {
    const rows = reviewerRows(
      [
        review("r", "APPROVED", "2026-12-02T08:00:00Z"),
        review("r", "CHANGES_REQUESTED", "2026-12-02T09:00:00Z"),
        review("c", "COMMENTED", "2026-12-02T09:00:00Z"),
        review("d", "DISMISSED", "2026-12-02T09:00:00Z"),
        review("me", "APPROVED", "2026-12-02T09:00:00Z"),
        review("p", "PENDING", "2026-12-02T09:00:00Z"),
      ],
      "ME",
    );
    expect([...rows.keys()].sort()).toEqual(["c", "d", "r"]);
    expect(rows.get("r")).toMatchObject({ approved: 0, changesRequested: 1 });
    expect(rows.get("c")).toMatchObject({ commentedOnly: 1 });
    expect(rows.get("d")).toMatchObject({ dismissed: 1 });
  });

  it("accepts the product's result only when every count and row agrees", () => {
    const window = { since: "2026-12-02", until: "2026-12-02", mergedOnly: true };
    const expected = windowExpectation(
      [
        {
          listed: listed(1, "me", MERGED, MERGED),
          reviews: [review("r", "APPROVED", "2026-12-02T09:00:00Z")],
        },
        { listed: listed(2, "me", undefined, MERGED), reviews: [] },
      ],
      window,
    );
    const result = {
      pulls: [
        { number: 2, merged: false },
        { number: 1, merged: true, decision: "approved" },
      ],
      window: {
        ...window,
        dateBasis: { placedBy: "merged_at" },
        pulls: 2,
        merged: 1,
        notMerged: 1,
        decisions: { approved: 1, changesRequested: 0, noApproval: 0, unverified: 0 },
        reviewers: [
          {
            login: "r",
            pulls: 1,
            approved: 1,
            changesRequested: 0,
            dismissed: 0,
            commentedOnly: 0,
          },
        ],
        reviewersOmitted: 0,
        reviewsIncomplete: 0,
        reviewerUnknown: 0,
        complete: true,
      },
    };
    expect(windowMismatch(result, expected)).toBeUndefined();
    const mutate = (patch) => ({ ...result, window: { ...result.window, ...patch } });
    expect(windowMismatch(mutate({ complete: false }), expected)).toBe("audit-window-incomplete");
    expect(windowMismatch(mutate({ dateBasis: { placedBy: "updated_at" } }), expected)).toBe(
      "audit-window-basis-mismatch",
    );
    expect(windowMismatch(mutate({ until: "2026-12-03" }), expected)).toBe(
      "audit-window-echo-mismatch",
    );
    expect(windowMismatch(mutate({ notMerged: 0 }), expected)).toBe("audit-window-count-mismatch");
    expect(
      windowMismatch(
        mutate({ decisions: { approved: 0, changesRequested: 0, noApproval: 1, unverified: 0 } }),
        expected,
      ),
    ).toBe("audit-window-decision-mismatch");
    expect(windowMismatch(mutate({ reviewers: [] }), expected)).toBe(
      "audit-window-reviewer-mismatch",
    );
    expect(
      windowMismatch(
        {
          ...result,
          pulls: [{ number: 1, merged: true, decision: "no-approval" }, result.pulls[0]],
        },
        expected,
      ),
    ).toBe("audit-window-row-mismatch");
  });
});

describe("asset upload transport", () => {
  const route = "/repos/o/r/releases/12/assets";

  it("sends one small text body to the fixed upload origin and refuses redirects", async () => {
    const seen = [];
    const fetchImpl = async (url, init) => {
      seen.push({ url: url.toString(), init });
      return new globalThis.Response('{"id":1}', { status: 201 });
    };
    const response = await labUploadApi("token-value", { fetchImpl })(route, "a.txt", "hello\n");
    expect(response.status).toBe(201);
    expect(seen[0].url).toBe("https://uploads.github.com/repos/o/r/releases/12/assets?name=a.txt");
    expect(seen[0].init).toMatchObject({ method: "POST", redirect: "manual", body: "hello\n" });
    const redirected = async () => new globalThis.Response(null, { status: 302 });
    await expect(
      labUploadApi("t", { fetchImpl: redirected })(route, "a.txt", "x"),
    ).rejects.toMatchObject({
      message: expect.stringContaining("github-redirect-refused"),
    });
  });

  it("refuses a route, name or body outside the closed grammar", async () => {
    const upload = labUploadApi("t", { fetchImpl: async () => new globalThis.Response("{}") });
    for (const args of [
      ["//evil/releases/1/assets", "a.txt", "x"],
      ["/repos/o/r/releases/1/assets/../x", "a.txt", "x"],
      [route, "../a.txt", "x"],
      [route, "a.txt", "x".repeat(5000)],
    ])
      await expect(upload(...args)).rejects.toBeDefined();
  });
});

describe("receipt fields of the gap groups", () => {
  it("accepts counts and the digest-equality flag and still refuses text", () => {
    const row = {
      fixture: "release-notes",
      tool: "github.release-notes",
      state: "governed-assist",
      passed: true,
      persisted: true,
      notesByteCount: 12,
      notesDigestEqual: true,
      runAttemptBefore: 1,
      runAttemptAfter: 2,
      assetCount: 2,
      windowPullCount: 3,
      windowMergedCount: 1,
      windowReviewerCount: 1,
    };
    expect(() => checkedLabEvidence({ cases: [row] })).not.toThrow();
    expect(() => checkedLabEvidence({ cases: [{ ...row, notesBody: "text" }] })).toThrow();
    expect(() => checkedLabEvidence({ cases: [{ ...row, notesByteCount: "12" }] })).toThrow();
  });
});
