import { describe, expect, it, vi } from "vitest";

import {
  applyReleaseCandidatePlan,
  PORTABLE_BUILD_OWNERS,
  planReleaseCandidate,
  releaseCandidateMain,
  releaseCandidatePlan,
  releaseOwners,
  remoteTagCommit,
  reserveStableNpmPublication,
  runReleaseCandidate,
} from "../lib/release-candidate.mjs";

// ADR-0177 D8. On 2026-09-14 the v1.0.0 tag was cut by hand while dev CI was still running, and every
// target failed its required-check wait one minute before ci turned green. The candidate workflow now
// points the tag at the exact dev head and the stable build waits for that head's required checks.

const REPO = "oscharko-dev/Keiko";
const CANDIDATE = "a".repeat(40);
const OLDER = "b".repeat(40);
const TAG = "v1.0.1";
const READY = {
  ready: true,
  releaseTag: TAG,
  reason: `${TAG} is approved for every portable target`,
};
const ROOT_PACKAGE = { name: "@oscharko-dev/keiko", version: "1.0.1" };
const OWNERS = releaseOwners('["oscharko"]');

function ok(value) {
  return { status: 0, stdout: JSON.stringify(value), stderr: "" };
}

const NOT_FOUND = { status: 1, stdout: "", stderr: "gh: Not Found (HTTP 404)" };
const SERVER_ERROR = { status: 1, stdout: "", stderr: "gh: Server Error (HTTP 502)" };

function fakeGithub(overrides = {}) {
  const routes = {
    [`repos/${REPO}/git/ref/heads/dev`]: ok({ object: { sha: CANDIDATE, type: "commit" } }),
    [`repos/${REPO}/git/ref/tags/${TAG}`]: NOT_FOUND,
    [`repos/${REPO}/releases/tags/${TAG}`]: NOT_FOUND,
    [`repos/${REPO}/actions/workflows/release.yml/runs?event=workflow_dispatch&per_page=100&page=1`]:
      ok({
        workflow_runs: [],
      }),
    ...overrides,
  };
  const calls = [];
  const runGh = (args) => {
    calls.push(args);
    const path = args.at(-1);
    const route = routes[path];
    if (typeof route === "function") return route();
    if (route !== undefined) return route;
    throw new Error(`unexpected gh call: ${args.join(" ")}`);
  };
  return { calls, runGh };
}

const NPM_MISSING = () => ({ status: 1, stdout: "", stderr: "npm error code E404" });

function plan(overrides) {
  return releaseCandidatePlan({
    candidateSha: CANDIDATE,
    devHeadSha: CANDIDATE,
    publishRunActive: false,
    published: false,
    readiness: READY,
    remoteTagSha: undefined,
    ...overrides,
  });
}

describe("releaseCandidatePlan", () => {
  it("creates the tag for an approved, unpublished version whose dev head is green", () => {
    expect(plan({})).toStrictEqual({
      action: "create",
      portableBuild: PORTABLE_BUILD_OWNERS.STABLE_TAG,
      tag: TAG,
      reason: `${TAG} does not exist yet`,
    });
  });

  it("moves an unpublished tag to the newer green dev head", () => {
    expect(plan({ remoteTagSha: OLDER }).action).toBe("move");
  });

  it("keeps a tag that already points at the candidate", () => {
    expect(plan({ remoteTagSha: CANDIDATE }).action).toBe("keep");
  });

  it("leaves a tag an owner's release request holds, and builds nothing for the newer head", () => {
    // ADR-0177 D9: an agent merge after the owner pressed the release button must not move the tag
    // away from the commit the owner authorized; the newer head belongs to the next release.
    expect(plan({ ownerRequestHeld: true, remoteTagSha: OLDER })).toStrictEqual({
      action: "skip",
      portableBuild: PORTABLE_BUILD_OWNERS.NONE,
      tag: TAG,
      reason: `a release owner requested ${TAG} at ${OLDER}, so the tag stays there`,
    });
  });

  it("keeps a held tag that already points at the candidate", () => {
    expect(plan({ ownerRequestHeld: true, remoteTagSha: CANDIDATE }).action).toBe("keep");
  });

  it.each([
    [
      "an unapproved version",
      { readiness: { ready: false, releaseTag: TAG, reason: "not approved" } },
    ],
    ["a candidate dev has moved past", { devHeadSha: OLDER }],
    ["a published version", { published: true, remoteTagSha: OLDER }],
    ["a tag whose publish is open", { publishRunActive: true, remoteTagSha: OLDER }],
  ])("skips %s", (_label, overrides) => {
    expect(plan(overrides).action).toBe("skip");
  });

  it("assigns exactly one portable build owner for every candidate state", () => {
    expect(plan({}).portableBuild).toBe(PORTABLE_BUILD_OWNERS.STABLE_TAG);
    expect(plan({ remoteTagSha: CANDIDATE }).portableBuild).toBe(PORTABLE_BUILD_OWNERS.STABLE_TAG);
    expect(plan({ published: true }).portableBuild).toBe(PORTABLE_BUILD_OWNERS.DEV_REHEARSAL);
    expect(plan({ devHeadSha: OLDER }).portableBuild).toBe(PORTABLE_BUILD_OWNERS.NONE);
    expect(plan({ publishRunActive: true, remoteTagSha: OLDER }).portableBuild).toBe(
      PORTABLE_BUILD_OWNERS.NONE,
    );
  });

  it.each([
    ["already published", { published: true }],
    ["tag absent", { remoteTagSha: undefined }],
    ["tag at candidate", { remoteTagSha: CANDIDATE }],
    ["tag at an older commit", { remoteTagSha: OLDER }],
  ])("gives an active publish sole build ownership when the version is %s", (_label, state) => {
    expect(plan({ ...state, publishRunActive: true })).toMatchObject({
      action: "skip",
      portableBuild: PORTABLE_BUILD_OWNERS.NONE,
      reason: expect.stringContaining("no second portable build"),
    });
  });

  it.each([
    ["candidate", { candidateSha: "HEAD" }],
    ["dev head", { devHeadSha: undefined }],
    ["release tag commit", { remoteTagSha: "abc" }],
  ])("refuses a malformed %s", (_label, overrides) => {
    expect(() => plan(overrides)).toThrow("is not a full commit SHA");
  });
});

