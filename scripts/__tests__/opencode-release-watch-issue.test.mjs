import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";
import { parse } from "yaml";

import {
  WATCH_AUTHOR,
  WATCH_MARKER,
  close,
  main,
  ownedWatchIssueNumber,
  upsert,
} from "../opencode-release-watch-issue.mjs";

const roots = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function issue(number, overrides = {}) {
  return {
    number,
    state: "open",
    user: { login: WATCH_AUTHOR },
    body: `${WATCH_MARKER}\nOpenCode 9.9.9 is published upstream.`,
    ...overrides,
  };
}

// A fake REST API: listing pages of open issues, recording every write.
function fakeApi(pages) {
  const writes = [];
  const api = async (method, path, body) => {
    if (method === "GET") {
      const page = Number(new globalThis.URL(path, "https://x/").searchParams.get("page"));
      return pages[page - 1] ?? [];
    }
    writes.push({ method, path, body });
    return method === "POST" && path === "issues" ? { number: 77 } : {};
  };
  return { api, writes };
}

describe("opencode-release-watch-issue", () => {
  it("keeps the issue-write queue separate from every report-only ref", () => {
    const workflow = parse(
      readFileSync(
        new globalThis.URL("../../.github/workflows/opencode-release-watch.yml", import.meta.url),
        "utf8",
      ),
    );
    expect(workflow.concurrency).toBeUndefined();
    expect(workflow.jobs.classify.permissions).toEqual({});
    const refStep = workflow.jobs.classify.steps[0];
    expect(refStep).toMatchObject({
      shell: "node {0}",
      env: { DEFAULT_BRANCH: "${{ github.event.repository.default_branch }}" },
    });
    expect(workflow.jobs.report.concurrency).toEqual({
      group: "opencode-release-watch-report-${{ needs.classify.outputs.ref-key }}",
      "cancel-in-progress": false,
    });
    expect(workflow.jobs.publish).toMatchObject({
      needs: ["classify", "report"],
      if: "needs.classify.outputs.publish == 'true'",
      concurrency: { group: "opencode-release-watch-publish", "cancel-in-progress": false },
      permissions: { issues: "write" },
    });

    const root = mkdtempSync(join(tmpdir(), "keiko-watch-ref-"));
    roots.push(root);
    const output = join(root, "github-output");
    const classify = (event, ref, defaultBranch = "dev") => {
      writeFileSync(output, "");
      execFileSync(process.execPath, ["-e", refStep.run], {
        env: {
          ...process.env,
          GITHUB_REF: ref,
          GITHUB_EVENT_NAME: event,
          DEFAULT_BRANCH: defaultBranch,
          GITHUB_OUTPUT: output,
        },
      });
      return Object.fromEntries(
        readFileSync(output, "utf8")
          .trim()
          .split("\n")
          .map((line) => line.split("=")),
      );
    };
    const defaultDispatch = classify("workflow_dispatch", "refs/heads/dev");
    const scheduled = classify("schedule", "refs/heads/dev", "");
    const caseDistinct = classify("workflow_dispatch", "refs/heads/Dev");
    const alternate = classify("workflow_dispatch", "refs/heads/feature/dev");
    const tag = classify("workflow_dispatch", "refs/tags/dev");
    const unknownDefault = classify("workflow_dispatch", "refs/heads/dev", "");

    expect(defaultDispatch).toEqual({
      publish: "true",
      "ref-key": expect.stringMatching(/^[0-9a-f]{64}$/u),
    });
    expect(scheduled).toEqual(defaultDispatch);
    for (const result of [caseDistinct, alternate, tag, unknownDefault]) {
      expect(result.publish).toBe("false");
    }
    expect(
      new Set([defaultDispatch, caseDistinct, alternate, tag].map((result) => result["ref-key"]))
        .size,
    ).toBe(4);
  });

  it("edits only the issue the workflow owns, never one that merely mentions the marker", async () => {
    const { api, writes } = fakeApi([
      [
        issue(1, { user: { login: "someone" } }),
        issue(2, { body: `A note quoting ${WATCH_MARKER}` }),
        issue(3, { pull_request: {} }),
        issue(4),
      ],
    ]);
    expect(await upsert(api, { title: "t", body: `${WATCH_MARKER}\nb` })).toEqual({
      action: "updated",
      number: 4,
    });
    expect(writes).toEqual([
      { method: "PATCH", path: "issues/4", body: { title: "t", body: `${WATCH_MARKER}\nb` } },
    ]);
  });

  it("still owns its issue after a web edit turned the body's line ends into CRLF", async () => {
    const { api, writes } = fakeApi([[issue(4, { body: `${WATCH_MARKER}\r\nedited` })]]);
    expect(await upsert(api, { title: "t", body: `${WATCH_MARKER}\nb` })).toEqual({
      action: "updated",
      number: 4,
    });
    expect(writes).toHaveLength(1);
  });

  it("files the issue when the workflow owns none", async () => {
    const { api, writes } = fakeApi([[issue(1, { user: { login: "someone" } })]]);
    expect(await upsert(api, { title: "t", body: `${WATCH_MARKER}\nb` })).toEqual({
      action: "created",
      number: 77,
    });
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({ method: "POST", path: "issues" });
  });

  it("fails on ambiguity and writes nothing", async () => {
    const { api, writes } = fakeApi([[issue(4), issue(5)]]);
    await expect(upsert(api, { title: "t", body: `${WATCH_MARKER}\nb` })).rejects.toThrow(
      /2 open issues/u,
    );
    await expect(close(api, { comment: "c" })).rejects.toThrow(/2 open issues/u);
    expect(writes).toEqual([]);
  });

  it("finds the owned issue on a later page and fails on an unbounded listing", async () => {
    const filler = Array.from({ length: 100 }, (_, index) =>
      issue(1000 + index, { user: { login: "someone" } }),
    );
    expect(await ownedWatchIssueNumber(fakeApi([filler, [issue(9)]]).api)).toBe(9);
    const endless = fakeApi(Array.from({ length: 21 }, () => filler)).api;
    await expect(ownedWatchIssueNumber(endless)).rejects.toThrow(/longer than the watch reads/u);
    const broken = async () => ({ message: "not a list" });
    await expect(ownedWatchIssueNumber(broken)).rejects.toThrow(/did not answer with a list/u);
  });

  it("closes the owned issue with a comment, and nothing when none is open", async () => {
    const owned = fakeApi([[issue(4)]]);
    expect(await close(owned.api, { comment: "done" })).toEqual({ action: "closed", number: 4 });
    expect(owned.writes).toEqual([
      { method: "POST", path: "issues/4/comments", body: { body: "done" } },
      {
        method: "PATCH",
        path: "issues/4",
        body: { state: "closed", state_reason: "completed" },
      },
    ]);
    const none = fakeApi([[]]);
    expect(await close(none.api, { comment: "done" })).toEqual({ action: "none" });
    expect(none.writes).toEqual([]);
  });

  it("refuses a body that does not start with the marker", async () => {
    const { api, writes } = fakeApi([[]]);
    await expect(upsert(api, { title: "t", body: "no marker" })).rejects.toThrow(/marker/u);
    expect(writes).toEqual([]);
  });

  it("runs from the command line", async () => {
    const root = mkdtempSync(join(tmpdir(), "keiko-watch-"));
    roots.push(root);
    const bodyFile = join(root, "body.md");
    writeFileSync(bodyFile, `${WATCH_MARKER}\nbody`);
    const printed = [];
    const { api } = fakeApi([[issue(4)]]);
    const print = (line) => printed.push(line);
    expect(await main(["upsert", "--title", "t", "--body-file", bodyFile], api, print)).toBe(0);
    expect(await main(["close", "--comment", "c"], api, print)).toBe(0);
    expect(await main(["publish"], api, print)).toBe(2);
    expect(printed.slice(0, 2)).toEqual(["updated #4", "closed #4"]);
  });
});
