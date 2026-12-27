import { describe, expect, it } from "vitest";
import {
  GIT_REMOTE_FAILURE_REASONS,
  classifyGitFailure,
  classifyGitRemoteFailure,
} from "./classify.js";
import type { GitProcessResult } from "./types.js";

function result(overrides: Partial<GitProcessResult>): GitProcessResult {
  return {
    exitCode: 128,
    signal: null,
    stdout: "",
    stderr: "",
    truncated: false,
    timedOut: false,
    ...overrides,
  };
}

describe("classifyGitFailure", () => {
  it("maps exit 127 to git-missing before anything else", () => {
    expect(classifyGitFailure(result({ exitCode: 127, stderr: "not a git repository" }))).toBe(
      "git-missing",
    );
  });

  it("maps a timed-out run to timeout even when output looks like another failure", () => {
    expect(
      classifyGitFailure(result({ timedOut: true, truncated: true, stderr: "fatal: unfinished" })),
    ).toBe("timeout");
  });

  it("classifies dubious-ownership refusals as unsafe-repository", () => {
    expect(
      classifyGitFailure(
        result({ stderr: "fatal: detected dubious ownership in repository at '/x'" }),
      ),
    ).toBe("unsafe-repository");
    expect(
      classifyGitFailure(result({ stderr: "add safe.directory /x to allow this repository" })),
    ).toBe("unsafe-repository");
  });

  it("classifies not-a-repository from either stream, case-insensitively", () => {
    expect(
      classifyGitFailure(
        result({ stderr: "fatal: not a git repository (or any of the parent directories): .git" }),
      ),
    ).toBe("not-a-repository");
    expect(classifyGitFailure(result({ stdout: "Not a Git repository" }))).toBe("not-a-repository");
  });

  // Git 2.43 and Git 2.56 on a linked worktree whose Git data is gone.
  it.each([
    "fatal: not a git repository: /work/main/.git/worktrees/linked\n",
    "fatal: gitfile does not point to a valid repository: /work/linked/.git\n",
  ])("reads a .git file whose Git data is gone the same from every Git: %s", (stderr) => {
    expect(classifyGitFailure(result({ exitCode: 128, stderr }))).toBe("not-a-repository");
    expect(classifyGitRemoteFailure(result({ exitCode: 128, stderr }))).toBe("not-a-repository");
  });

  it("prefers unsafe-repository over not-a-repository when both phrases appear", () => {
    expect(
      classifyGitFailure(
        result({ stderr: "detected dubious ownership; not a git repository fallback text" }),
      ),
    ).toBe("unsafe-repository");
  });

  it("falls back to git-error for anything unrecognized", () => {
    expect(classifyGitFailure(result({ stderr: "fatal: ambiguous argument" }))).toBe("git-error");
    expect(classifyGitFailure(result({ exitCode: null, signal: "SIGTERM" }))).toBe("git-error");
  });
});