describe("remoteTagCommit", () => {
  it("peels an annotated tag to its commit", () => {
    const { runGh } = fakeGithub({
      [`repos/${REPO}/git/ref/tags/${TAG}`]: ok({ object: { sha: "c".repeat(40), type: "tag" } }),
      [`repos/${REPO}/git/tags/${"c".repeat(40)}`]: ok({ object: { sha: OLDER, type: "commit" } }),
    });
    expect(remoteTagCommit(runGh, REPO, TAG)).toBe(OLDER);
  });

  it.each([
    [
      "a ref that points at a tree",
      ok({ object: { sha: OLDER, type: "tree" } }),
      "points at a tree",
    ],
    ["an unreadable ref", SERVER_ERROR, "could not be read"],
    [
      "a ref whose body is not JSON",
      { status: 0, stdout: "<html>", stderr: "" },
      "could not be read",
    ],
  ])("refuses %s", (_label, response, message) => {
    const { runGh } = fakeGithub({ [`repos/${REPO}/git/ref/tags/${TAG}`]: response });
    expect(() => remoteTagCommit(runGh, REPO, TAG)).toThrow(message);
  });

  it("refuses an annotated tag that does not point at a commit", () => {
    const { runGh } = fakeGithub({
      [`repos/${REPO}/git/ref/tags/${TAG}`]: ok({ object: { sha: "c".repeat(40), type: "tag" } }),
      [`repos/${REPO}/git/tags/${"c".repeat(40)}`]: ok({ object: { sha: OLDER, type: "tag" } }),
    });
    expect(() => remoteTagCommit(runGh, REPO, TAG)).toThrow("does not point at a commit");
  });
});

