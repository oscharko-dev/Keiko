// Deterministic unit coverage for the Node governed remote publish adapter (Issue #476).
// The integration suite next to it proves the argv and the rejection classification against a real
// local-filesystem remote; this suite pins the ENV the push is spawned with, which no
// filesystem-remote test can observe because a local remote needs no credentials.
//
// A governed `git push` must run under the GOVERNED REMOTE env profile. Under the fully isolated
// default profile the child gets an empty HOME and no SSH agent, so it has no ~/.ssh, no credential
// helper and no ~/.git-credentials — "Publish upstream" cannot authenticate against any real remote.

import { describe, expect, it, vi } from "vitest";
import { makeWorkspace, recordingSpawn } from "./_support.js";
import { createNodeGitPublishAdapter } from "./git-publish-node.js";
import type { GitPublishExecRequest } from "./git-publish-gateway.js";
import { runLegacyPublishLaneFixture } from "./git-push-cli-regression/_support.js";

// #3394 review: `setUpstreamTracking` is false here so a successful push in these env-forwarding
// tests never triggers the best-effort tracking follow-up (`applyUpstreamTrackingIfRequested`,
// git-publish-node.ts) — that follow-up is its own, second spawn, and this file's fake spawn shares
// ONE recorded child across every call (see `recordingSpawn`), so a second spawn here would hang
// waiting for a "close" event the test never emits a second time. The follow-up itself is covered
// end-to-end, against a real local git remote, in git-publish-node.integration.test.ts.
const PUSH: GitPublishExecRequest = {
  remoteAlias: "origin",
  sourceBranchName: "claude/issue-2843",
  remoteBranchName: "claude/issue-2843",
  setUpstreamTracking: false,
  verifiedCommitSha: "a".repeat(40),
};

const REMOTE_PARENT_ENV: NodeJS.ProcessEnv = {
  PATH: "/usr/bin",
  HOME: "/Users/dev",
  SSH_AUTH_SOCK: "/tmp/ssh-agent.sock",
  SSH_AGENT_PID: "4242",
  LC_ALL: "de_DE.UTF-8",
  AWS_SECRET_ACCESS_KEY: "aws-publish-lane-must-not-see-this",
};

async function publishLaneEnv(): Promise<Record<string, string>> {
  const rec = recordingSpawn();
  const { info } = makeWorkspace();
  const pending = runLegacyPublishLaneFixture(PUSH, {
    workspace: info,
    processEnv: REMOTE_PARENT_ENV,
    now: () => 0,
    spawn: rec.fn,
    resolveExecutable: () => "git",
  });
  rec.child.emit("close", 0, null);
  await pending;
  return rec.calls()[0]?.options.env ?? {};
}

async function publishLaneArgs(): Promise<readonly string[]> {
  const rec = recordingSpawn();
  const { info } = makeWorkspace();
  const pending = runLegacyPublishLaneFixture(PUSH, {
    workspace: info,
    processEnv: REMOTE_PARENT_ENV,
    now: () => 0,
    spawn: rec.fn,
    resolveExecutable: () => "git",
  });
  rec.child.emit("close", 0, null);
  await pending;
  return rec.calls()[0]?.args ?? [];
}

// The retired `gh` credential-helper lane forwarded GH_TOKEN; the production push strips every GH_*
// name. That contract, and the config pins and account environment below, are pinned on the real
// adapter in git-publish-node.integration.test.ts ("production push spawn contract").
describe("historical native push authentication policy fixture", (): void => {
  it("neutralizes executable repository config before the governed push", async (): Promise<void> => {
    const args = await publishLaneArgs();
    expect(args).toContain("core.fsmonitor=false");
    expect(args).toContain(`core.hooksPath=${process.platform === "win32" ? "NUL" : "/dev/null"}`);
    expect(args).toContain("credential.helper=");
    expect(args).toContain("protocol.ext.allow=never");
    expect(args.at(-2)).toBe("origin");
  });

  it("forwards the real HOME so the user's SSH configuration is reachable", async () => {
    const env = await publishLaneEnv();
    expect(env.HOME).toBe("/Users/dev");
    expect(env.USERPROFILE).toBe("/Users/dev");
  });

  it("forwards the SSH agent so an agent-held key can sign the transport handshake", async () => {
    const env = await publishLaneEnv();
    expect(env.SSH_AUTH_SOCK).toBe("/tmp/ssh-agent.sock");
    expect(env.SSH_AGENT_PID).toBe("4242");
  });

  it("pins every interactive credential path closed so a missing credential fails, never hangs", async () => {
    const env = await publishLaneEnv();
    expect(env.GIT_TERMINAL_PROMPT).toBe("0");
    // The askpass helper is the platform null device: a non-executable path, so any prompt fails.
    // Pinned as the literal device name per platform, not re-derived from the producer's helper.
    expect(env.GIT_ASKPASS).toBe(process.platform === "win32" ? "NUL" : "/dev/null");
    expect(env.SSH_ASKPASS_REQUIRE).toBe("never");
    expect(env.GCM_INTERACTIVE).toBe("never");
    expect(env.GIT_SSH_COMMAND).toContain("-oBatchMode=yes");
    expect(env.GIT_SSH_COMMAND).toContain("-oStrictHostKeyChecking=yes");
  });

  it("pins the C locale over an inherited one so the rejection classifier keeps matching", async () => {
    const env = await publishLaneEnv();
    expect(env.LC_ALL).toBe("C");
  });

  it("still copies by name only — an unrelated ambient secret never reaches the push", async () => {
    const env = await publishLaneEnv();
    expect(env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
  });

  it("preserves GitHub connection remediation without starting a push", async () => {
    const spawn = recordingSpawn();
    const adapter = createNodeGitPublishAdapter({
      workspace: makeWorkspace().info,
      spawn: spawn.fn,
      resolveExecutable: () => "git",
      prepareConnectedPush: () =>
        Promise.resolve({ kind: "refused", rejection: "github-connection-required" }),
    });
    await expect(adapter.publish(PUSH)).resolves.toMatchObject({
      outcome: "failed",
      errorCode: "precondition-failed",
      rejectionReason: "github-connection-required",
    });
    expect(spawn.calls()).toEqual([]);
  });

  it("refuses an unconnected push if authority changes during remote preparation", async () => {
    let current = true;
    const spawn = vi.fn(() => {
      throw new Error("An unauthorized Git subprocess was started");
    });
    const adapter = createNodeGitPublishAdapter({
      workspace: makeWorkspace().info,
      spawn,
      resolveExecutable: () => "git",
      beforeRemoteDispatch: () => current,
      prepareConnectedPush: async () => {
        await Promise.resolve();
        current = false;
        return { kind: "unconnected", remoteUrls: ["/workspace/unused-remote"] };
      },
    });
    await expect(adapter.publish(PUSH)).resolves.toMatchObject({ outcome: "aborted" });
    expect(spawn).not.toHaveBeenCalled();
  });
});