describe("classifyGitRemoteFailure", () => {
  it("distinguishes unavailable credential discovery from remote auth and output failures", () => {
    const refusal: GitProcessResult = result({
      exitCode: 128,
      truncated: true,
      refusal: "credential-discovery-unavailable",
      stderr: "Authentication failed synthetic-private-config",
    });
    expect(classifyGitRemoteFailure(refusal)).toBe("credential-discovery-unavailable");
    expect(classifyGitRemoteFailure({ ...refusal, exitCode: 0 })).toBe(
      "credential-discovery-unavailable",
    );
    expect(classifyGitRemoteFailure({ ...refusal, aborted: true })).toBe("cancelled");
    expect(classifyGitRemoteFailure({ ...refusal, timedOut: true })).toBe("timeout");
    expect(classifyGitRemoteFailure({ ...refusal, exitCode: 127 })).toBe("git-missing");
  });

  it("keeps the wall-clock timeout and the byte cap as DISTINCT reasons", () => {
    // The runner sets `truncated` for BOTH stops; only `timedOut` means the wall clock fired. A
    // classifier that reads `truncated` alone reports every over-cap run as a timeout (#2F sync/clone).
    expect(classifyGitRemoteFailure(result({ truncated: true, timedOut: true }))).toBe("timeout");
    expect(classifyGitRemoteFailure(result({ truncated: true, timedOut: false }))).toBe(
      "output-truncated",
    );
    expect(classifyGitRemoteFailure(result({ truncated: true, timedOut: undefined }))).toBe(
      "output-truncated",
    );
  });

  // Qodo review on #2869: the byte cap and the exit code are set INDEPENDENTLY. `handleChunk` flips
  // `state.truncated` and terminates, but `runResult` passes the OS-reported exit code straight
  // through, so a run whose output was cut while git was already finishing can close with 0. Ranking
  // success above the cap made that report as a clean run, and `classifyOutcome` then reported the
  // sync as "succeeded" over output it never fully read.
  it("reports a byte-capped run as truncated even when the process still exited 0", () => {
    expect(classifyGitRemoteFailure(result({ exitCode: 0, truncated: true }))).toBe(
      "output-truncated",
    );
    expect(classifyGitRemoteFailure(result({ exitCode: 0, truncated: false }))).toBe("none");
    // The wall clock still outranks the cap, and a recognized cause still outranks both.
    expect(classifyGitRemoteFailure(result({ exitCode: 0, truncated: true, timedOut: true }))).toBe(
      "timeout",
    );
  });

  it("maps exit 127 to git-missing ahead of every other signal", () => {
    expect(
      classifyGitRemoteFailure(
        result({ exitCode: 127, stderr: "git executable unavailable", truncated: true }),
      ),
    ).toBe("git-missing");
  });

  it("classifies an unreachable remote as remote-unavailable, not as an auth failure", () => {
    for (const stderr of [
      "ssh: Could not resolve hostname github.com: Name or service not known\r\nfatal: Could not read from remote repository.",
      "ssh: connect to host github.com port 22: Connection refused\nfatal: Could not read from remote repository.",
      "ssh: connect to host github.com port 22: Operation timed out",
      "fatal: unable to access 'https://example.invalid/x.git/': Could not resolve host: example.invalid",
      "ssh: connect to host github.com port 22: Network is unreachable",
      "fatal: Could not read from remote repository.",
    ]) {
      expect(classifyGitRemoteFailure(result({ stderr }))).toBe("remote-unavailable");
    }
  });

  it("still classifies real credential failures as auth-failed", () => {
    for (const stderr of [
      "fatal: Authentication failed for 'https://example.com/x.git/'",
      "fatal: could not read Username for 'https://example.com': terminal prompts disabled",
      "git@github.com: Permission denied (publickey).\r\nfatal: Could not read from remote repository.",
      "fatal: unable to access 'https://example.com/x.git/': The requested URL returned error: 401",
    ]) {
      expect(classifyGitRemoteFailure(result({ stderr }))).toBe("auth-failed");
    }
  });

  it("separates authorization denials from authentication failures", () => {
    expect(
      classifyGitRemoteFailure(
        result({ stderr: "remote: Permission to owner/repo.git denied to user." }),
      ),
    ).toBe("permission-denied");
    expect(
      classifyGitRemoteFailure(
        result({
          stderr: "fatal: unable to access 'https://x/': The requested URL returned error: 403",
        }),
      ),
    ).toBe("permission-denied");
  });

  it("classifies a missing repository distinctly from a credential failure", () => {
    for (const stderr of [
      "ERROR: Repository not found.\r\nfatal: Could not read from remote repository.",
      "remote: The project you were looking for could not be found or you don't have permission to view it.",
      "fatal: 'up' does not appear to be a git repository",
    ]) {
      expect(classifyGitRemoteFailure(result({ stderr }))).toBe("repository-not-found");
    }
  });

  it("names an untrusted certificate ahead of the generic unreachable epilogue", () => {
    for (const stderr of [
      "fatal: unable to access 'https://h/r.git/': SSL certificate problem: unable to get local issuer certificate",
      "fatal: unable to access 'https://h/r.git/': SSL certificate problem: self-signed certificate",
      // Git built on GnuTLS (Debian, Ubuntu) words it differently.
      "fatal: unable to access 'https://h/r.git/': SSL certificate verification failed: certificate signer not trusted. (CAfile: /etc/ssl/certs/ca-certificates.crt CRLfile: none)",
      "fatal: unable to access 'https://h/r.git/': server verification failed: certificate signer not trusted. (CAfile: none CRLfile: none)",
    ])
      expect(classifyGitRemoteFailure(result({ stderr }))).toBe("certificate-not-trusted");
  });

  it("keeps host-trust and ownership refusals ahead of the credential phrases", () => {
    expect(
      classifyGitRemoteFailure(
        result({
          stderr: "Host key verification failed.\nfatal: Could not read from remote repository.",
        }),
      ),
    ).toBe("untrusted-host-key");
    expect(
      classifyGitRemoteFailure(
        result({ stderr: "WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!" }),
      ),
    ).toBe("untrusted-host-key");
    expect(
      classifyGitRemoteFailure(
        result({ stderr: "fatal: detected dubious ownership in repository at '/x'" }),
      ),
    ).toBe("unsafe-repository");
  });

  it("classifies a local not-a-repository refusal without reaching the remote vocabulary", () => {
    expect(
      classifyGitRemoteFailure(
        result({ stderr: "fatal: not a git repository (or any of the parent directories): .git" }),
      ),
    ).toBe("not-a-repository");
  });

  it("falls back to git-error for an unrecognized failure and reports success for exit 0", () => {
    expect(classifyGitRemoteFailure(result({ stderr: "fatal: ambiguous argument" }))).toBe(
      "git-error",
    );
    expect(classifyGitRemoteFailure(result({ exitCode: 0 }))).toBe("none");
  });

  it("exposes every reason in GIT_REMOTE_FAILURE_REASONS", () => {
    expect(new Set(GIT_REMOTE_FAILURE_REASONS).size).toBe(GIT_REMOTE_FAILURE_REASONS.length);
    expect(GIT_REMOTE_FAILURE_REASONS).toContain("remote-unavailable");
    expect(GIT_REMOTE_FAILURE_REASONS).toContain("output-truncated");
    expect(GIT_REMOTE_FAILURE_REASONS).toContain("cancelled");
  });

  // KEIKO-0184: the runner sets `truncated` on abort too, so a classifier that only reads the
  // byte-cap flag reports every caller-aborted run as `output-truncated`. The runner now also
  // sets a distinct `aborted` bit, and the classifier must return `cancelled` for that case —
  // ahead of the byte-cap fallback and ahead of the exit-code fallback.
  it("distinguishes a caller-aborted run from a byte-cap truncation", () => {
    expect(classifyGitRemoteFailure(result({ aborted: true, truncated: true }))).toBe("cancelled");
    // Even when the process happened to close with exit 0 before the abort actually killed it,
    // the abort remains the authoritative signal.
    expect(classifyGitRemoteFailure(result({ aborted: true, exitCode: 0 }))).toBe("cancelled");
  });

  // KEIKO-0184 (round 2). An earlier revision of THIS pin asserted the opposite ordering
  // (`aborted + timedOut` => "timeout"). Review showed that ordering made `cancelled` unreachable
  // in the one situation it was introduced for, so the assertion is corrected here rather than
  // relaxed — the guard is strictly stronger now, because a caller cancellation stays
  // distinguishable in the race instead of being absorbed into "timeout".
  //
  // The race is real and lives in runner.ts: `onAbort` sets `aborted` and starts the
  // KILL_GRACE_MS escalation but does NOT clear the deadline timer — only `settle` does, and that
  // runs when the child finally closes. A caller aborting shortly before the deadline therefore
  // arrives here with BOTH bits set.
  it("reports a caller abort that raced the deadline as cancelled, not timeout", () => {
    expect(classifyGitRemoteFailure(result({ aborted: true, timedOut: true }))).toBe("cancelled");
    // A genuine deadline with no caller abort is still a timeout.
    expect(classifyGitRemoteFailure(result({ timedOut: true }))).toBe("timeout");
  });
});