describe("planReleaseCandidate", () => {
  function gather(github, runNpm = NPM_MISSING, readiness = READY, withAllowlist = true) {
    return planReleaseCandidate({
      candidateSha: CANDIDATE,
      owners: withAllowlist ? OWNERS : undefined,
      readiness,
      repository: REPO,
      rootPackage: ROOT_PACKAGE,
      runGh: github.runGh,
      runNpm,
    });
  }

  it("reads only the dev head for a version that is not approved", () => {
    const github = fakeGithub();
    let npmCalls = 0;
    const result = gather(
      github,
      () => {
        npmCalls += 1;
        return NPM_MISSING();
      },
      { ready: false, releaseTag: TAG, reason: "not approved" },
    );

    expect(result.action).toBe("skip");
    expect(github.calls).toStrictEqual([["api", `repos/${REPO}/git/ref/heads/dev`]]);
    expect(npmCalls).toBe(0);
  });

  it("creates when npm, GitHub and the tag know nothing of the version", () => {
    expect(gather(fakeGithub()).action).toBe("create");
  });

  it("treats a version npm already carries as published", () => {
    const published = () => ({ status: 0, stdout: '"1.0.1"\n', stderr: "" });
    expect(gather(fakeGithub(), published).reason).toContain("already published");
  });

  // Exit 0 with anything but the version was read as "not published" until #4931.
  it.each([
    ["no output", { status: 0, stdout: "", stderr: "" }],
    ["another version", { status: 0, stdout: '"1.0.2"\n', stderr: "" }],
    ["a login page", { status: 0, stdout: "<html>", stderr: "" }],
    ["a not-found code of a lookup that succeeded", { status: 0, stdout: "", stderr: "E404" }],
    ["an outage", { status: 1, stdout: "", stderr: "npm error code ECONNRESET" }],
    ["a stopped lookup", { status: null, stdout: "", stderr: "E404" }],
    ["a failed start", { status: null, error: new Error("ENOENT") }],
  ])("decides nothing when npm answers with %s", (_label, answer) => {
    expect(() => gather(fakeGithub(), () => answer)).toThrow("npm could not say whether");
  });

  it("treats a version with a GitHub release as published", () => {
    const github = fakeGithub({ [`repos/${REPO}/releases/tags/${TAG}`]: ok({ id: 1 }) });
    expect(gather(github).reason).toContain("already published");
  });

  it.each(["waiting", "requested", "pending", "queued", "in_progress"])(
    "does not move a tag while a publish of it is %s",
    (status) => {
      // "waiting" is the npm-publish approval gate: moving the tag there would let an approval given
      // for one commit publish another (review finding on #3488).
      const github = fakeGithub({
        [`repos/${REPO}/git/ref/tags/${TAG}`]: ok({ object: { sha: OLDER, type: "commit" } }),
        [`repos/${REPO}/actions/workflows/release.yml/runs?event=workflow_dispatch&per_page=100&page=1`]:
          ok({
            workflow_runs: [
              { head_branch: "v1.0.0", status: "in_progress" },
              { head_branch: TAG, status },
            ],
          }),
      });
      expect(gather(github)).toMatchObject({ action: "skip" });
      expect(gather(github).reason).toContain(`a publish of ${TAG} is open`);
    },
  );

  it("moves a tag whose publish runs have all completed, or belong to another tag", () => {
    const github = fakeGithub({
      [`repos/${REPO}/git/ref/tags/${TAG}`]: ok({ object: { sha: OLDER, type: "commit" } }),
      [`repos/${REPO}/actions/workflows/release.yml/runs?event=workflow_dispatch&per_page=100&page=1`]:
        ok({
          workflow_runs: [
            { head_branch: TAG, status: "completed" },
            { head_branch: "v1.0.0", status: "waiting" },
          ],
        }),
    });
    expect(gather(github).action).toBe("move");
  });

  const RUNS_PATH = `repos/${REPO}/actions/workflows/release.yml/runs?event=workflow_dispatch&per_page=100&page=1`;
  const human = { login: "oscharko", type: "User" };
  const request = (overrides) => ({
    event: "workflow_dispatch",
    head_branch: "dev",
    head_sha: OLDER,
    status: "completed",
    conclusion: "success",
    triggering_actor: human,
    ...overrides,
  });
  const tagAtOlder = ok({ object: { sha: OLDER, type: "commit" } });

  it.each([
    ["a successful request", request({})],
    ["a request that is still running", request({ status: "in_progress", conclusion: null })],
  ])("does not move a tag %s holds at its commit", (_label, run) => {
    const github = fakeGithub({
      [`repos/${REPO}/git/ref/tags/${TAG}`]: tagAtOlder,
      [RUNS_PATH]: ok({ workflow_runs: [run] }),
    });
    expect(gather(github)).toMatchObject({
      action: "skip",
      portableBuild: PORTABLE_BUILD_OWNERS.NONE,
      reason: `a release owner requested ${TAG} at ${OLDER}, so the tag stays there`,
    });
  });

  it.each([
    ["a failed request", request({ conclusion: "failure" })],
    ["a request no owner could make (every job skipped)", request({ conclusion: "skipped" })],
    [
      "a running request of an account outside the allowlist",
      request({
        status: "in_progress",
        conclusion: null,
        triggering_actor: { login: "contributor" },
      }),
    ],
    [
      "a successful run of an account outside the allowlist",
      request({ triggering_actor: { login: "contributor" } }),
    ],
    ["a request for another commit", request({ head_sha: "c".repeat(40) })],
    ["a bot dispatch on dev", request({ triggering_actor: { login: "github-actions[bot]" } })],
    ["a dispatch without an actor", request({ triggering_actor: undefined })],
    ["a publish run on the tag", request({ head_branch: TAG })],
    ["a push run on dev", request({ event: "push" })],
  ])("moves the tag past %s", (_label, run) => {
    const github = fakeGithub({
      [`repos/${REPO}/git/ref/tags/${TAG}`]: tagAtOlder,
      [RUNS_PATH]: ok({ workflow_runs: [run] }),
    });
    expect(gather(github).action).toBe("move");
  });

  it("computes no hold without an allowlist, as the dev rehearsal's readiness runs it", () => {
    // The readiness job reads no repository variable (release-portable-assets-workflow.test.mjs pins
    // that). Held or moved, the commit gets no dev rehearsal, so the answer it needs is the same.
    const github = fakeGithub({
      [`repos/${REPO}/git/ref/tags/${TAG}`]: tagAtOlder,
      [RUNS_PATH]: ok({ workflow_runs: [request({})] }),
    });
    const withoutAllowlist = gather(github, NPM_MISSING, READY, false);
    expect(withoutAllowlist.action).toBe("move");
    expect(withoutAllowlist.portableBuild).not.toBe(PORTABLE_BUILD_OWNERS.DEV_REHEARSAL);
    expect(gather(github).portableBuild).not.toBe(PORTABLE_BUILD_OWNERS.DEV_REHEARSAL);
  });

  it("creates a missing tag even when a request run carries no commit", () => {
    const github = fakeGithub({
      [RUNS_PATH]: ok({ workflow_runs: [request({ head_sha: undefined })] }),
    });
    expect(gather(github).action).toBe("create");
  });

  describe("for the release button", () => {
    function press(github) {
      return planReleaseCandidate({
        candidateSha: CANDIDATE,
        readiness: READY,
        repository: REPO,
        request: true,
        rootPackage: ROOT_PACKAGE,
        runGh: github.runGh,
        runNpm: NPM_MISSING,
      });
    }

    it("binds the pressed commit without reading the dev head, even after dev moved on", () => {
      const github = fakeGithub({
        [`repos/${REPO}/git/ref/heads/dev`]: ok({ object: { sha: OLDER, type: "commit" } }),
      });
      expect(press(github).action).toBe("create");
      expect(github.calls).not.toContainEqual(["api", `repos/${REPO}/git/ref/heads/dev`]);
    });

    it("moves a tag an older request holds: the newest press wins", () => {
      const github = fakeGithub({
        [`repos/${REPO}/git/ref/tags/${TAG}`]: tagAtOlder,
        [RUNS_PATH]: ok({ workflow_runs: [request({})] }),
      });
      expect(press(github).action).toBe("move");
    });

    it("still refuses to move a tag whose publish is open", () => {
      const github = fakeGithub({
        [`repos/${REPO}/git/ref/tags/${TAG}`]: tagAtOlder,
        [RUNS_PATH]: ok({ workflow_runs: [{ head_branch: TAG, status: "in_progress" }] }),
      });
      expect(press(github)).toMatchObject({ action: "skip" });
    });
  });

  it.each([
    [
      "the dev head",
      { [`repos/${REPO}/git/ref/heads/dev`]: SERVER_ERROR },
      "the dev head could not be read",
    ],
    ["the release", { [`repos/${REPO}/releases/tags/${TAG}`]: SERVER_ERROR }, "GitHub release"],
    [
      "the release runs",
      {
        [`repos/${REPO}/actions/workflows/release.yml/runs?event=workflow_dispatch&per_page=100&page=1`]:
          ok({}),
      },
      "release workflow runs are malformed",
    ],
  ])("fails closed when %s cannot be read", (_label, overrides, message) => {
    expect(() => gather(fakeGithub(overrides))).toThrow(message);
  });

  it("fails closed when npm cannot answer", () => {
    const broken = () => ({ status: 1, stdout: "", stderr: "npm error code ETIMEDOUT" });
    expect(() => gather(fakeGithub(), broken)).toThrow("npm could not say");
  });
});

