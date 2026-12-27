import { describe, expect, it } from "vitest";
import {
  assertFiles,
  assertLimit,
  assertPaths,
} from "../../../../scripts/testing/release-lab/editor/proof.mjs";
import { holdRepositoryRegistration } from "../../../../scripts/testing/release-lab/editor/manual.mjs";

describe("installed Editor review evidence", () => {
  const clean = { "closed.txt": "saved", "open.txt": "unchanged" };
  const names = Object.keys(clean);
  it("accepts unordered evidence for a non-empty, exactly reviewed write set", () => {
    expect(() => {
      assertFiles(clean, { "open.txt": "unchanged", "closed.txt": "saved" });
    }).not.toThrow();
    expect(() => {
      assertLimit({ status: 200, paths: [...names].reverse() }, 200, names);
    }).not.toThrow();
    expect(() => {
      assertLimit({ status: 400, code: "INVALID_REQUEST" }, 400, []);
    }).not.toThrow();
  });
  it("requires the saved bytes and no implicit dirty save, unreviewed addition or missing file", () => {
    for (const observed of [
      { ...clean, "closed.txt": "stale" },
      { ...clean, "open.txt": "saved" },
      { ...clean, "third.txt": "saved" },
      { "open.txt": "unchanged" },
    ])
      expect(() => {
        assertFiles(clean, observed);
      }).toThrow("reviewed-file-changed");
    expect(() => {
      assertFiles({}, {});
    }).toThrow("reviewed-file-changed");
  });
  it("rejects duplicated, empty, missing and out-of-scope preview targets", () => {
    for (const paths of [
      [],
      ["open.txt"],
      ["open.txt", "open.txt"],
      ["peer/closed.txt", "open.txt"],
    ])
      expect(() => {
        assertLimit({ status: 200, paths }, 200, names);
      }).toThrow("reviewed-set-changed");
    expect(() => {
      assertLimit({ status: 200 }, 200, names);
    }).toThrow("reviewed-set-changed");
    expect(() => {
      assertPaths([], []);
    }).toThrow("reviewed-set-changed");
    expect(() => {
      assertPaths(["a", "a"], ["a", "a"]);
    }).toThrow("reviewed-set-changed");
  });
  it("cannot pass if rejection was unrelated or the server wrongly accepted a request", () => {
    for (const status of [200, 401, 404, 413, 500]) {
      expect(() => {
        assertLimit({ status, code: "INVALID_REQUEST" }, 400, []);
      }).toThrow("editor-boundary-status");
    }
    expect(() => {
      assertLimit({ status: 400, code: "UNAVAILABLE" }, 400, []);
    }).toThrow("editor-unrelated-error");
    expect(() => {
      assertLimit({ status: 400, code: "INVALID_REQUEST" }, 200, names);
    }).toThrow("editor-boundary-status");
  });
});

it("keeps the abort failure beside the failure that caused the abort", async () => {
  type Handler = (route: object) => Promise<void>;
  let handler: Handler | undefined;
  const page = {
    route: (_address: string, installed: Handler): Promise<void> => {
      handler = installed;
      return Promise.resolve();
    },
  };
  const attempt: { release: { promise: Promise<void> }; error?: Error } = {
    release: { promise: Promise.resolve() },
  };
  const attempts = new Map([["repository", attempt]]);
  await holdRepositoryRegistration({ page, baseURL: "http://lab.invalid" }, attempts).install();
  const [fetchFailure, abortFailure] = [new Error("fetch-failed"), new Error("abort-failed")];
  const request = {
    method: (): string => "POST",
    postDataJSON: (): { path: string } => ({ path: "repository" }),
  };
  await handler?.({
    request: (): typeof request => request,
    fetch: () => Promise.reject(fetchFailure),
    abort: () => Promise.reject(abortFailure),
  });
  expect(attempt.error).toMatchObject({ cause: fetchFailure, errors: [abortFailure] });
});