describe("applyReleaseCandidatePlan", () => {
  function apply(action, { respondToTag, tagRead = NOT_FOUND, tagRefOid } = {}) {
    const effectiveOid = tagRefOid ?? (action === "move" ? OLDER : undefined);
    const tagRef = `refs/tags/${TAG}`;
    const calls = [];
    const publication = fakePublicationRefs((args) => {
      calls.push(args);
      return tagRead;
    }, respondToTag);
    if (effectiveOid !== undefined) publication.refs.set(tagRef, effectiveOid);
    const reservation = reserveStableNpmPublication({
      runGh: publication.runGh,
      repository: REPO,
      tag: TAG,
      commit: CANDIDATE,
      updatesLatest: false,
    });
    try {
      const result = applyReleaseCandidatePlan({
        candidateSha: CANDIDATE,
        plan: { action, tag: TAG, reason: "test" },
        repository: REPO,
        runGhWithTagToken: publication.runGh,
        reservation,
        tagRefOid: effectiveOid,
      });
      const writes = publication.transactions.filter((entries) =>
        entries.some(({ name }) => name === tagRef),
      );
      return { result, writes, calls, holder: reservation.holder };
    } finally {
      reservation.release();
    }
  }

  it("creates the exact tag with the current holder and accepts the atomic acknowledgement without asking a replica", () => {
    const { result, writes, calls, holder } = apply("create");
    expect(result).toBe("written");
    expect(calls).toEqual([]);
    expect(writes).toStrictEqual([
      [
        { name: holder, beforeOid: CANDIDATE, afterOid: CANDIDATE, force: false },
        {
          name: `${PUBLICATION_PREFIX}tags/${TAG}`,
          beforeOid: CANDIDATE,
          afterOid: CANDIDATE,
          force: false,
        },
        { name: `refs/tags/${TAG}`, beforeOid: ABSENT_REF, afterOid: CANDIDATE, force: false },
      ],
    ]);
  });

  it("moves only the exact old tag object with the still-current holder", () => {
    const annotatedObject = "d".repeat(40);
    const { writes, holder } = apply("move", { tagRefOid: annotatedObject });
    expect(writes).toStrictEqual([
      [
        { name: holder, beforeOid: CANDIDATE, afterOid: CANDIDATE, force: false },
        {
          name: `${PUBLICATION_PREFIX}tags/${TAG}`,
          beforeOid: CANDIDATE,
          afterOid: CANDIDATE,
          force: false,
        },
        { name: `refs/tags/${TAG}`, beforeOid: annotatedObject, afterOid: CANDIDATE, force: true },
      ],
    ]);
  });

  it.each(["skip", "keep"])("writes no tag for %s", (action) => {
    expect(apply(action)).toMatchObject({ result: "not-written", writes: [], calls: [] });
  });

  it("fails a create plan paired with an existing tag object", () => {
    expect(() => apply("create", { tagRefOid: OLDER })).toThrow(
      "missing its exact previous ref state",
    );
  });

  it.each(["create", "move"])(
    "accepts a refused %s when exact readback already points at the candidate",
    (action) => {
      const { calls, result } = apply(action, {
        respondToTag: () => SERVER_ERROR,
        tagRead: ok({ object: { sha: CANDIDATE, type: "commit" } }),
      });
      expect(result).toBe("already-current");
      expect(calls).toEqual([["api", `repos/${REPO}/git/ref/tags/${TAG}`]]);
    },
  );

  it("fails a refused create when the tag points at another commit", () => {
    expect(() =>
      apply("create", {
        respondToTag: () => SERVER_ERROR,
        tagRead: ok({ object: { sha: OLDER, type: "commit" } }),
      }),
    ).toThrow(`could not be written (create); it points at ${OLDER}, not ${CANDIDATE}`);
  });

  it.each([
    ["missing", NOT_FOUND],
    ["unreadable", SERVER_ERROR],
  ])("fails a refused create when the tag readback is %s", (_label, tagRead) => {
    expect(() => apply("create", { respondToTag: () => SERVER_ERROR, tagRead })).toThrow(
      "could not be written (create)",
    );
  });

  it.each([
    [
      "a different mutation identity",
      ok({ data: { updateRefs: { clientMutationId: "unrelated" } } }),
    ],
    ["the JSON body is malformed", { status: 0, stdout: "not-json", stderr: "" }],
    ["the response body is empty", { status: 0, stdout: "", stderr: "" }],
  ])(
    "fails without claiming a tag write when %s and exact readback is missing",
    (_label, write) => {
      expect(() => apply("create", { respondToTag: () => write })).toThrow(
        "could not be written (create)",
      );
    },
  );
});

const PUBLICATION_PREFIX = "refs/heads/keiko-release/npm-publication/";
const ABSENT_REF = "0".repeat(40);

function fakePublicationRefs(writeTag = () => NOT_FOUND, interceptTagUpdate) {
  const refs = new Map();
  const transactions = [];
  const runGh = (args, { input } = {}) => {
    const path = args[1];
    if (path === `repos/${REPO}`) return ok({ node_id: "release-repo", full_name: REPO });
    if (path === "graphql") {
      const { repositoryId, clientMutationId, refUpdates } = JSON.parse(input).variables.input;
      expect(repositoryId).toBe("release-repo");
      const tagUpdate = refUpdates.find(({ name }) => name === `refs/tags/${TAG}`);
      expect(
        refUpdates.filter((entry) => entry !== tagUpdate).every(({ force }) => force === false),
      ).toBe(true);
      transactions.push(refUpdates);
      const commit = () => {
        if (
          refUpdates.some(({ name, beforeOid }) => (refs.get(name) ?? ABSENT_REF) !== beforeOid)
        ) {
          return SERVER_ERROR;
        }
        for (const { name, afterOid } of refUpdates) {
          if (afterOid === ABSENT_REF) refs.delete(name);
          else refs.set(name, afterOid);
        }
        return ok({ data: { updateRefs: { clientMutationId } } });
      };
      return tagUpdate === undefined || interceptTagUpdate === undefined
        ? commit()
        : interceptTagUpdate(commit);
    }
    const prefix = `repos/${REPO}/git/ref/`;
    if (path.startsWith(`${prefix}heads/keiko-release/npm-publication/`)) {
      const ref = `refs/${path.slice(prefix.length)}`;
      const sha = refs.get(ref);
      return sha === undefined ? NOT_FOUND : ok({ ref, object: { sha, type: "commit" } });
    }
    return writeTag(args);
  };
  return { refs, runGh, transactions };
}

it("fences an unacknowledged tag write when a later request holds the same tag", () => {
  const tagRef = `refs/tags/${TAG}`;
  const nextCandidate = "c".repeat(40);
  let pending;
  function intercept(commit) {
    if (pending === undefined) {
      pending = commit;
      return SERVER_ERROR;
    }
    expect(pending().status).toBe(1);
    expect(publication.refs.get(tagRef)).toBe(OLDER);
    return commit();
  }
  const publication = fakePublicationRefs(() => readTag(), intercept);
  publication.refs.set(tagRef, OLDER);
  function readTag() {
    return ok({ object: { sha: publication.refs.get(tagRef), type: "commit" } });
  }
  const github = fakeGithub({ [`repos/${REPO}/git/ref/tags/${TAG}`]: readTag });
  const request = (candidateSha) =>
    runReleaseCandidate({
      appendFile: () => undefined,
      decideReadiness: () => READY,
      env: {
        CANDIDATE_SHA: candidateSha,
        GITHUB_REPOSITORY: REPO,
        KEIKO_RELEASE_TAG_TOKEN: "app-token",
      },
      mode: "--request",
      readText: (path) =>
        path === "package.json" ? JSON.stringify(ROOT_PACKAGE) : '{"entries":[]}',
      runGh: github.runGh,
      runGhWithTagToken: publication.runGh,
      runNpm: NPM_MISSING,
    });
  expect(() => request(CANDIDATE)).toThrow("could not be written (move)");
  expect(request(nextCandidate).line).toContain(`${TAG} written (move)`);
  expect(publication.refs.get(tagRef)).toBe(nextCandidate);
  expect(publication.refs.size).toBe(1);
});

it.each([
  { updatesLatest: false, failedRef: "holder" },
  { updatesLatest: false, failedRef: "tag" },
  { updatesLatest: true, failedRef: "holder" },
  { updatesLatest: true, failedRef: "tag" },
])(
  "identifies the attempted reservation if $failedRef readback fails (latest=$updatesLatest)",
  ({ updatesLatest, failedRef }) => {
    const publication = fakePublicationRefs();
    const scope = failedRef === "holder" ? "owners/" : "tags/";
    const runGh = (args, options) => {
      const result = publication.runGh(args, options);
      if (args[1] === "graphql") {
        expect(result.status).toBe(0);
        return SERVER_ERROR;
      }
      return args[1].startsWith(
        `repos/${REPO}/git/ref/heads/keiko-release/npm-publication/${scope}`,
      )
        ? SERVER_ERROR
        : result;
    };
    const reserve = vi.fn(() =>
      reserveStableNpmPublication({
        runGh,
        repository: REPO,
        tag: TAG,
        commit: CANDIDATE,
        updatesLatest,
      }),
    );
    expect(reserve).toThrow(/attempted holder/u);
    const holder = [...publication.refs.keys()].find((ref) =>
      ref.startsWith(`${PUBLICATION_PREFIX}owners/`),
    );
    expect(holder).toBeDefined();
    expect(publication.refs.get(holder)).toBe(CANDIDATE);
    const error = reserve.mock.results[0]?.value;
    expect(error.message).toContain(holder);
    expect(error.message).toContain(TAG);
    expect(error.message).toContain(`latest gate requested: ${updatesLatest ? "yes" : "no"}`);
    expect(publication.transactions).toHaveLength(1);
    expect(publication.refs.size).toBe(updatesLatest ? 3 : 2);
    expect(publication.refs.get(`${PUBLICATION_PREFIX}tags/${TAG}`)).toBe(CANDIDATE);
  },
);

it.each([false, true])(
  "confirms and releases a reservation after a lost acknowledgement (latest=%s)",
  (updatesLatest) => {
    const publication = fakePublicationRefs();
    const runGh = (args, options) => {
      const result = publication.runGh(args, options);
      if (args[1] === "graphql" && publication.transactions.length === 1) {
        expect(result.status).toBe(0);
        return SERVER_ERROR;
      }
      return result;
    };
    const reservation = reserveStableNpmPublication({
      runGh,
      repository: REPO,
      tag: TAG,
      commit: CANDIDATE,
      updatesLatest,
    });
    expect(publication.refs.get(reservation.holder)).toBe(CANDIDATE);
    reservation.release();
    expect(publication.refs.size).toBe(0);
  },
);

it("does not clear a later reservation at the same commit when its old owner releases again", () => {
  const { refs, runGh } = fakePublicationRefs();
  const coordinates = { runGh, repository: REPO, tag: TAG, commit: CANDIDATE, updatesLatest: true };
  const previous = reserveStableNpmPublication(coordinates);
  previous.release();
  const current = reserveStableNpmPublication(coordinates);
  previous.release();
  expect(refs.get(current.holder)).toBe(CANDIDATE);
  expect(refs.get(`${PUBLICATION_PREFIX}latest`)).toBe(CANDIDATE);
  expect(() => reserveStableNpmPublication(coordinates)).toThrow(
    "npm publication is already reserved",
  );
  current.release();
  expect(refs.size).toBe(0);
});

describe("runReleaseCandidate", () => {
  function run(mode, env = {}, github = fakeGithub(), publication = fakePublicationRefs()) {
    const appended = [];
    const result = runReleaseCandidate({
      appendFile: (path, text) => appended.push([path, text]),
      decideReadiness: () => READY,
      env: {
        CANDIDATE_SHA: CANDIDATE,
        GITHUB_OUTPUT: "/out",
        GITHUB_REPOSITORY: REPO,
        GITHUB_STEP_SUMMARY: "/summary",
        ...env,
      },
      mode,
      readText: (path) =>
        path === "package.json" ? JSON.stringify(ROOT_PACKAGE) : '{"entries":[]}',
      runGh: github.runGh,
      runGhWithTagToken: publication.runGh,
      runNpm: NPM_MISSING,
    });
    const writes = publication.transactions.filter((entries) =>
      entries.some(({ name }) => name === `refs/tags/${TAG}`),
    );
    return { appended, result, writes, publication };
  }

  it("plans without writing and hands the action to the workflow", () => {
    const { appended, result, writes } = run("--plan");
    expect(result.plan.action).toBe("create");
    expect(writes).toStrictEqual([]);
    expect(appended).toStrictEqual([
      ["/out", `action=create\ntag=${TAG}\nportable-build=stable-tag\n`],
      ["/summary", `Release candidate ${CANDIDATE}: create, ${TAG} does not exist yet.\n`],
    ]);
  });

  it("applies a create with the tag token and says so", () => {
    const github = fakeGithub();
    const appended = [];
    const result = runReleaseCandidate({
      appendFile: (path, text) => appended.push([path, text]),
      decideReadiness: () => READY,
      env: {
        CANDIDATE_SHA: CANDIDATE,
        GITHUB_REPOSITORY: REPO,
        KEIKO_RELEASE_TAG_TOKEN: "app-token",
      },
      mode: "--apply",
      readText: (path) =>
        path === "package.json" ? JSON.stringify(ROOT_PACKAGE) : '{"entries":[]}',
      runGh: github.runGh,
      runGhWithTagToken: fakePublicationRefs().runGh,
      runNpm: NPM_MISSING,
    });
    expect(result.line).toBe(
      `Release candidate ${CANDIDATE}: ${TAG} written (create), ${TAG} does not exist yet.`,
    );
    expect(appended).toStrictEqual([]);
  });

  it("reports a create that a concurrent release request already made, without failing", () => {
    const github = fakeGithub();
    const result = runReleaseCandidate({
      appendFile: () => undefined,
      decideReadiness: () => READY,
      env: {
        CANDIDATE_SHA: CANDIDATE,
        GITHUB_REPOSITORY: REPO,
        KEIKO_RELEASE_TAG_TOKEN: "app-token",
      },
      mode: "--apply",
      readText: (path) =>
        path === "package.json" ? JSON.stringify(ROOT_PACKAGE) : '{"entries":[]}',
      runGh: github.runGh,
      runGhWithTagToken: fakePublicationRefs(
        () => ok({ object: { sha: CANDIDATE, type: "commit" } }),
        () => SERVER_ERROR,
      ).runGh,
      runNpm: NPM_MISSING,
    });
    expect(result.line).toBe(
      `Release candidate ${CANDIDATE}: ${TAG} already written by a concurrent run (create ` +
        `refused), ${TAG} does not exist yet.`,
    );
  });

  it("refuses to apply a write without the tag token", () => {
    expect(() => run("--apply", { KEIKO_RELEASE_TAG_TOKEN: "" })).toThrow(
      "release tag token is missing",
    );
  });

  it("applies nothing for a plan that does not write", () => {
    const github = fakeGithub({
      [`repos/${REPO}/git/ref/tags/${TAG}`]: ok({ object: { sha: CANDIDATE, type: "commit" } }),
    });
    const { result, writes } = run("--apply", {}, github);
    expect(result.plan.action).toBe("keep");
    expect(writes).toStrictEqual([]);
  });

  it("requests a release: writes the tag with the tag token and says the rest is automatic", () => {
    const { appended, result, writes } = run("--request", { KEIKO_RELEASE_TAG_TOKEN: "app-token" });
    expect(result.plan.action).toBe("create");
    expect(writes).toHaveLength(1);
    expect(result.line).toBe(
      `Release ${TAG} requested for ${CANDIDATE}: ${TAG} written (create). The publish starts by ` +
        "itself once the tag build and every release-required check are green.",
    );
    // The request hands nothing to later jobs; only the summary reports it.
    expect(appended).toStrictEqual([["/summary", `${result.line}\n`]]);
  });

  it("refuses the release tag write while the publisher holds that tag reservation", () => {
    const publication = fakePublicationRefs();
    publication.refs.set(`${PUBLICATION_PREFIX}tags/${TAG}`, OLDER);
    expect(() =>
      run("--request", { KEIKO_RELEASE_TAG_TOKEN: "app-token" }, fakeGithub(), publication),
    ).toThrow("npm publication is already reserved");
    expect(publication.refs.get(`${PUBLICATION_PREFIX}tags/${TAG}`)).toBe(OLDER);
    expect(publication.transactions).toHaveLength(1);
  });

  it("replans a tag write after admission and refuses an active tagged publisher", () => {
    let runReads = 0;
    const github = fakeGithub({
      [`repos/${REPO}/actions/workflows/release.yml/runs?event=workflow_dispatch&per_page=100&page=1`]:
        () =>
          ok({ workflow_runs: runReads++ === 0 ? [] : [{ head_branch: TAG, status: "queued" }] }),
    });
    const publication = fakePublicationRefs();
    expect(() =>
      run("--request", { KEIKO_RELEASE_TAG_TOKEN: "app-token" }, github, publication),
    ).toThrow(`a publish of ${TAG} is open`);
    expect(publication.transactions).toHaveLength(2);
    expect(publication.refs.size).toBe(0);
  });

  it("requests a release whose tag already points at the pressed commit without a write", () => {
    const github = fakeGithub({
      [`repos/${REPO}/git/ref/tags/${TAG}`]: ok({ object: { sha: CANDIDATE, type: "commit" } }),
    });
    const { result, writes } = run("--request", {}, github);
    expect(writes).toStrictEqual([]);
    expect(result.line).toContain(`${TAG} already points at ${CANDIDATE}`);
  });

  it("fails a request for a tag whose publish is still running, so the run is no authorization", () => {
    const overrides = {
      [`repos/${REPO}/git/ref/tags/${TAG}`]: ok({ object: { sha: OLDER, type: "commit" } }),
      [`repos/${REPO}/actions/workflows/release.yml/runs?event=workflow_dispatch&per_page=100&page=1`]:
        ok({ workflow_runs: [{ head_branch: TAG, status: "queued" }] }),
    };
    expect(() =>
      run("--request", { KEIKO_RELEASE_TAG_TOKEN: "app-token" }, fakeGithub(overrides)),
    ).toThrow(
      `release-candidate: ${TAG} cannot be released from ${CANDIDATE}: a publish of ${TAG} is open`,
    );
  });

  // #3565. The button used to answer an already-published dev version by moving the version itself on
  // an App-opened pull request. That second, purely mechanical pull request cost every release a
  // second full required matrix, and its merge never satisfied the publish authorization. The pull
  // request that declares a release carries its version now (check:release-impact), so the button
  // only ever releases what dev already is, and says so when there is nothing to release.
  it("refuses a request for an already-published version and never moves a version", () => {
    const github = fakeGithub({ [`repos/${REPO}/releases/tags/${TAG}`]: ok({ id: 1 }) });
    expect(() => run("--request", { KEIKO_RELEASE_TAG_TOKEN: "app-token" }, github)).toThrow(
      `${TAG} cannot be released from ${CANDIDATE}: ${TAG} is already published, and its tag ` +
        "never moves.",
    );
    expect(github.calls.some((args) => args.includes("--method"))).toBe(false);
  });

  it("fails a request for an unapproved version", () => {
    const appended = [];
    expect(() =>
      runReleaseCandidate({
        appendFile: (path, text) => appended.push([path, text]),
        decideReadiness: () => ({ ready: false, releaseTag: TAG, reason: "not approved" }),
        env: { CANDIDATE_SHA: CANDIDATE, GITHUB_REPOSITORY: REPO },
        mode: "--request",
        readText: (path) =>
          path === "package.json" ? JSON.stringify(ROOT_PACKAGE) : '{"entries":[]}',
        runGh: fakeGithub().runGh,
        runGhWithTagToken: () => {
          throw new Error("no write expected");
        },
        runNpm: NPM_MISSING,
      }),
    ).toThrow(`${TAG} cannot be released from ${CANDIDATE}: not approved.`);
    expect(appended).toStrictEqual([]);
  });

  it("holds the tag for an owner's request when the tag-writing job passes the allowlist", () => {
    const github = fakeGithub({
      [`repos/${REPO}/git/ref/tags/${TAG}`]: ok({ object: { sha: OLDER, type: "commit" } }),
      [`repos/${REPO}/actions/workflows/release.yml/runs?event=workflow_dispatch&per_page=100&page=1`]:
        ok({
          workflow_runs: [
            {
              conclusion: "success",
              event: "workflow_dispatch",
              head_branch: "dev",
              head_sha: OLDER,
              status: "completed",
              triggering_actor: { login: "oscharko" },
            },
          ],
        }),
    });
    const { result, writes } = run(
      "--apply",
      { KEIKO_RELEASE_OWNER_GITHUB_LOGINS: '["oscharko"]', KEIKO_RELEASE_TAG_TOKEN: "app-token" },
      github,
    );
    expect(result.plan.action).toBe("skip");
    expect(writes).toStrictEqual([]);
  });

  it("fails a tag-writing plan closed on an empty or malformed allowlist", () => {
    expect(() => run("--plan", { KEIKO_RELEASE_OWNER_GITHUB_LOGINS: "" })).toThrow(
      "KEIKO_RELEASE_OWNER_GITHUB_LOGINS is not a JSON array of human logins",
    );
    expect(() => run("--apply", { KEIKO_RELEASE_OWNER_GITHUB_LOGINS: "oscharko" })).toThrow(
      "is not a JSON array of human logins",
    );
  });

  it("refuses to request a release without the tag token", () => {
    expect(() => run("--request", { KEIKO_RELEASE_TAG_TOKEN: "" })).toThrow(
      "release tag token is missing",
    );
  });

  it.each([
    ["an unknown mode", "--publish", {}, "pass --plan, --apply or --request"],
    [
      "a malformed candidate",
      "--plan",
      { CANDIDATE_SHA: "dev" },
      "CANDIDATE_SHA is not a full commit SHA",
    ],
    [
      "a malformed repository",
      "--plan",
      { GITHUB_REPOSITORY: "Keiko" },
      "GITHUB_REPOSITORY is not owner/repo",
    ],
  ])("refuses %s", (_label, mode, env, message) => {
    expect(() => run(mode, env)).toThrow(message);
  });
});

describe("releaseCandidateMain", () => {
  function main({ argv = ["--plan"], env = {}, spawn } = {}) {
    const written = [];
    const spawns = [];
    const github = fakeGithub();
    const code = releaseCandidateMain({
      appendFile: (_path, text) => written.push(["summary", text]),
      argv,
      decideReadiness: () => READY,
      env: {
        CANDIDATE_SHA: CANDIDATE,
        GITHUB_REPOSITORY: REPO,
        GITHUB_TOKEN: "workflow-token",
        ...env,
      },
      readText: (file) =>
        file === "package.json" ? JSON.stringify(ROOT_PACKAGE) : '{"entries":[]}',
      spawn:
        spawn ??
        ((executable, args, spawnEnv) => {
          spawns.push([executable, spawnEnv.GH_TOKEN]);
          return executable === "npm" ? NPM_MISSING() : github.runGh(args);
        }),
      write: (stream, text) => written.push([stream, text]),
    });
    return { code, spawns, written };
  }

  it("plans with the workflow token for gh and no token override for npm", () => {
    const { code, spawns, written } = main();
    expect(code).toBe(0);
    expect(written).toStrictEqual([
      ["stdout", `Release candidate ${CANDIDATE}: create, ${TAG} does not exist yet.\n`],
    ]);
    expect(spawns).toContainEqual(["gh", "workflow-token"]);
    expect(spawns).toContainEqual(["npm", undefined]);
  });

  it("prints a known refusal as it is and exits 1", () => {
    const { code, written } = main({ argv: ["--publish"] });
    expect(code).toBe(1);
    expect(written).toStrictEqual([
      ["stderr", "release-candidate: pass --plan, --apply or --request.\n"],
    ]);
  });

  it("prefixes an unexpected failure and a thrown non-Error", () => {
    expect(
      main({
        spawn: () => {
          throw new TypeError("spawn failed");
        },
      }).written,
    ).toStrictEqual([["stderr", "release-candidate: spawn failed\n"]]);
    expect(
      main({
        spawn: () => {
          throw "gone";
        },
      }).written,
    ).toStrictEqual([["stderr", "release-candidate: gone\n"]]);
  });

  it("spawns gh without a token override when the workflow token is absent", () => {
    const { spawns } = main({ env: { GITHUB_TOKEN: undefined } });
    expect(spawns).toContainEqual(["gh", undefined]);
  });
});
