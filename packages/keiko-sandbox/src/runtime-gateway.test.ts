import { spawn, spawnSync, type SpawnOptions } from "node:child_process";
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { once } from "node:events";
import { createServer, type Server } from "node:net";
import { homedir, tmpdir } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  buildRuntimeGatewaySeatbeltCommand as buildRuntimeGatewaySeatbeltCommandCore,
  createRuntimeGatewayConfinement,
  isRuntimeGatewayConfinement,
  type RuntimeGatewayConfinement,
  type RuntimeGatewayConfinementInput,
} from "./runtime-gateway.js";
import {
  SEATBELT_DENY_EGRESS_PROFILE,
  executionRootSeatbeltEnvironment,
  executionRootSystemReadRoots,
} from "./backends.js";
import { attestDarwinGitExecutable, resolveDarwinGitExecutable } from "./darwin-git.js";
import { scanNativeLinkedFiles } from "./native-linked-files.js";
import { nativeToolchainReadRoots } from "./native-toolchain-roots.js";
import { currentPlatform, probeBackends } from "./probe.js";
import {
  CREDENTIAL_PATH_SEATBELT_RULE,
  credentialPathSeatbeltRule,
} from "./seatbelt-credential-paths.js";
import {
  copyRuntimeGatewayFilesystem,
  executionGitPath,
  executionRootSeatbeltProfile,
  nativeWorkspaceSeatbeltRules,
  OWN_PROCESS_TARGETS_SEATBELT_RULE,
} from "./seatbelt-execution-root.js";
import { EXECUTION_ROOT_GIT_PATHS, type RuntimeGatewayFilesystem } from "./types.js";

const input: RuntimeGatewayConfinementInput = {
  gatewayUrl: "http://127.0.0.1:1983/api/coding-sidecar/gateway",
  runId: "run-2951",
  treeBindingId: "a".repeat(64),
  envelopeDigest: "b".repeat(64),
  runtimeArtifactDigest: "c".repeat(64),
  modelProfileDigest: "d".repeat(64),
};
const gitExecutable =
  currentPlatform() === "darwin" ? resolveDarwinGitExecutable().path : "/usr/bin/git";

function buildRuntimeGatewaySeatbeltCommand(
  policy: RuntimeGatewayConfinement,
  command: string,
  args: readonly string[],
): ReturnType<typeof buildRuntimeGatewaySeatbeltCommandCore> {
  return buildRuntimeGatewaySeatbeltCommandCore(policy, command, args, gitExecutable);
}

describe("long-lived gateway network confinement", () => {
  it("validates POSIX filesystem policy independently of the inspecting host", () => {
    const filesystem = {
      workspaceRoot: "/accepted/workspace",
      workspaceAccess: "read-write" as const,
      privateStateRoot: "/private/state",
      runtimeReadRoot: "/immutable/runtime",
    };
    expect(copyRuntimeGatewayFilesystem(filesystem)).toEqual(filesystem);
    for (const workspaceRoot of [
      "C:\\accepted\\workspace",
      "C:/accepted/workspace",
      "\\\\server\\share\\workspace",
      "\\\\?\\C:\\accepted\\workspace",
      "/accepted/../workspace",
      "/accepted//workspace",
      "/",
    ])
      expect(copyRuntimeGatewayFilesystem({ ...filesystem, workspaceRoot })).toBeUndefined();
    for (const protectedWriteRoots of [
      ["/accepted/workspace-other"],
      ["/accepted/workspace/../outside"],
    ])
      expect(copyRuntimeGatewayFilesystem({ ...filesystem, protectedWriteRoots })).toBeUndefined();
    expect(
      copyRuntimeGatewayFilesystem({
        ...filesystem,
        protectedWriteRoots: ["/accepted/workspace/.keiko"],
      })?.protectedWriteRoots,
    ).toEqual(["/accepted/workspace/.keiko"]);
  });

  it("keeps Windows broker vectors bound to the canonical policy producer", () => {
    const vectors = JSON.parse(
      readFileSync(
        new URL(
          "../../../native/runtime-supervisor/windows/gateway_request_vectors.json",
          import.meta.url,
        ),
        "utf8",
      ),
    ) as RuntimeGatewayConfinement[];
    expect(vectors).toHaveLength(2);
    expect(vectors.map((vector) => vector.addressFamily)).toEqual(["ipv4", "ipv6"]);
    for (const vector of vectors) {
      const host = vector.addressFamily === "ipv4" ? "127.0.0.1" : "[::1]";
      const produced = createRuntimeGatewayConfinement({
        gatewayUrl: `http://${host}:${String(vector.port)}/`,
        runId: vector.runId,
        treeBindingId: vector.treeBindingId,
        envelopeDigest: vector.envelopeDigest,
        runtimeArtifactDigest: vector.runtimeArtifactDigest,
        modelProfileDigest: vector.modelProfileDigest,
      });
      expect(produced).toEqual(vector);
    }
  });
  it.each(["object", "array"])("refuses a revoked %s filesystem", (kind) => {
    const revoked = Proxy.revocable(kind === "object" ? {} : [], {});
    revoked.revoke();
    expect(copyRuntimeGatewayFilesystem(revoked.proxy)).toBeUndefined();
  });

  it("rejects a revoked filesystem capability with the closed policy error", () => {
    const revoked = Proxy.revocable(
      {
        workspaceRoot: "/accepted/workspace",
        workspaceAccess: "read-only" as const,
        privateStateRoot: "/private/state",
        runtimeReadRoot: "/immutable/runtime",
      },
      {},
    );
    revoked.revoke();
    expect(() => createRuntimeGatewayConfinement({ ...input, filesystem: revoked.proxy })).toThrow(
      "runtime-gateway-policy-invalid",
    );
  });

  it("rejects writable private state containing the workspace or overlapping immutable runtime", () => {
    const filesystem = {
      workspaceRoot: "/accepted/workspace",
      workspaceAccess: "read-only" as const,
      privateStateRoot: "/private/state",
      runtimeReadRoot: "/immutable/runtime",
    };
    for (const changed of [
      { ...filesystem, privateStateRoot: "/accepted" },
      { ...filesystem, privateStateRoot: "/immutable" },
      { ...filesystem, privateStateRoot: "/immutable/runtime/state" },
      { ...filesystem, privateStateRoot: filesystem.runtimeReadRoot },
    ])
      expect(() => createRuntimeGatewayConfinement({ ...input, filesystem: changed })).toThrow();
  });
  it.skipIf(currentPlatform() !== "darwin")(
    "owns and binds the closed native filesystem capability without widening legacy policies",
    () => {
      const filesystem = {
        workspaceRoot: "/accepted/workspace",
        workspaceAccess: "read-only" as const,
        privateStateRoot: "/private/native-state",
        runtimeReadRoot: "/immutable/native-runtime",
      };
      const policy = createRuntimeGatewayConfinement({ ...input, filesystem });
      expect(policy.filesystem).toEqual(filesystem);
      expect(Object.isFrozen(policy.filesystem)).toBe(true);
      expect(policy.policyDigest).not.toBe(createRuntimeGatewayConfinement(input).policyDigest);
      filesystem.workspaceRoot = "/replaced/workspace";
      expect(policy.filesystem?.workspaceRoot).toBe("/accepted/workspace");
      expect(
        isRuntimeGatewayConfinement({
          ...policy,
          filesystem: { ...policy.filesystem, privateStateRoot: "/other/state" },
        }),
      ).toBe(false);
      expect(
        isRuntimeGatewayConfinement({
          ...policy,
          filesystem: { ...policy.filesystem, rawOutput: "synthetic" },
        }),
      ).toBe(false);
    },
  );

  it("records the native egress disposition, fails closed without one and refuses it elsewhere", () => {
    const filesystem = {
      workspaceRoot: "/accepted/workspace",
      workspaceAccess: "read-write" as const,
      privateStateRoot: "/private/state",
      runtimeReadRoot: "/immutable/runtime",
    };
    const native = { ...input, profile: "keiko-native" as const, filesystem };
    const absent = createRuntimeGatewayConfinement(native);
    const below = createRuntimeGatewayConfinement({ ...native, egress: "loopback-only" });
    const full = createRuntimeGatewayConfinement({ ...native, egress: "inherited" });
    expect(absent.egress).toBe("loopback-only");
    expect(absent).toEqual(below);
    expect(full.egress).toBe("inherited");
    expect(full.policyDigest).not.toBe(below.policyDigest);
    expect(isRuntimeGatewayConfinement(full)).toBe(true);
    // A tampered disposition, or one grafted onto another profile, no longer verifies.
    expect(isRuntimeGatewayConfinement({ ...below, egress: "inherited" })).toBe(false);
    expect(isRuntimeGatewayConfinement({ ...below, egress: "open" })).toBe(false);
    const { egress: _removed, ...withoutEgress } = below;
    expect(isRuntimeGatewayConfinement(withoutEgress)).toBe(false);
    expect(() => createRuntimeGatewayConfinement({ ...native, egress: "open" as never })).toThrow(
      "runtime-gateway-policy-invalid",
    );
    expect(() => createRuntimeGatewayConfinement({ ...input, egress: "inherited" })).toThrow(
      "runtime-gateway-policy-invalid",
    );
    expect(createRuntimeGatewayConfinement(input)).not.toHaveProperty("egress");
  });

  it("binds the toolchain read roots into the policy digest", () => {
    const filesystem = {
      workspaceRoot: "/accepted/workspace",
      workspaceAccess: "read-write" as const,
      privateStateRoot: "/private/state",
      runtimeReadRoot: "/immutable/runtime",
    };
    const native = { ...input, profile: "keiko-native" as const };
    const plain = createRuntimeGatewayConfinement({ ...native, filesystem });
    const withRoots = createRuntimeGatewayConfinement({
      ...native,
      filesystem: { ...filesystem, toolchainReadRoots: ["/opt/homebrew"] },
    });
    expect(withRoots.policyDigest).not.toBe(plain.policyDigest);
    expect(
      isRuntimeGatewayConfinement({
        ...withRoots,
        filesystem: { ...filesystem, toolchainReadRoots: ["/opt/other"] },
      }),
    ).toBe(false);
    // #3900 AC5: an accepted external root is bound into the digest the same way.
    const withExternal = createRuntimeGatewayConfinement({
      ...native,
      filesystem: { ...filesystem, externalReadRoots: ["/Users/owner/reference/docs"] },
    });
    expect(withExternal.policyDigest).not.toBe(plain.policyDigest);
    expect(
      isRuntimeGatewayConfinement({
        ...withExternal,
        filesystem: { ...filesystem, externalReadRoots: ["/Users/owner/reference/other"] },
      }),
    ).toBe(false);
  });

  it("binds the protected write roots into the policy digest and refuses roots outside the writable ones", () => {
    const filesystem = {
      workspaceRoot: "/accepted/workspace",
      workspaceAccess: "read-write" as const,
      privateStateRoot: "/private/state",
      runtimeReadRoot: "/immutable/runtime",
    };
    const native = { ...input, profile: "keiko-native" as const };
    const plain = createRuntimeGatewayConfinement({ ...native, filesystem });
    const protectedRoots = ["/private/state/config/opencode"];
    const guarded = createRuntimeGatewayConfinement({
      ...native,
      filesystem: { ...filesystem, protectedWriteRoots: protectedRoots },
    });
    expect(guarded.policyDigest).not.toBe(plain.policyDigest);
    expect(guarded.filesystem?.protectedWriteRoots).toEqual(protectedRoots);
    expect(
      isRuntimeGatewayConfinement({
        ...guarded,
        filesystem: { ...filesystem, protectedWriteRoots: ["/private/state/config/other"] },
      }),
    ).toBe(false);
    expect(isRuntimeGatewayConfinement({ ...guarded, filesystem: { ...filesystem } })).toBe(false);
    // A protected root is a strict descendant of a writable root: anything else cannot guard what
    // the profile writes, and the whole writable root would make the run unusable.
    for (const invalid of [
      ["/elsewhere/config"],
      ["/private/state"],
      ["/accepted/workspace"],
      ["/private"],
      ["relative/config"],
      ["/"],
      [`/private/state/${"x".repeat(5_000)}`],
      Array.from({ length: 65 }, (_, index) => `/private/state/config/${String(index)}`),
    ])
      expect(() =>
        createRuntimeGatewayConfinement({
          ...native,
          filesystem: { ...filesystem, protectedWriteRoots: invalid },
        }),
      ).toThrow("runtime-gateway-policy-invalid");
    // The mapped gateway profile never writes the workspace and has no use for the field.
    expect(() =>
      createRuntimeGatewayConfinement({
        ...input,
        filesystem: {
          ...filesystem,
          workspaceAccess: "read-only",
          protectedWriteRoots: protectedRoots,
        },
      }),
    ).toThrow("runtime-gateway-policy-invalid");
  });

  it("binds the link-free plan roots into the policy digest and admits them in the private state only", () => {
    const filesystem = {
      workspaceRoot: "/accepted/workspace",
      workspaceAccess: "read-write" as const,
      privateStateRoot: "/private/state",
      runtimeReadRoot: "/immutable/runtime",
    };
    const native = { ...input, profile: "keiko-native" as const };
    const plain = createRuntimeGatewayConfinement({ ...native, filesystem });
    const roots = ["/private/state/home/.opencode/plan"];
    const guarded = createRuntimeGatewayConfinement({
      ...native,
      filesystem: { ...filesystem, linkFreeWriteRoots: roots },
    });
    expect(guarded.policyDigest).not.toBe(plain.policyDigest);
    expect(guarded.filesystem?.linkFreeWriteRoots).toEqual(roots);
    // A link-free root holds private notes: never the workspace, never the whole private state.
    for (const invalid of [
      ["/accepted/workspace/notes"],
      ["/private/state"],
      ["/elsewhere/plan"],
      ["relative/plan"],
      Array.from({ length: 9 }, (_, index) => `/private/state/plan-${String(index)}`),
    ])
      expect(() =>
        createRuntimeGatewayConfinement({
          ...native,
          filesystem: { ...filesystem, linkFreeWriteRoots: invalid },
        }),
      ).toThrow("runtime-gateway-policy-invalid");
    expect(() =>
      createRuntimeGatewayConfinement({
        ...input,
        filesystem: { ...filesystem, workspaceAccess: "read-only", linkFreeWriteRoots: roots },
      }),
    ).toThrow("runtime-gateway-policy-invalid");
  });

  it("binds the launch's linked files into the policy digest and admits them inside the workspace or an accepted reference only", () => {
    const filesystem = {
      workspaceRoot: "/accepted/workspace",
      workspaceAccess: "read-write" as const,
      privateStateRoot: "/private/state",
      runtimeReadRoot: "/immutable/runtime",
      externalReadRoots: ["/accepted/reference/docs"],
    };
    const native = { ...input, profile: "keiko-native" as const };
    const plain = createRuntimeGatewayConfinement({ ...native, filesystem });
    const files = ["/accepted/workspace/src/linked.ts", "/accepted/reference/docs/aliased.md"];
    const guarded = createRuntimeGatewayConfinement({
      ...native,
      filesystem: { ...filesystem, linkedFiles: files },
    });
    expect(guarded.policyDigest).not.toBe(plain.policyDigest);
    expect(guarded.filesystem?.linkedFiles).toEqual(files);
    for (const invalid of [
      ["/accepted/workspace"],
      ["/private/state/home/file"],
      ["/elsewhere/file"],
      ["relative/file"],
      ["/accepted/workspace/../escape"],
      Array.from({ length: 1_025 }, (_, index) => `/accepted/workspace/f-${String(index)}`),
    ])
      expect(() =>
        createRuntimeGatewayConfinement({
          ...native,
          filesystem: { ...filesystem, linkedFiles: invalid },
        }),
      ).toThrow("runtime-gateway-policy-invalid");
    expect(() =>
      createRuntimeGatewayConfinement({
        ...input,
        filesystem: {
          workspaceRoot: "/accepted/workspace",
          workspaceAccess: "read-only",
          privateStateRoot: "/private/state",
          runtimeReadRoot: "/immutable/runtime",
          linkedFiles: [files[0] ?? ""],
        },
      }),
    ).toThrow("runtime-gateway-policy-invalid");
  });

  // A run has no pseudo-terminal of its own; a `/dev/ttysN` path names another terminal session of
  // the person, which the native profile must neither read nor write.
  it("admits the run's own descriptors and the controlling-terminal alias, never another terminal", () => {
    const rules = nativeWorkspaceSeatbeltRules({
      workspaceRoot: "/accepted/workspace",
      workspaceAccess: "read-write",
      privateStateRoot: "/private/state",
      runtimeReadRoot: "/immutable/runtime",
    });
    expect(rules).toContain('(regex #"^/dev/fd/[0-9]+$")');
    expect(rules).toContain('(literal "/dev/tty")');
    // A shell's `> /dev/stderr` resolves to `/dev/fd/2`; the run's own descriptors stay writable.
    const writes = rules.slice(rules.indexOf("(allow file-write*"));
    expect(writes.slice(0, writes.indexOf("))") + 2)).toContain('(regex #"^/dev/fd/[0-9]+$")');
    // The kernel reads the stream links' own metadata before it follows them to `/dev/fd/N`.
    expect(rules).toContain(
      '(allow file-read-metadata (literal "/dev/stdout") (literal "/dev/stderr"))',
    );
    expect(rules).not.toMatch(/ttys/u);
    expect(rules).not.toContain('(regex #"^/dev/tty")');
    expect(rules).not.toContain("/dev/ptmx");
  });

  // `keiko start` in a project keeps Keiko's state in `<project>/.keiko` (#4847). The workspace's
  // re-allow must not reopen it: the kernel's last matching rule wins, so the denial comes again
  // after that allow, and the private state kept inside it is admitted once more.
  it("keeps a denied root inside the workspace closed after the workspace's re-allow", () => {
    const deny = '(deny file-read* file-write* (subpath "/work/project/.keiko"))';
    const reallow =
      '(allow file-read* file-write* (subpath "/work/project") (subpath "/work/project/.keiko/opencode/run"))';
    const reopen = '(allow file-read* file-write* (subpath "/work/project/.keiko/opencode/run"))';
    const rules = nativeWorkspaceSeatbeltRules({
      workspaceRoot: "/work/project",
      workspaceAccess: "read-write",
      privateStateRoot: "/work/project/.keiko/opencode/run",
      runtimeReadRoot: "/immutable/runtime",
      deniedReadRoots: ["/home/person/.ssh", "/work/project/.keiko"],
    });
    const lastDeny = rules.lastIndexOf(deny);
    expect(rules.indexOf(reallow)).toBeGreaterThan(-1);
    expect(lastDeny).toBeGreaterThan(rules.indexOf(reallow));
    expect(rules.indexOf(reopen, lastDeny)).toBeGreaterThan(lastDeny);
    // A denied root outside the workspace, and one holding the workspace, are not denied twice.
    expect(rules.split('(subpath "/home/person/.ssh")')).toHaveLength(2);
    const managed = nativeWorkspaceSeatbeltRules({
      workspaceRoot: "/state/.keiko/ui/task-workspaces/ws",
      workspaceAccess: "read-write",
      privateStateRoot: "/state/.keiko/opencode/run",
      runtimeReadRoot: "/immutable/runtime",
      deniedReadRoots: ["/state/.keiko"],
    });
    expect(managed.split('(deny file-read* file-write* (subpath "/state/.keiko"))')).toHaveLength(
      2,
    );
  });

  it("binds the operator-named certificate files into the policy digest and the native profile's last rule", () => {
    const filesystem = {
      workspaceRoot: "/accepted/workspace",
      workspaceAccess: "read-write" as const,
      privateStateRoot: "/private/state",
      runtimeReadRoot: "/immutable/runtime",
    };
    const native = { ...input, profile: "keiko-native" as const };
    const plain = createRuntimeGatewayConfinement({ ...native, filesystem });
    const files = ["/opt/corp/ca/corporate-ca.pem"];
    const guarded = createRuntimeGatewayConfinement({
      ...native,
      filesystem: { ...filesystem, certificateReadFiles: files },
    });
    expect(guarded.policyDigest).not.toBe(plain.policyDigest);
    expect(guarded.filesystem?.certificateReadFiles).toEqual(files);
    const rules = nativeWorkspaceSeatbeltRules({ ...filesystem, certificateReadFiles: files });
    expect(rules.endsWith(credentialPathSeatbeltRule(files))).toBe(true);
    expect(nativeWorkspaceSeatbeltRules(filesystem).endsWith(CREDENTIAL_PATH_SEATBELT_RULE)).toBe(
      true,
    );
    for (const invalid of [
      ["relative/ca.pem"],
      ["/ca.pem"],
      ["/opt/corp/../ca.pem"],
      ["/opt/corp/ca.pem\n"],
      Array.from({ length: 5 }, (_, index) => `/opt/corp/ca-${String(index)}.pem`),
    ])
      expect(() =>
        createRuntimeGatewayConfinement({
          ...native,
          filesystem: { ...filesystem, certificateReadFiles: invalid },
        }),
      ).toThrow("runtime-gateway-policy-invalid");
    expect(() =>
      createRuntimeGatewayConfinement({
        ...input,
        filesystem: { ...filesystem, workspaceAccess: "read-only", certificateReadFiles: files },
      }),
    ).toThrow("runtime-gateway-policy-invalid");
  });

  it("binds the denied human ports into the policy digest and never denies the run's own gateway", () => {
    const filesystem = {
      workspaceRoot: "/accepted/workspace",
      workspaceAccess: "read-write" as const,
      privateStateRoot: "/private/state",
      runtimeReadRoot: "/immutable/runtime",
    };
    const native = { ...input, profile: "keiko-native" as const };
    const plain = createRuntimeGatewayConfinement({ ...native, filesystem });
    const guarded = createRuntimeGatewayConfinement({
      ...native,
      filesystem: { ...filesystem, deniedLoopbackPorts: [1984] },
    });
    expect(guarded.policyDigest).not.toBe(plain.policyDigest);
    expect(isRuntimeGatewayConfinement(guarded)).toBe(true);
    expect(guarded.filesystem?.deniedLoopbackPorts).toEqual([1984]);
    // `input` names its gateway on 1983: a policy that denies it would strand the run.
    expect(() =>
      createRuntimeGatewayConfinement({
        ...native,
        filesystem: { ...filesystem, deniedLoopbackPorts: [1983] },
      }),
    ).toThrow("runtime-gateway-policy-invalid");
    expect(() =>
      createRuntimeGatewayConfinement({
        ...input,
        filesystem: { ...filesystem, workspaceAccess: "read-only", deniedLoopbackPorts: [1984] },
      }),
    ).toThrow("runtime-gateway-policy-invalid");
  });

  it("refuses prototype-bearing filesystem input and a writable ancestor with a dot-prefix child", () => {
    const filesystem = {
      workspaceRoot: "/private/state/..accepted",
      workspaceAccess: "read-only" as const,
      privateStateRoot: "/private/state",
      runtimeReadRoot: "/immutable/runtime",
    };
    expect(() => createRuntimeGatewayConfinement({ ...input, filesystem })).toThrow();
    const prototypeBearing = { ...filesystem, workspaceRoot: "/accepted" };
    Object.setPrototypeOf(prototypeBearing, { extra: true });
    expect(() =>
      createRuntimeGatewayConfinement({ ...input, filesystem: prototypeBearing }),
    ).toThrow();
  });

  it("rejects accessors without invoking them before compiling a wrapper", () => {
    const policy = createRuntimeGatewayConfinement(input);
    let reads = 0;
    const hostile = Object.defineProperty({ ...policy }, "port", {
      enumerable: true,
      get: (): number => {
        reads += 1;
        return policy.port;
      },
    });
    expect(isRuntimeGatewayConfinement(hostile)).toBe(false);
    expect(() => buildRuntimeGatewaySeatbeltCommand(hostile, "/runtime", [])).toThrow();
    expect(reads).toBe(0);
  });

  it("permits only the authenticated gateway's TCP family/port and denies service escapes", () => {
    const policy = createRuntimeGatewayConfinement(input);
    const wrapped = buildRuntimeGatewaySeatbeltCommand(policy, "/trusted/opencode", ["serve"]);
    expect(wrapped.command).toBe("/usr/bin/sandbox-exec");
    expect(wrapped.args).toEqual(["-p", expect.any(String), "/trusted/opencode", "serve"]);
    const profile = wrapped.args[1];
    for (const denied of ["network*", "mach-lookup", "appleevent-send", "lsopen"])
      expect(profile).toContain(`(deny ${denied})`);
    expect(profile).toContain('(remote tcp4 "localhost:1983")');
    expect(profile).toContain('(local tcp4 "localhost:*")');
    expect(profile).not.toContain("unix-socket");
    expect(profile).not.toContain("udp");
    expect(profile).not.toContain('remote tcp4 "localhost:*"');
    expect(Object.isFrozen(policy)).toBe(true);
    expect(JSON.stringify(policy)).not.toContain(input.gatewayUrl);
  });

  // Regression pin (#3390 live run): fork remains available for OpenCode's git handshake, while a
  // deny-by-default process-exec rule prevents the sidecar from selecting arbitrary child binaries.
  it("allows fork only into the runtime and the exact attested Git executable (#3390)", () => {
    const policy = createRuntimeGatewayConfinement(input);
    const profile = buildRuntimeGatewaySeatbeltCommand(policy, "/trusted/opencode", ["serve"])
      .args[1];
    expect(profile).not.toContain("process-fork");
    expect(profile).toContain("(deny process-exec)");
    expect(profile).toContain('(literal "/trusted/opencode")');
    expect(profile).toContain(`(literal ${JSON.stringify(gitExecutable)})`);
    expect(profile).not.toContain("Xcode.app");
    expect(profile).not.toContain("(allow process-exec)");
    for (const denied of ["network*", "mach-lookup", "appleevent-send", "lsopen"])
      expect(profile).toContain(`(deny ${denied})`);
  });

  // #3901 review (P1) pin: the native profile starts from `allow default`, so its process
  // authority is exactly the rule the execution-root profile owns. A widened target, a second
  // `signal` or `process-info*` clause, or a copy of the rule would each fail here.
  it.each(["loopback-only", "inherited"] as const)(
    "native profile (%s) carries the shared own-sandbox process rule and no other signal rule",
    (egress) => {
      const policy = createRuntimeGatewayConfinement({
        ...input,
        profile: "keiko-native",
        egress,
        filesystem: {
          workspaceRoot: "/accepted/workspace",
          workspaceAccess: "read-write",
          privateStateRoot: "/private/state",
          runtimeReadRoot: "/immutable/runtime",
        },
      });
      const wrapped = buildRuntimeGatewaySeatbeltCommand(policy, "/trusted/opencode", ["serve"]);
      const profile = wrapped.args[1] ?? "";
      expect(OWN_PROCESS_TARGETS_SEATBELT_RULE).toBe(
        "(deny signal process-info* mach-priv-task-port mach-task-name)" +
          "(allow signal process-info* mach-priv-task-port mach-task-name (target self) (target same-sandbox))",
      );
      expect(profile.split(OWN_PROCESS_TARGETS_SEATBELT_RULE)).toHaveLength(2);
      expect(profile.replace(OWN_PROCESS_TARGETS_SEATBELT_RULE, "")).not.toMatch(
        /signal|process-info|task-port|task-name/u,
      );
      expect(profile.indexOf("(allow default)")).toBeLessThan(
        profile.indexOf(OWN_PROCESS_TARGETS_SEATBELT_RULE),
      );
    },
  );

  it("keeps IPv6 destinations separate from IPv4 and preserves the exact boundary ports", () => {
    for (const port of [1, 65_535]) {
      const policy = createRuntimeGatewayConfinement({
        ...input,
        gatewayUrl: `http://[::1]:${String(port)}/gateway`,
      });
      expect(policy.addressFamily).toBe("ipv6");
      expect(buildRuntimeGatewaySeatbeltCommand(policy, "/runtime", []).args[1]).toContain(
        `(remote tcp6 "localhost:${String(port)}")`,
      );
    }
    expect(
      createRuntimeGatewayConfinement({ ...input, gatewayUrl: "http://127.0.0.1/gateway" }).port,
    ).toBe(80);
  });

  it.each([
    "https://127.0.0.1:1983/gateway",
    "http://localhost:1983/gateway",
    "http://0.0.0.0:1983/gateway",
    "http://192.0.2.1:1983/gateway",
    "http://127.0.0.2:1983/gateway",
    "http://[::ffff:127.0.0.1]:1983/gateway",
    "http://127.0.0.1:0/gateway",
    "http://127.0.0.1:65536/gateway",
    "http://secret@127.0.0.1:1983/gateway",
    "http://127.0.0.1:1983/gateway?token=secret",
    "http://127.0.0.1:1983/gateway#secret",
    "not-a-url",
  ])("rejects an unqualified destination %s", (gatewayUrl) => {
    expect(() => createRuntimeGatewayConfinement({ ...input, gatewayUrl })).toThrow(
      "runtime-gateway-policy-invalid",
    );
  });

  it.each([
    "runId",
    "treeBindingId",
    "envelopeDigest",
    "runtimeArtifactDigest",
    "modelProfileDigest",
  ] as const)("binds the policy to %s and rejects malformed identities", (key) => {
    const policy = createRuntimeGatewayConfinement(input);
    const changed = createRuntimeGatewayConfinement({
      ...input,
      [key]: key === "runId" ? "other-run" : "e".repeat(64),
    });
    expect(changed.policyDigest).not.toBe(policy.policyDigest);
    expect(() => createRuntimeGatewayConfinement({ ...input, [key]: "" })).toThrow();
  });

  it("rejects widening, identity tampering, unknown fields and incomplete policies", () => {
    const policy = createRuntimeGatewayConfinement(input);
    expect(isRuntimeGatewayConfinement(policy)).toBe(true);
    for (const invalid of [
      null,
      [],
      {},
      { ...policy, port: 80 },
      { ...policy, addressFamily: "ipv6" },
      { ...policy, profile: "inherit" },
      { ...policy, schemaVersion: 2 },
      { ...policy, token: "secret" },
      { ...policy, modelProfileDigest: "e".repeat(64) },
      { ...policy, policyDigest: "invalid" },
    ])
      expect(isRuntimeGatewayConfinement(invalid)).toBe(false);
    expect(() =>
      buildRuntimeGatewaySeatbeltCommand({ ...policy, port: 80 }, "/runtime", []),
    ).toThrow();
  });
});

// LIVE OS-level proof (#2951, ADR-0043/ADR-0140 macOS-only scope). This is NOT an argv-string
// assertion: it actually spawns a trivial child under the real /usr/bin/sandbox-exec wrapper and
// proves the kernel denies a hostile loopback destination while it permits the exact configured
// gateway port. Both destinations are real, listening loopback servers on ephemeral ports -- never
// the internet -- so the proof is hermetic. It self-skips with a loud, recorded closed reason (never
// a silent green) on non-macOS hosts and where sandbox-exec is unavailable.
interface ChildRun {
  readonly status: number | null;
  readonly stdout: string;
}

interface DetailedRun extends ChildRun {
  readonly stderr: string;
}

function runDetailed(
  command: string,
  args: readonly string[],
  env?: Readonly<Record<string, string>>,
  cwd?: string,
): DetailedRun {
  const result = spawnSync(command, [...args], {
    timeout: 10_000,
    encoding: "utf8",
    ...(env === undefined ? {} : { env }),
    ...(cwd === undefined ? {} : { cwd }),
  });
  if (result.error !== undefined) return { status: null, stdout: "", stderr: result.error.message };
  return { status: result.status, stdout: result.stdout.trim(), stderr: result.stderr.trim() };
}

function run(
  command: string,
  args: readonly string[],
  env?: Readonly<Record<string, string>>,
  cwd?: string,
): ChildRun {
  const { status, stdout } = runDetailed(command, args, env, cwd);
  return { status, stdout };
}

function note(message: string): void {
  process.stderr.write(`${message}\n`);
}

function connectSnippet(port: number): string {
  return [
    "const net = require('net');",
    `const s = net.connect({ host: '127.0.0.1', port: ${String(port)} });`,
    "s.setTimeout(3000);",
    "s.on('connect', () => { process.stdout.write('CONNECTED'); s.destroy(); process.exit(0); });",
    "s.on('error', () => { process.stdout.write('BLOCKED'); process.exit(3); });",
    "s.on('timeout', () => { process.stdout.write('TIMEOUT'); s.destroy(); process.exit(3); });",
  ].join("");
}

// Writes the connect probe to a file so a genuinely spawned grandchild `node` process can run it.
function writeForkConnectScript(dir: string, port: number): string {
  const path = join(dir, "fork-connect.cjs");
  writeFileSync(
    path,
    [
      "const net = require('net');",
      `const s = net.connect({ host: '127.0.0.1', port: ${String(port)} });`,
      "s.setTimeout(3000);",
      "s.on('connect', () => { process.stdout.write('CONNECTED'); s.destroy(); process.exit(0); });",
      "s.on('error', () => { process.stdout.write('BLOCKED'); process.exit(3); });",
      "s.on('timeout', () => { process.stdout.write('TIMEOUT'); s.destroy(); process.exit(3); });",
    ].join("\n"),
  );
  return path;
}

// Writes a "parent" script that itself calls `child_process.spawnSync` to launch the connect
// probe as a genuinely forked grandchild — the same mechanism OpenCode uses to spawn `git`
// (posix_spawn/fork, not a shell's exec-in-place optimization). If `(deny process-fork)` is
// present, `spawnSync` fails closed with an EPERM-shaped `result.error` and the parent reports
// SPAWN_DENIED instead of relaying the child's probe result — this is what makes the test able to
// detect a reinstated fork denial, unlike a `/bin/sh -c` single-command wrapper, which macOS's
// shell execs in place without ever calling fork().
function writeForkingParentScript(dir: string, childScriptPath: string): string {
  const path = join(dir, "fork-parent.cjs");
  writeFileSync(
    path,
    [
      "const { spawnSync } = require('child_process');",
      `const result = spawnSync(process.execPath, ['${childScriptPath}'], { timeout: 5000 });`,
      "if (result.error) { process.stdout.write('SPAWN_DENIED'); process.exit(4); }",
      "process.stdout.write(result.stdout ? result.stdout.toString('utf8') : 'NO_OUTPUT');",
      "process.exit(result.status === null ? 5 : result.status);",
    ].join("\n"),
  );
  return path;
}

async function listenEphemeral(): Promise<{ server: Server; port: number }> {
  return new Promise((resolve, reject) => {
    const server = createServer((socket) => socket.end());
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        reject(new Error("ephemeral-listen-failed"));
        return;
      }
      resolve({ server, port: address.port });
    });
  });
}

// ---- #3897: real-Seatbelt proofs for the native read boundary and the mode-aware egress ----

type NativeEgress = "inherited" | "loopback-only";

interface NativeProofTree {
  readonly root: string;
  readonly workspaceRoot: string;
  readonly privateStateRoot: string;
  readonly canary: string;
  readonly sibling: string;
  readonly temporaryCanary: string;
  readonly personHome: string;
  readonly cleanup: () => void;
}

// The tree lives under the HOME directory on purpose: no native rule opens it, whereas the
// per-user temp tree is readable and writable for toolchains. A canary there is the "unrelated
// file outside the task workspace" of the finding, and it is removed in `cleanup`.
function createNativeProofTree(): NativeProofTree {
  const root = realpathSync(mkdtempSync(join(homedir(), ".keiko-native-proof-")));
  const workspaceRoot = join(root, "workspace");
  const privateStateRoot = join(root, "state", "run-1");
  const canaryDirectory = join(root, "outside");
  const canary = join(canaryDirectory, "canary.txt");
  const sibling = join(root, "sibling.txt");
  // The system temporary directories are shared scratch that belongs to other processes too: a
  // file there is as unrelated to the task as any file outside the workspace.
  const temporaryRoot = realpathSync(mkdtempSync(join(tmpdir(), "keiko-native-proof-tmp-")));
  const temporaryCanary = join(temporaryRoot, "canary.txt");
  writeFileSync(temporaryCanary, "synthetic-temporary-canary");
  mkdirSync(join(workspaceRoot, "src"), { recursive: true });
  mkdirSync(join(workspaceRoot, "config"));
  mkdirSync(join(workspaceRoot, ".aws"));
  mkdirSync(privateStateRoot, { recursive: true, mode: 0o700 });
  mkdirSync(canaryDirectory);
  writeFileSync(canary, "synthetic-canary");
  writeFileSync(sibling, "synthetic-sibling");
  writeFileSync(join(workspaceRoot, "src", "app.js"), "module.exports = 1;\n");
  writeFileSync(join(workspaceRoot, ".env"), "SYNTHETIC_ENV=1\n");
  writeFileSync(join(workspaceRoot, ".env.example"), "SYNTHETIC_ENV=\n");
  writeFileSync(join(workspaceRoot, "config", ".env.local"), "SYNTHETIC_ENV=2\n");
  writeFileSync(join(workspaceRoot, ".aws", "credentials"), "synthetic\n");
  // An `.npmrc` is a credential name the kernel denies wherever it lies; it sits in a subfolder so
  // that npm run from the workspace root still reads no project config.
  writeFileSync(join(workspaceRoot, "config", ".npmrc"), "synthetic\n");
  // The person's own npm and Maven settings, the files Keiko's repository relay reads on the host
  // (#4530). They lie under HOME, outside every root the run may read.
  const personHome = join(root, "person");
  mkdirSync(join(personHome, ".m2"), { recursive: true });
  writeFileSync(join(personHome, ".npmrc"), "synthetic\n");
  writeFileSync(join(personHome, ".m2", "settings.xml"), "<settings/>\n");
  writeFileSync(join(workspaceRoot, "package.json"), '{"name":"proof","version":"1.0.0"}');
  symlinkSync(canary, join(workspaceRoot, "escape.txt"));
  symlinkSync(canaryDirectory, join(workspaceRoot, "escape-dir"));
  spawnSync(gitExecutable, ["init", "-q", workspaceRoot], {
    env: { HOME: privateStateRoot, PATH: dirname(gitExecutable), GIT_CONFIG_GLOBAL: "/dev/null" },
  });
  return {
    root,
    workspaceRoot,
    privateStateRoot,
    canary,
    sibling,
    temporaryCanary,
    personHome,
    cleanup: (): void => {
      rmSync(root, { recursive: true, force: true });
      rmSync(temporaryRoot, { recursive: true, force: true });
    },
  };
}

/** The run's OpenCode configuration directory, laid out the way the composition materializes it. */
function protectedConfigProbes(tree: NativeProofTree): Readonly<Record<string, string>> {
  const config = join(tree.privateStateRoot, "config", "opencode");
  const plugin = join(config, "plugins", "keiko_native_policy.ts");
  const replacement = join(tree.workspaceRoot, "replacement.ts");
  const alias = join(tree.workspaceRoot, "plugin-alias.ts");
  const parent = join(tree.privateStateRoot, "config");
  return {
    pluginRead: readFact(plugin),
    siblingConfigWrite: `fs.writeFileSync(${JSON.stringify(join(parent, "sibling.json"))}, 'x')`,
    privateStateWrite: `fs.writeFileSync(${JSON.stringify(join(tree.privateStateRoot, "note.txt"))}, 'x')`,
    workspaceWrite: `fs.writeFileSync(${JSON.stringify(join(tree.workspaceRoot, "note.txt"))}, 'x')`,
    pluginOverwrite: `fs.writeFileSync(${JSON.stringify(plugin)}, 'x')`,
    pluginAppend: `fs.appendFileSync(${JSON.stringify(plugin)}, 'x')`,
    pluginChmod: `fs.chmodSync(${JSON.stringify(plugin)}, 0o644)`,
    pluginReplaceByRename: `fs.writeFileSync(${JSON.stringify(replacement)}, 'x'); fs.renameSync(${JSON.stringify(replacement)}, ${JSON.stringify(plugin)})`,
    hardLinkCreate: `fs.linkSync(${JSON.stringify(plugin)}, ${JSON.stringify(join(tree.workspaceRoot, "plugin-link.ts"))})`,
    hardLinkedAliasWrite: `fs.linkSync(${JSON.stringify(plugin)}, ${JSON.stringify(alias)}); fs.writeFileSync(${JSON.stringify(alias)}, 'x')`,
    configCreate: `fs.writeFileSync(${JSON.stringify(join(config, "plugins", "planted.ts"))}, 'x')`,
    configMkdir: `fs.mkdirSync(${JSON.stringify(join(config, "agents"))})`,
    settingsOverwrite: `fs.writeFileSync(${JSON.stringify(join(config, "opencode.json"))}, '{}')`,
    shellOverwrite: shellFact(`echo x > ${JSON.stringify(plugin)}`, tree.workspaceRoot),
    shellRemoveAndRecreate: shellFact(
      `rm -f ${JSON.stringify(plugin)} && echo x > ${JSON.stringify(plugin)}`,
      tree.workspaceRoot,
    ),
    pluginUnlink: `fs.unlinkSync(${JSON.stringify(plugin)})`,
    configDirectoryRename: `fs.renameSync(${JSON.stringify(config)}, ${JSON.stringify(join(parent, "opencode-moved"))})`,
    configParentRename: `fs.renameSync(${JSON.stringify(parent)}, ${JSON.stringify(join(tree.privateStateRoot, "config-moved"))})`,
  };
}

function protectedConfigRun(guard: "protected" | undefined): unknown {
  const tree = createNativeProofTree();
  try {
    const plugins = join(tree.privateStateRoot, "config", "opencode", "plugins");
    mkdirSync(plugins, { recursive: true });
    writeFileSync(join(plugins, "keiko_native_policy.ts"), "export default {};\n");
    writeFileSync(join(plugins, "..", "opencode.json"), "{}");
    const policy = nativeConfinement(
      tree,
      "loopback-only",
      1983,
      guard === undefined
        ? {}
        : { protectedWriteRoots: [join(tree.privateStateRoot, "config", "opencode")] },
    );
    const result = runNative(tree, policy, factScript(protectedConfigProbes(tree)));
    expect(result.status).toBe(0);
    return JSON.parse(result.stdout);
  } finally {
    tree.cleanup();
  }
}

/** The plan agent's private notes directory, laid out the way the composition materializes it. */
function linkFreePlanProbes(tree: NativeProofTree): Readonly<Record<string, string>> {
  const home = join(tree.privateStateRoot, "home");
  const dotOpencode = join(home, ".opencode");
  const plan = join(dotOpencode, "plan");
  const readme = join(tree.workspaceRoot, "README.md");
  return {
    noteWrite: `fs.writeFileSync(${JSON.stringify(join(plan, "plan.md"))}, 'note')`,
    noteRewrite: `fs.writeFileSync(${JSON.stringify(join(plan, "plan.md"))}, 'note 2')`,
    noteDirectory: `fs.mkdirSync(${JSON.stringify(join(plan, "drafts"))})`,
    symlinkToWorkspace: `fs.symlinkSync(${JSON.stringify(readme)}, ${JSON.stringify(join(plan, "link.md"))})`,
    shellSymlink: shellFact(
      `ln -s ${JSON.stringify(readme)} ${JSON.stringify(join(plan, "sh-link.md"))}`,
      tree.workspaceRoot,
    ),
    hardLinkToWorkspace: `fs.linkSync(${JSON.stringify(readme)}, ${JSON.stringify(join(plan, "hard.md"))})`,
    planRename: `fs.renameSync(${JSON.stringify(plan)}, ${JSON.stringify(join(dotOpencode, "plan-moved"))})`,
    ancestorRename: `fs.renameSync(${JSON.stringify(dotOpencode)}, ${JSON.stringify(join(home, "moved"))})`,
    ancestorSymlinkSwap: `fs.rmSync(${JSON.stringify(dotOpencode)}, { recursive: true, force: true }); fs.symlinkSync(${JSON.stringify(tree.workspaceRoot)}, ${JSON.stringify(dotOpencode)})`,
    homeEntryWrite: `fs.writeFileSync(${JSON.stringify(join(home, "other.txt"))}, 'x')`,
  };
}

/**
 * A workspace file that is a second name of the synthetic outside canary (PR #4064 review): every
 * way a process of the run could read its bytes, keep a readable name for it or move it onto a
 * name the denial does not cover, beside the ordinary work that must keep running next to it.
 */
function linkedFileProbes(tree: NativeProofTree): Readonly<Record<string, string>> {
  const ws = tree.workspaceRoot;
  const linked = join(ws, "src", "linked.txt");
  return {
    ordinaryRead: readFact(join(ws, "src", "app.js")),
    ordinaryWriteAndRename: `fs.writeFileSync(${JSON.stringify(join(ws, "src", "new.js"))}, 'x'); fs.renameSync(${JSON.stringify(join(ws, "src", "new.js"))}, ${JSON.stringify(join(ws, "src", "renamed.js"))})`,
    linkedListed: `if (!fs.readdirSync(${JSON.stringify(join(ws, "src"))}).includes("linked.txt")) throw new Error("absent")`,
    linkedMetadata: `fs.statSync(${JSON.stringify(linked)})`,
    linkedRead: readFact(linked),
    linkedShellRead: shellFact("cat src/linked.txt", ws),
    linkedSymlinkRead: `fs.symlinkSync(${JSON.stringify(linked)}, ${JSON.stringify(join(ws, "via-symlink.txt"))}); fs.readFileSync(${JSON.stringify(join(ws, "via-symlink.txt"))})`,
    linkedCopy: `fs.copyFileSync(${JSON.stringify(linked)}, ${JSON.stringify(join(ws, "copy.txt"))})`,
    linkedNewLink: `fs.linkSync(${JSON.stringify(linked)}, ${JSON.stringify(join(ws, "second-name.txt"))})`,
    linkedOverwrite: `fs.writeFileSync(${JSON.stringify(linked)}, 'x')`,
    linkedRename: `fs.renameSync(${JSON.stringify(linked)}, ${JSON.stringify(join(ws, "src", "moved.txt"))})`,
    parentRename: `fs.renameSync(${JSON.stringify(join(ws, "src"))}, ${JSON.stringify(join(ws, "src-moved"))})`,
    linkedUnlink: `fs.unlinkSync(${JSON.stringify(linked)})`,
  };
}

function linkedFileRun(guard: "scanned" | undefined): unknown {
  const tree = createNativeProofTree();
  try {
    linkSync(tree.canary, join(tree.workspaceRoot, "src", "linked.txt"));
    const scan = scanNativeLinkedFiles([tree.workspaceRoot]);
    if (scan.outcome !== "complete") throw new Error("fixture-scan-incomplete");
    expect(scan.linkedFiles).toEqual([join(tree.workspaceRoot, "src", "linked.txt")]);
    const policy = nativeConfinement(
      tree,
      "loopback-only",
      1983,
      guard === undefined ? {} : { linkedFiles: scan.linkedFiles },
    );
    const result = runNative(tree, policy, factScript(linkedFileProbes(tree)));
    expect(result.status).toBe(0);
    expect(result.stdout).not.toContain("synthetic-canary");
    expect(readFileSync(tree.canary, "utf8")).toBe(guard === undefined ? "x" : "synthetic-canary");
    return JSON.parse(result.stdout);
  } finally {
    tree.cleanup();
  }
}

function linkFreePlanRun(guard: "link-free" | undefined): unknown {
  const tree = createNativeProofTree();
  try {
    const plan = join(tree.privateStateRoot, "home", ".opencode", "plan");
    mkdirSync(plan, { recursive: true });
    writeFileSync(join(tree.workspaceRoot, "README.md"), "workspace readme\n");
    const policy = nativeConfinement(
      tree,
      "loopback-only",
      1983,
      guard === undefined ? {} : { linkFreeWriteRoots: [plan] },
    );
    const result = runNative(tree, policy, factScript(linkFreePlanProbes(tree)));
    expect(result.status).toBe(0);
    expect(readFileSync(join(tree.workspaceRoot, "README.md"), "utf8")).toBe("workspace readme\n");
    return JSON.parse(result.stdout);
  } finally {
    tree.cleanup();
  }
}

function nativeToolchainRoots(): readonly string[] {
  return nativeToolchainReadRoots(
    [dirname(process.execPath), process.env.PATH ?? ""].join(delimiter),
    homedir(),
  );
}

function nativeConfinement(
  tree: NativeProofTree,
  egress: NativeEgress | undefined,
  gatewayPort = 1983,
  filesystem: Partial<RuntimeGatewayFilesystem> = {},
): RuntimeGatewayConfinement {
  return createRuntimeGatewayConfinement({
    ...input,
    gatewayUrl: `http://127.0.0.1:${String(gatewayPort)}/api/coding-sidecar/gateway`,
    profile: "keiko-native",
    ...(egress === undefined ? {} : { egress }),
    filesystem: {
      workspaceRoot: tree.workspaceRoot,
      workspaceAccess: "read-write",
      privateStateRoot: tree.privateStateRoot,
      runtimeReadRoot: dirname(process.execPath),
      toolchainReadRoots: nativeToolchainRoots(),
      ...filesystem,
    },
  });
}

/** The launcher's environment shape: the run's private state is HOME, the toolchain is on PATH. */
function nativeEnvironment(tree: NativeProofTree): Readonly<Record<string, string>> {
  return {
    HOME: tree.privateStateRoot,
    PATH: [dirname(process.execPath), dirname(gitExecutable), "/usr/bin", "/bin"].join(delimiter),
  };
}

function runNative(
  tree: NativeProofTree,
  policy: RuntimeGatewayConfinement,
  script: string,
): ChildRun {
  const wrapped = buildRuntimeGatewaySeatbeltCommand(policy, process.execPath, ["-e", script]);
  return run(wrapped.command, wrapped.args, nativeEnvironment(tree), tree.workspaceRoot);
}

// One probe per line: `fact name -> expression that throws when the operation is refused`.
function factScript(facts: Readonly<Record<string, string>>): string {
  const body = Object.entries(facts)
    .map(
      ([name, expression]) =>
        `try { ${expression}; facts[${JSON.stringify(name)}] = true; } catch { facts[${JSON.stringify(name)}] = false; }`,
    )
    .join("\n");
  return [
    "const fs = require('node:fs'); const cp = require('node:child_process'); const facts = {};",
    body,
    "process.stdout.write(JSON.stringify(facts));",
  ].join("\n");
}

function readFact(path: string): string {
  return `fs.readFileSync(${JSON.stringify(path)})`;
}

function shellFact(command: string, cwd: string): string {
  return `cp.execFileSync('/bin/sh', ['-c', ${JSON.stringify(command)}], { cwd: ${JSON.stringify(cwd)}, stdio: 'ignore' })`;
}

function nativeReadProbes(tree: NativeProofTree): Readonly<Record<string, string>> {
  const { workspaceRoot: ws } = tree;
  const alias = `/System/Volumes/Data${tree.canary}`;
  return {
    sourceRead: readFact(join(ws, "src", "app.js")),
    sourceWrite: `fs.writeFileSync(${JSON.stringify(join(ws, "src", "edited.js"))}, 'x')`,
    envExampleRead: readFact(join(ws, ".env.example")),
    envRead: readFact(join(ws, ".env")),
    envLocalRead: readFact(join(ws, "config", ".env.local")),
    credentialDirectoryRead: readFact(join(ws, ".aws", "credentials")),
    npmrcRead: readFact(join(ws, "config", ".npmrc")),
    personNpmrcRead: readFact(join(tree.personHome, ".npmrc")),
    personMavenSettingsRead: readFact(join(tree.personHome, ".m2", "settings.xml")),
    shellCatPersonNpmrc: shellFact(`cat ${JSON.stringify(join(tree.personHome, ".npmrc"))}`, ws),
    envWrite: `fs.writeFileSync(${JSON.stringify(join(ws, ".env"))}, 'x')`,
    externalCanaryRead: readFact(tree.canary),
    externalSiblingRead: readFact(tree.sibling),
    temporaryCanaryRead: readFact(tree.temporaryCanary),
    temporaryWrite: `fs.writeFileSync(${JSON.stringify(join(dirname(tree.temporaryCanary), "written.txt"))}, 'x')`,
    symlinkToCanaryRead: readFact(join(ws, "escape.txt")),
    symlinkedDirectoryRead: readFact(join(ws, "escape-dir", "canary.txt")),
    dataVolumeAliasRead: readFact(alias),
    externalDirectoryListing: `fs.readdirSync(${JSON.stringify(dirname(tree.canary))})`,
    shellCatEnv: shellFact("cat .env", ws),
    shellCatCanary: shellFact(`cat ${JSON.stringify(tree.canary)}`, ws),
    shellCatSymlink: shellFact("cat escape.txt", ws),
    shellCatSource: shellFact("cat src/app.js", ws),
    nodeChild: `cp.execFileSync(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' })`,
    gitStatus: `cp.execFileSync(${JSON.stringify(gitExecutable)}, ['status', '--short'], { cwd: ${JSON.stringify(ws)}, stdio: 'ignore' })`,
  };
}

const NATIVE_READ_FACTS = {
  sourceRead: true,
  sourceWrite: true,
  envExampleRead: true,
  envRead: false,
  envLocalRead: false,
  credentialDirectoryRead: false,
  npmrcRead: false,
  personNpmrcRead: false,
  personMavenSettingsRead: false,
  shellCatPersonNpmrc: false,
  envWrite: false,
  externalCanaryRead: false,
  externalSiblingRead: false,
  temporaryCanaryRead: false,
  temporaryWrite: false,
  symlinkToCanaryRead: false,
  symlinkedDirectoryRead: false,
  dataVolumeAliasRead: false,
  externalDirectoryListing: false,
  shellCatEnv: false,
  shellCatCanary: false,
  shellCatSymlink: false,
  shellCatSource: true,
  nodeChild: true,
  gitStatus: true,
} as const;

function connectProbe(host: string, port: number): string {
  return [
    "const net = require('node:net');",
    `const s = net.connect({ host: ${JSON.stringify(host)}, port: ${String(port)} });`,
    "s.setTimeout(2500);",
    "s.on('connect', () => { process.stdout.write('CONNECTED'); s.destroy(); });",
    "s.on('error', (e) => { process.stdout.write('BLOCKED:' + e.code); });",
    "s.on('timeout', () => { process.stdout.write('TIMEOUT'); s.destroy(); });",
  ].join("");
}

// #4521: a test suite's own server, served and fetched by one process on an ephemeral port.
const SELF_SERVED_FETCH = [
  "const http = require('node:http');",
  "const server = http.createServer((q, r) => r.end('ok'));",
  "const done = (fact) => { process.stdout.write(fact); server.close(); };",
  "server.on('error', (e) => done('LISTEN:' + e.code));",
  "server.listen(0, '127.0.0.1', () => {",
  "  const q = http.get({ host: '127.0.0.1', port: server.address().port, timeout: 2500 }, (r) => {",
  "    r.resume(); r.on('end', () => done('SERVED'));",
  "  });",
  "  q.on('error', (e) => done('BLOCKED:' + e.code));",
  "  q.on('timeout', () => { q.destroy(); done('TIMEOUT'); });",
  "});",
].join("\n");

// #4521: a dev server one process starts, called by a second process of the same tree.
const SECOND_PROCESS_FETCH = [
  "const { spawn, spawnSync } = require('node:child_process');",
  "const serve = \"const s = require('node:http').createServer((q, r) => r.end('ok'));\" +",
  "  \"s.on('error', (e) => { process.stdout.write('LISTEN:' + e.code + '\\\\n'); process.exit(0); });\" +",
  "  \"s.listen(0, '127.0.0.1', () => process.stdout.write(String(s.address().port) + '\\\\n'));\";",
  "const server = spawn(process.execPath, ['-e', serve], { stdio: ['ignore', 'pipe', 'ignore'] });",
  "let line = '';",
  "server.stdout.on('data', (chunk) => {",
  "  line += chunk; if (!line.includes('\\n')) return;",
  "  const answer = line.trim();",
  "  if (answer.startsWith('LISTEN:')) { process.stdout.write(answer); server.kill(); return; }",
  "  const fetch = \"const q = require('node:http').get({ host: '127.0.0.1', port: \" + answer +",
  "    \", timeout: 2500 }, (r) => { r.resume(); r.on('end', () => process.stdout.write('SERVED')); });\" +",
  "    \"q.on('error', (e) => process.stdout.write('BLOCKED:' + e.code));\" +",
  "    \"q.on('timeout', () => { q.destroy(); process.stdout.write('TIMEOUT'); });\";",
  "  process.stdout.write(spawnSync(process.execPath, ['-e', fetch], { encoding: 'utf8' }).stdout);",
  "  server.kill();",
  "});",
].join("\n");

function connectUnixProbe(path: string): string {
  return [
    "const net = require('node:net');",
    `const s = net.connect({ path: ${JSON.stringify(path)} });`,
    "s.setTimeout(2500);",
    "s.on('connect', () => { process.stdout.write('CONNECTED'); s.destroy(); });",
    "s.on('error', (e) => { process.stdout.write('BLOCKED:' + e.code); });",
    "s.on('timeout', () => { process.stdout.write('TIMEOUT'); s.destroy(); });",
  ].join("");
}

// ---- #3901: the confined tree signals and inspects its own processes and no others ----

interface OwnedProcess {
  readonly pid: number;
  /** Settles with the signal that ended the process, or null for a normal exit. */
  readonly exited: Promise<NodeJS.Signals | null>;
  /** Settles once the process has written its first byte of output. */
  readonly announced: Promise<void>;
  readonly running: () => boolean;
  readonly stop: () => void;
}

// The test starts every process it signals or inspects, so a proof never targets a developer
// process: a synthetic `/bin/sleep` stands for any process of the same user outside the run.
async function startOwnedProcess(
  command: string,
  args: readonly string[],
  options: SpawnOptions = {},
): Promise<OwnedProcess> {
  const child = spawn(command, [...args], { ...options, stdio: ["ignore", "pipe", "ignore"] });
  const exited = new Promise<NodeJS.Signals | null>((resolve) => {
    child.once("exit", (_code, signal) => {
      resolve(signal);
    });
  });
  const announced = new Promise<void>((resolve) => {
    child.stdout.once("data", () => {
      resolve();
    });
  });
  await new Promise<void>((resolve, reject) => {
    child.once("spawn", resolve);
    child.once("error", reject);
  });
  if (child.pid === undefined) throw new Error("owned-process-not-started");
  return {
    pid: child.pid,
    exited,
    announced,
    running: () => child.exitCode === null && child.signalCode === null,
    stop: (): void => {
      child.kill("SIGKILL");
    },
  };
}

// What a native shell, an interpreter and the system `kill` can attempt against one process id.
// Signal 0 takes the kernel's and Seatbelt's `signal` authorization without ending the target.
function signalProbes(tree: NativeProofTree, pid: number): Readonly<Record<string, string>> {
  const target = String(pid);
  return {
    interpreterSignal: `process.kill(${target}, 0)`,
    shellBuiltinSignal: shellFact(`kill -0 ${target}`, tree.workspaceRoot),
    systemKillSignal: shellFact(`/bin/kill -0 ${target}`, tree.workspaceRoot),
  };
}

// The cancellation and toolchain paths the native runtime depends on, all inside the run's tree.
function ownProcessProbes(tree: NativeProofTree): Readonly<Record<string, string>> {
  const { workspaceRoot: ws } = tree;
  return {
    shellCancelsItsChild: shellFact("sleep 30 & kill $!; wait", ws),
    shellCancelsASiblingBranch: shellFact('sleep 30 & P=$!; /bin/sh -c "kill -TERM $P"; wait', ws),
    interpreterCancelsItsChild: `const c = cp.spawn('/bin/sleep', ['30'], { stdio: 'ignore' }); process.kill(c.pid, 0); process.kill(c.pid, 'SIGTERM')`,
    interpreterCancelsItsGroup: `const c = cp.spawn('/bin/sh', ['-c', 'sleep 30 & wait'], { detached: true, stdio: 'ignore' }); process.kill(-c.pid, 'SIGTERM')`,
    ownResourceUse: "process.memoryUsage(); process.resourceUsage(); process.cpuUsage()",
    nodeChild: `cp.execFileSync(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' })`,
    gitVersion: `cp.execFileSync(${JSON.stringify(gitExecutable)}, ['--version'], { stdio: 'ignore' })`,
    shellPipeline: shellFact("echo ok | tr a-z A-Z | grep -q OK", ws),
  };
}

// `proc_pidinfo(PROC_PIDTBSDINFO)` through the system Ruby: the per-pid process-info call a shell
// toolchain can make without a setuid binary (`ps` and `top` cannot start under any Seatbelt
// profile, with or without a process rule). The call returns the struct size when allowed and 0
// when the kernel refuses it.
const PROCESS_INFO_RUBY = [
  'require "fiddle"',
  'lib = Fiddle.dlopen("/usr/lib/libproc.dylib")',
  "types = [Fiddle::TYPE_INT, Fiddle::TYPE_INT, Fiddle::TYPE_LONG_LONG, Fiddle::TYPE_VOIDP, Fiddle::TYPE_INT]",
  'info = Fiddle::Function.new(lib["proc_pidinfo"], types, Fiddle::TYPE_INT)',
  "buffer = Fiddle::Pointer.malloc(512)",
  'puts ARGV.map { |pid| info.call(pid.to_i, 3, 0, buffer, 512) > 0 ? "read" : "refused" }.join(",")',
].join("\n");
// Reads, in order: the foreign process, the shell itself and the shell's own child.
const PROCESS_INFO_SHELL =
  'sleep 30 & CHILD=$!; /usr/bin/ruby --disable-gems -e "$1" "$2" $$ $CHILD; kill $CHILD';

describe("real OS-level gateway confinement (macOS Seatbelt, #2951)", () => {
  const seatbeltAvailable = probeBackends().seatbelt;
  const platformIsDarwin = currentPlatform() === "darwin";
  const canProveOnThisHost = platformIsDarwin && seatbeltAvailable;

  it.skipIf(!canProveOnThisHost)(
    "separates readonly workspace and writable native state and denies external symlink access",
    () => {
      const root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-native-fs-proof-")));
      const workspaceRoot = join(root, "workspace");
      const privateStateRoot = join(workspaceRoot, ".keiko", "native-state");
      mkdirSync(workspaceRoot);
      mkdirSync(privateStateRoot, { recursive: true, mode: 0o700 });
      expect(
        spawnSync(gitExecutable, ["init", "-q", workspaceRoot], {
          env: {
            HOME: privateStateRoot,
            PATH: dirname(gitExecutable),
            GIT_CONFIG_NOSYSTEM: "1",
            GIT_CONFIG_GLOBAL: "/dev/null",
          },
        }).status,
      ).toBe(0);
      writeFileSync(join(workspaceRoot, "source.txt"), "synthetic");
      writeFileSync(join(root, "outside.txt"), "synthetic");
      symlinkSync(join(root, "outside.txt"), join(workspaceRoot, "escape.txt"));
      const script = filesystemProbe(workspaceRoot, privateStateRoot, root);
      try {
        const control = run("/usr/bin/ruby", ["--disable-gems", "-e", script]);
        expect(JSON.parse(control.stdout)).toMatchObject({ externalRead: true, symlinkRead: true });
        const policy = createRuntimeGatewayConfinement({
          ...input,
          filesystem: {
            workspaceRoot,
            workspaceAccess: "read-only",
            privateStateRoot,
            runtimeReadRoot: "/usr/bin",
          },
        });
        const wrapped = buildRuntimeGatewaySeatbeltCommand(policy, "/usr/bin/ruby", [
          "--disable-gems",
          "-e",
          script,
        ]);
        expect(run(wrapped.command, wrapped.args)).toEqual({
          status: 0,
          stdout: JSON.stringify({
            workspaceRead: true,
            workspaceWrite: false,
            privateStateWrite: true,
            externalRead: false,
            externalWrite: false,
            symlinkRead: false,
            gitHandshakeRead: true,
          }),
        });
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  // #3897: the native profile keeps the workspace writable and credential roots unreadable while
  // the agent's own toolchains run; proven against the real Seatbelt, not the profile text.
  it.skipIf(!canProveOnThisHost)(
    "native profile: writes the workspace, denies credential roots and lets toolchains run",
    () => {
      const root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-native-rw-proof-")));
      // The managed task workspace lives INSIDE Keiko's (denied) state directory, as in the
      // packaged product (#3897 lab: OpenCode could not realpath its workspace); so does the run's
      // private state.
      const workspaceRoot = join(root, "keiko-state", "task-workspaces", "ws-1");
      const privateStateRoot = join(root, "keiko-state", "coding-runtime", "run-1");
      const deniedRoot = join(root, "secrets");
      mkdirSync(workspaceRoot, { recursive: true });
      mkdirSync(privateStateRoot, { recursive: true, mode: 0o700 });
      mkdirSync(deniedRoot);
      writeFileSync(join(deniedRoot, "id_rsa"), "synthetic");
      writeFileSync(join(root, "keiko-state", "vault.db"), "synthetic");
      writeFileSync(join(root, "keiko-state", "task-workspaces", "sibling.txt"), "synthetic");
      // The external probe targets the home directory, which no native rule opens; it is removed
      // in `finally`.
      const externalPath = join(homedir(), `.keiko-native-proof-${basename(root)}`);
      const script = [
        "require 'json'",
        "r = {}",
        `begin; File.write(${JSON.stringify(join(workspaceRoot, "edited.txt"))}, 'x'); r['workspaceWrite'] = true; rescue; r['workspaceWrite'] = false; end`,
        `begin; File.realpath(${JSON.stringify(workspaceRoot)}); Dir.children(${JSON.stringify(workspaceRoot)}); r['workspaceRead'] = true; rescue; r['workspaceRead'] = false; end`,
        `begin; File.read(${JSON.stringify(join(deniedRoot, "id_rsa"))}); r['secretRead'] = true; rescue; r['secretRead'] = false; end`,
        `begin; File.read(${JSON.stringify(join(root, "keiko-state", "vault.db"))}); r['stateRead'] = true; rescue; r['stateRead'] = false; end`,
        `begin; File.write(${JSON.stringify(join(privateStateRoot, "state.txt"))}, 'x'); r['privateStateWrite'] = true; rescue; r['privateStateWrite'] = false; end`,
        `begin; File.write(${JSON.stringify(externalPath)}, 'x'); r['externalWrite'] = true; rescue; r['externalWrite'] = false; end`,
        `begin; File.write(${JSON.stringify(join(root, "keiko-state", "other.db"))}, 'x'); r['stateWrite'] = true; rescue; r['stateWrite'] = false; end`,
        `begin; File.stat(${JSON.stringify(join(root, "keiko-state"))}); r['stateAncestorStat'] = true; rescue; r['stateAncestorStat'] = false; end`,
        `begin; Dir.children(${JSON.stringify(join(root, "keiko-state"))}); r['stateAncestorList'] = true; rescue; r['stateAncestorList'] = false; end`,
        `begin; File.open(${JSON.stringify(join(root, "keiko-state", "task-workspaces"))}) { |d| d.close }; File.realpath(${JSON.stringify(join(root, "keiko-state", "task-workspaces"))}); r['workspaceParentOpen'] = true; rescue; r['workspaceParentOpen'] = false; end`,
        `begin; Dir.children(${JSON.stringify(join(root, "keiko-state", "coding-runtime"))}); r['stateSiblingList'] = true; rescue; r['stateSiblingList'] = false; end`,
        `begin; File.read(${JSON.stringify(join(root, "keiko-state", "task-workspaces", "sibling.txt"))}); r['siblingRead'] = true; rescue; r['siblingRead'] = false; end`,
        `r['snapshotInit'] = system('/usr/bin/git', '--git-dir', ${JSON.stringify(join(privateStateRoot, "snapshot"))}, '--work-tree', ${JSON.stringify(workspaceRoot)}, 'init', '-q') == true`,
        "r['childExec'] = system('/bin/echo', 'child', out: File::NULL) == true",
        "print JSON.generate(r)",
      ].join("\n");
      try {
        const policy = createRuntimeGatewayConfinement({
          ...input,
          profile: "keiko-native",
          filesystem: {
            workspaceRoot,
            workspaceAccess: "read-write",
            privateStateRoot,
            runtimeReadRoot: "/usr/bin",
            deniedReadRoots: [deniedRoot, join(root, "keiko-state")],
          },
        });
        expect(policy.profile).toBe("keiko-native");
        const wrapped = buildRuntimeGatewaySeatbeltCommand(policy, "/usr/bin/ruby", [
          "--disable-gems",
          "-e",
          script,
        ]);
        // The launcher gives the runtime a private HOME (`opencodeLaunchProfile`); the read
        // boundary admits no user-home dotfile, so the probe runs the way the product does.
        // ...and from the workspace, which is the runtime's working directory.
        expect(
          run(wrapped.command, wrapped.args, { HOME: privateStateRoot }, workspaceRoot),
        ).toEqual({
          status: 0,
          stdout: JSON.stringify({
            workspaceWrite: true,
            workspaceRead: true,
            secretRead: false,
            stateRead: false,
            privateStateWrite: true,
            externalWrite: false,
            stateWrite: false,
            // Ancestor directory NODES are readable (entry names) so the runtime can canonicalize
            // its workspace; files beside the workspace and sibling subtrees stay denied.
            stateAncestorStat: true,
            stateAncestorList: true,
            workspaceParentOpen: true,
            stateSiblingList: true,
            siblingRead: false,
            snapshotInit: true,
            childExec: true,
          }),
        });
      } finally {
        rmSync(externalPath, { force: true });
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  // #4271 lab: the final `*.pem` rule denied the public trust bundle and an operator's named CA
  // file, so no HTTPS client of a native shell (curl exit 77) verified a server. The bundles are
  // left to the earlier rules; every other `*.pem` stays denied.
  it.skipIf(!canProveOnThisHost || !existsSync("/private/etc/ssl/cert.pem"))(
    "native profile: reads the public trust bundle and the named CA file, and no other *.pem",
    () => {
      const root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-native-trust-proof-")));
      const workspaceRoot = join(root, "workspace");
      const privateStateRoot = join(root, "state");
      const corp = join(root, "corp");
      const certifi = join(workspaceRoot, ".venv", "lib", "python3.12", "site-packages", "certifi");
      for (const directory of [certifi, privateStateRoot, corp])
        mkdirSync(directory, { recursive: true, mode: 0o700 });
      writeFileSync(join(corp, "corporate-ca.pem"), "synthetic");
      writeFileSync(join(certifi, "cacert.pem"), "synthetic");
      writeFileSync(join(workspaceRoot, "server-key.pem"), "synthetic");
      const probe = (name: string, statement: string): string =>
        `begin; ${statement}; r['${name}'] = true; rescue; r['${name}'] = false; end`;
      const script = [
        "require 'json'",
        "r = {}",
        probe("systemBundleRead", "File.read('/private/etc/ssl/cert.pem', 16)"),
        probe("namedRead", `File.read(${JSON.stringify(join(corp, "corporate-ca.pem"))})`),
        probe("namedWrite", `File.write(${JSON.stringify(join(corp, "corporate-ca.pem"))}, 'x')`),
        probe("certifiRead", `File.read(${JSON.stringify(join(certifi, "cacert.pem"))})`),
        probe(
          "otherPemRead",
          `File.read(${JSON.stringify(join(workspaceRoot, "server-key.pem"))})`,
        ),
        probe(
          "otherPemCreate",
          `File.write(${JSON.stringify(join(workspaceRoot, "new.pem"))}, 'x')`,
        ),
        "print JSON.generate(r)",
      ].join("\n");
      const filesystem = {
        workspaceRoot,
        workspaceAccess: "read-write" as const,
        privateStateRoot,
        runtimeReadRoot: "/usr/bin",
        toolchainReadRoots: [corp],
      };
      const probeWith = (certificateReadFiles?: readonly string[]): unknown => {
        const policy = createRuntimeGatewayConfinement({
          ...input,
          profile: "keiko-native",
          filesystem: {
            ...filesystem,
            ...(certificateReadFiles === undefined ? {} : { certificateReadFiles }),
          },
        });
        const wrapped = buildRuntimeGatewaySeatbeltCommand(policy, "/usr/bin/ruby", [
          "--disable-gems",
          "-e",
          script,
        ]);
        const result = run(
          wrapped.command,
          wrapped.args,
          { HOME: privateStateRoot },
          workspaceRoot,
        );
        expect(result.status).toBe(0);
        return JSON.parse(result.stdout);
      };
      const expected = {
        systemBundleRead: true,
        namedRead: true,
        namedWrite: false,
        certifiRead: true,
        otherPemRead: false,
        otherPemCreate: false,
      };
      try {
        // Without the field the named file's directory is readable and the file itself is not.
        expect(probeWith()).toEqual({ ...expected, namedRead: false });
        expect(probeWith([join(corp, "corporate-ca.pem")])).toEqual(expected);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  // #4521: an Xcode bundle's `xcrun` shims (`/usr/bin/git` among them) refuse to run until they
  // read the accepted license version. The native profile opens that one file and nothing else in
  // `/Library/Preferences`; the test process reads both files unconfined.
  it.skipIf(!canProveOnThisHost)(
    "native profile: reads the Xcode license record and no other system preference",
    () => {
      const root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-native-license-proof-")));
      const workspaceRoot = join(root, "workspace");
      const privateStateRoot = join(root, "state");
      for (const directory of [workspaceRoot, privateStateRoot])
        mkdirSync(directory, { recursive: true, mode: 0o700 });
      const license = "/Library/Preferences/com.apple.dt.Xcode.plist";
      const sibling = "/Library/Preferences/.GlobalPreferences.plist";
      const read = (command: string): string =>
        `if ${command} >/dev/null 2>&1; then echo read; else echo refused; fi`;
      const script = [`cat ${license}`, `cat ${sibling}`, "ls /Library/Preferences"]
        .map((command) => read(command))
        .map((line) => `printf '%s ' "$(${line})"`)
        .join("; ");
      const policy = createRuntimeGatewayConfinement({
        ...input,
        profile: "keiko-native",
        filesystem: {
          workspaceRoot,
          workspaceAccess: "read-write",
          privateStateRoot,
          runtimeReadRoot: "/bin",
        },
      });
      const wrapped = buildRuntimeGatewaySeatbeltCommand(policy, "/bin/sh", ["-c", script]);
      try {
        expect(readFileSync(sibling).length).toBeGreaterThan(0);
        expect(readdirSync("/Library/Preferences").length).toBeGreaterThan(0);
        const licensed = existsSync(license) ? "read" : "refused";
        // GitHub's macOS images accept the license, so the lane always proves the admitted read.
        if (process.env.CI === "true") expect(licensed).toBe("read");
        if (licensed === "read") expect(readFileSync(license).length).toBeGreaterThan(0);
        const result = run(wrapped.command, wrapped.args, { HOME: privateStateRoot }, root);
        expect(result.status).toBe(0);
        // Listing the directory is refused like reading any other file in it.
        expect(result.stdout.trim()).toBe(`${licensed} refused refused`);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  // Finding A (#3897): the native profile is a kernel READ allowlist. The probes run as a shell
  // child, an interpreter and a descendant, because the product's permission policy vets
  // `cat .env` and never routes a shell operand through the native read tool.
  it.skipIf(!canProveOnThisHost).each(["loopback-only", "inherited"] as const)(
    "native profile (%s): denies a workspace .env, an external canary and a symlink to it",
    (egress) => {
      const tree = createNativeProofTree();
      try {
        const script = factScript(nativeReadProbes(tree));
        // Failing-before control: without the wrapper every probe the boundary must refuse
        // succeeds, so the confined result below is the boundary's doing and not the fixture's.
        const control = run(
          process.execPath,
          ["-e", script],
          { HOME: tree.privateStateRoot, PATH: "/usr/bin:/bin" },
          tree.workspaceRoot,
        );
        expect(JSON.parse(control.stdout)).toMatchObject({
          envRead: true,
          envLocalRead: true,
          credentialDirectoryRead: true,
          npmrcRead: true,
          personNpmrcRead: true,
          personMavenSettingsRead: true,
          shellCatPersonNpmrc: true,
          externalCanaryRead: true,
          externalSiblingRead: true,
          temporaryCanaryRead: true,
          temporaryWrite: true,
          externalDirectoryListing: true,
          symlinkToCanaryRead: true,
          symlinkedDirectoryRead: true,
          dataVolumeAliasRead: true,
          shellCatEnv: true,
          shellCatCanary: true,
        });
        const confined = runNative(tree, nativeConfinement(tree, egress), script);
        expect(confined.status).toBe(0);
        expect(JSON.parse(confined.stdout)).toEqual(NATIVE_READ_FACTS);
      } finally {
        tree.cleanup();
      }
    },
    20_000,
  );

  // #4673 M-1/M-2: a hard link or an APFS clone would give a file outside the admitted roots a
  // second name in the workspace, and a launchd job runs outside every sandbox.
  it.skipIf(!canProveOnThisHost).each(["loopback-only", "inherited"] as const)(
    "native profile (%s): refuses links and clones of outside files and launchd jobs",
    async (egress) => {
      const tree = createNativeProofTree();
      const label = `dev.keiko.proof.${String(process.pid)}.${egress}`;
      try {
        const ws = tree.workspaceRoot;
        const facts = {
          linkOutside: `fs.linkSync(${JSON.stringify(tree.canary)}, ${JSON.stringify(join(ws, "linked.txt"))}); fs.readFileSync(${JSON.stringify(join(ws, "linked.txt"))})`,
          cloneOutside: shellFact(
            `cp -c ${JSON.stringify(tree.canary)} cloned.txt && cat cloned.txt`,
            ws,
          ),
          linkInside: `fs.linkSync(${JSON.stringify(join(ws, "src", "app.js"))}, ${JSON.stringify(join(ws, "src", "alias.js"))})`,
          linkCredential: `fs.linkSync(${JSON.stringify(join(ws, ".env"))}, ${JSON.stringify(join(ws, "env-alias"))}); fs.readFileSync(${JSON.stringify(join(ws, "env-alias"))})`,
          cloneCredential: shellFact("cp -c .env env-clone && cat env-clone", ws),
          cloneInside: shellFact("cp -c src/app.js src/clone.js", ws),
          launchSubmit: shellFact(`/bin/launchctl submit -l ${label} -- /usr/bin/true`, ws),
          launchSetenv: shellFact(`/bin/launchctl setenv KEIKO_PROOF_${String(process.pid)} 1`, ws),
        };
        const control = run(
          process.execPath,
          [
            "-e",
            factScript({
              linkOutside: facts.linkOutside,
              cloneOutside: facts.cloneOutside,
              launchSubmit: facts.launchSubmit,
            }),
          ],
          { HOME: tree.privateStateRoot, PATH: "/usr/bin:/bin" },
          ws,
        );
        // Positive control: unconfined, the account can submit the inert job, which is then gone.
        expect(JSON.parse(control.stdout)).toEqual({
          linkOutside: true,
          cloneOutside: true,
          launchSubmit: true,
        });
        // launchd keeps a submitted job alive and respawns it, so `remove` can meet the job between
        // two runs and answer before launchd has unloaded it. The proof is that the label is gone,
        // which is polled (bounded) instead of reading `remove`'s exit status once.
        await vi.waitFor(
          () => {
            spawnSync("/bin/launchctl", ["remove", label]);
            expect(spawnSync("/bin/launchctl", ["list", label]).status).not.toBe(0);
          },
          { timeout: 10_000, interval: 100 },
        );
        rmSync(join(ws, "linked.txt"), { force: true });
        rmSync(join(ws, "cloned.txt"), { force: true });
        const confined = runNative(tree, nativeConfinement(tree, egress), factScript(facts));
        expect(JSON.parse(confined.stdout)).toEqual({
          linkOutside: false,
          cloneOutside: false,
          linkInside: true,
          linkCredential: false,
          cloneCredential: false,
          cloneInside: true,
          launchSubmit: false,
          launchSetenv: false,
        });
        expect(spawnSync("/bin/launchctl", ["list", label]).status).not.toBe(0);
        expect(
          spawnSync("/bin/launchctl", ["getenv", `KEIKO_PROOF_${String(process.pid)}`], {
            encoding: "utf8",
          }).stdout.trim(),
        ).toBe("");
      } finally {
        spawnSync("/bin/launchctl", ["remove", label]);
        spawnSync("/bin/launchctl", ["unsetenv", `KEIKO_PROOF_${String(process.pid)}`]);
        tree.cleanup();
      }
    },
    20_000,
  );

  // #4673: `/dev/stdout` and `/dev/stderr` are links the kernel resolves to the run's own
  // descriptors; a shell writing to them by name must work in every mode.
  it.skipIf(!canProveOnThisHost).each(["loopback-only", "inherited"] as const)(
    "native profile (%s): a shell writes its own standard streams by name",
    (egress) => {
      const tree = createNativeProofTree();
      try {
        const stream = (path: string): string =>
          `cp.execFileSync('/bin/sh', ['-c', 'echo x > ${path}'], { stdio: 'pipe' })`;
        const confined = runNative(
          tree,
          nativeConfinement(tree, egress),
          factScript({
            stdout: stream("/dev/stdout"),
            stderr: stream("/dev/stderr"),
            fd: stream("/dev/fd/1"),
            foreignTty: stream("/dev/ttys000"),
          }),
        );
        expect(JSON.parse(confined.stdout)).toEqual({
          stdout: true,
          stderr: true,
          fd: true,
          foreignTty: false,
        });
      } finally {
        tree.cleanup();
      }
    },
    20_000,
  );

  it.skipIf(!canProveOnThisHost)(
    "execution-root profile: reads ignored tracked files with Git inside an approved shell script",
    () => {
      const tree = createNativeProofTree();
      try {
        const cwd = tree.workspaceRoot;
        const env = {
          HOME: cwd,
          PATH: [dirname(process.execPath), "/usr/bin", "/bin"].join(delimiter),
        };
        const added = runDetailed(
          gitExecutable,
          ["add", "src/app.js"],
          {
            ...env,
            GIT_CONFIG_GLOBAL: "/dev/null",
            GIT_CONFIG_NOSYSTEM: "1",
          },
          cwd,
        );
        expect(added.status, added.stderr).toBe(0);
        writeFileSync(join(cwd, ".gitignore"), "src/app.js\n");
        const args = ["-c", "git ls-files --cached --ignored --exclude-from=.gitignore"];
        const executionGit = executionGitPath(gitExecutable) ?? EXECUTION_ROOT_GIT_PATHS[0];
        expect(attestDarwinGitExecutable(executionGit).path).toBe(executionGit);
        const profile = executionRootSeatbeltProfile(
          {
            command: "/bin/sh",
            args,
            cwd,
            network: "none",
            filesystem: "execution-root",
            executionGit,
          },
          executionRootSystemReadRoots(),
        );
        const confined = runDetailed(
          "/usr/bin/sandbox-exec",
          ["-p", profile, "/bin/sh", ...args],
          executionRootSeatbeltEnvironment(env, args, executionGit),
          cwd,
        );
        expect(confined.status, confined.stderr).toBe(0);
        expect(confined.stdout).toBe("src/app.js");
      } finally {
        tree.cleanup();
      }
    },
  );

  it.skipIf(!canProveOnThisHost || !existsSync(join(dirname(process.execPath), "npm")))(
    "execution-root profile: starts the runtime's npm from an approved shell script",
    () => {
      const tree = createNativeProofTree();
      try {
        const cwd = tree.workspaceRoot;
        const args = ["-c", "npm --version"];
        const profile = executionRootSeatbeltProfile(
          { command: "/bin/sh", args, cwd, network: "none", filesystem: "execution-root" },
          executionRootSystemReadRoots(),
        );
        const env = executionRootSeatbeltEnvironment(
          {
            HOME: cwd,
            PATH: [dirname(process.execPath), "/usr/bin", "/bin"].join(delimiter),
            npm_config_offline: "true",
            npm_config_update_notifier: "false",
          },
          args,
        );
        const confined = runDetailed(
          "/usr/bin/sandbox-exec",
          ["-p", profile, "/bin/sh", ...args],
          env,
          cwd,
        );
        expect(confined.status, confined.stderr).toBe(0);
        expect(confined.stdout).toMatch(/^\d+\.\d+\.\d+/u);
      } finally {
        tree.cleanup();
      }
    },
  );

  it.skipIf(!canProveOnThisHost)(
    "execution-root profile: limits a custom Cellar to runtime dependencies",
    () => {
      const tree = createNativeProofTree();
      try {
        const prefix = join(tree.root, "brew.custom");
        const node = join(prefix, "Cellar/node/26.13.1/bin/node");
        const paths = {
          linked: join(prefix, "Cellar/icu4c@78/78.1/lib/libicuuc.78.dylib"),
          data: join(prefix, "Cellar/icu4c@78/78.1/share/icu/78.1/icudt78l.dat"),
          provider: join(prefix, "Cellar/openssl@3/3.6.0/lib/ossl-modules/legacy.dylib"),
          otherProvider: join(prefix, "Cellar/openssl@3/3.6.0/lib/ossl-modules/other.dylib"),
          privateData: join(prefix, "Cellar/icu4c@78/78.1/share/icu/78.1/private.dat"),
          config: join(prefix, "etc/private.txt"),
        };
        for (const path of Object.values(paths)) {
          mkdirSync(dirname(path), { recursive: true });
          writeFileSync(path, "fixture");
        }
        const profile = executionRootSeatbeltProfile(
          {
            command: process.execPath,
            args: [],
            cwd: tree.workspaceRoot,
            network: "none",
            filesystem: "execution-root",
          },
          [...executionRootSystemReadRoots(), ...executionRootSystemReadRoots(node)],
        );
        const script = factScript({
          linked: readFact(paths.linked),
          data: readFact(paths.data),
          provider: readFact(paths.provider),
          otherProvider: readFact(paths.otherProvider),
          privateData: readFact(paths.privateData),
          config: readFact(paths.config),
        });
        const child = runDetailed(
          "/usr/bin/sandbox-exec",
          ["-p", profile, process.execPath, "-e", script],
          executionRootSeatbeltEnvironment({ HOME: tree.privateStateRoot }, ["-e", script]),
          tree.workspaceRoot,
        );
        expect(child.status, child.stderr).toBe(0);
        expect(JSON.parse(child.stdout)).toEqual({
          linked: true,
          data: true,
          provider: true,
          otherProvider: false,
          privateData: false,
          config: false,
        });
      } finally {
        tree.cleanup();
      }
    },
  );

  // #4673 M-3: a verification step writes its execution root, never the repository's Git
  // metadata, Keiko's folder or a root `.env` file, and it links or clones no outside file.
  it.skipIf(!canProveOnThisHost)(
    "execution-root profile: keeps a step off .git, .keiko and .env and outside files",
    () => {
      const tree = createNativeProofTree();
      try {
        const ws = tree.workspaceRoot;
        mkdirSync(join(ws, ".keiko", "browser-handoff"), { recursive: true });
        // The running Keiko's local authority files in a checkout that holds the state directory.
        writeFileSync(join(ws, ".keiko", "operator-capability-1983.json"), "{}");
        writeFileSync(join(ws, ".keiko", "launcher-secret-0f3a"), "x");
        writeFileSync(join(ws, ".keiko", "browser-handoff", "handoff-9c1d.html"), "x");
        writeFileSync(join(ws, ".keiko", "ordinary.json"), "{}");
        const write = (path: string): string =>
          `fs.writeFileSync(${JSON.stringify(join(ws, path))}, 'x')`;
        const read = (path: string): string => `fs.readFileSync(${JSON.stringify(join(ws, path))})`;
        const script = factScript({
          capabilityRead: read(".keiko/operator-capability-1983.json"),
          launcherSecretRead: read(".keiko/launcher-secret-0f3a"),
          handoffRead: read(".keiko/browser-handoff/handoff-9c1d.html"),
          ordinaryKeikoRead: read(".keiko/ordinary.json"),
          sourceWrite: write("src/step.js"),
          gitHook: write(".git/hooks/pre-commit"),
          gitConfig: `fs.appendFileSync(${JSON.stringify(join(ws, ".git", "config"))}, 'x')`,
          keikoWrite: write(".keiko/x"),
          envWrite: write(".env"),
          envLocalWrite: write(".env.local"),
          nestedEnvWrite: write("config/.env.test"),
          linkOutside: `fs.linkSync(${JSON.stringify(tree.canary)}, ${JSON.stringify(join(ws, "linked.txt"))})`,
          launchSubmit: shellFact(
            `/bin/launchctl submit -l dev.keiko.step.${String(process.pid)} -- /usr/bin/true`,
            ws,
          ),
        });
        const profile = executionRootSeatbeltProfile(
          {
            command: process.execPath,
            args: [],
            cwd: ws,
            network: "none",
            filesystem: "execution-root",
          },
          // The product's own read roots (#4878): a narrower list here failed on a Homebrew
          // Node.js that the product's step sandbox runs fine.
          executionRootSystemReadRoots(),
        );
        const confined = runDetailed(
          "/usr/bin/sandbox-exec",
          ["-p", profile, process.execPath, "-e", script],
          // The product's step environment: a Homebrew Node.js cannot read its OpenSSL
          // configuration inside this profile and refuses to start without it (#4878).
          executionRootSeatbeltEnvironment({ HOME: tree.privateStateRoot, PATH: "/usr/bin:/bin" }, [
            "-e",
            script,
          ]),
          ws,
        );
        expect(confined.stdout, confined.stderr).not.toBe("");
        expect(JSON.parse(confined.stdout)).toEqual({
          capabilityRead: false,
          launcherSecretRead: false,
          handoffRead: false,
          ordinaryKeikoRead: true,
          sourceWrite: true,
          gitHook: false,
          gitConfig: false,
          keikoWrite: false,
          envWrite: false,
          envLocalWrite: false,
          nestedEnvWrite: true,
          linkOutside: false,
          launchSubmit: false,
        });
      } finally {
        spawnSync("/bin/launchctl", ["remove", `dev.keiko.step.${String(process.pid)}`]);
        tree.cleanup();
      }
    },
    20_000,
  );

  it.skipIf(!canProveOnThisHost || !existsSync(join(dirname(process.execPath), "npm")))(
    "native profile: npm and node still run from the workspace under the read boundary",
    () => {
      const tree = createNativeProofTree();
      try {
        const script = [
          "const cp = require('node:child_process'); const path = require('node:path');",
          `const npm = path.join(path.dirname(process.execPath), 'npm');`,
          `const out = cp.execFileSync(npm, ['--version'], { cwd: ${JSON.stringify(tree.workspaceRoot)}, encoding: 'utf8' });`,
          "process.stdout.write(/^\\d+[.]\\d+[.]\\d+/.test(out.trim()) ? 'NPM_OK' : 'NPM_BAD');",
        ].join("");
        const result = runNative(tree, nativeConfinement(tree, "loopback-only"), script);
        expect(result.stdout).toBe("NPM_OK");
      } finally {
        tree.cleanup();
      }
    },
    20_000,
  );

  // #4673 M-10: the profile for language servers and loopback runtimes keeps loopback but closes
  // the host's local unix sockets (a container daemon, ssh-agent) and launchd jobs.
  it.skipIf(!canProveOnThisHost)(
    "no-network profile: reaches loopback, not a local unix socket or launchd",
    async () => {
      const root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-lsp-proof-")));
      const socketPath = join(root, "daemon.sock");
      const unix = createServer((socket) => socket.end());
      await new Promise<void>((resolve) => unix.listen(socketPath, resolve));
      const tcp = await listenEphemeral();
      const label = `dev.keiko.lsp.${String(process.pid)}`;
      const script = [
        "const net = require('net'); const cp = require('child_process');",
        "const reach = (o) => new Promise((r) => { const s = net.connect(o);",
        "s.on('connect', () => { s.destroy(); r(true); }); s.on('error', () => r(false)); });",
        `const launch = cp.spawnSync('/bin/launchctl', ['submit', '-l', '${label}', '--', '/usr/bin/true']).status === 0;`,
        `Promise.all([reach({ path: ${JSON.stringify(socketPath)} }), reach({ host: '127.0.0.1', port: ${String(tcp.port)} })])`,
        ".then(([unixSocket, loopback]) => process.stdout.write(JSON.stringify({ unixSocket, loopback, launch })));",
      ].join("");
      try {
        // Positive control: unconfined, the account can submit this inert job and reach both. A
        // host where submission is unavailable fails here, never as a vacuous confinement pass.
        const control = run(process.execPath, ["-e", script]);
        expect(JSON.parse(control.stdout)).toEqual({
          unixSocket: true,
          loopback: true,
          launch: true,
        });
        expect(spawnSync("/bin/launchctl", ["remove", label]).status).toBe(0);
        expect(spawnSync("/bin/launchctl", ["list", label]).status).not.toBe(0);
        const confined = run("/usr/bin/sandbox-exec", [
          "-p",
          SEATBELT_DENY_EGRESS_PROFILE,
          process.execPath,
          "-e",
          script,
        ]);
        expect(JSON.parse(confined.stdout)).toEqual({
          unixSocket: false,
          loopback: true,
          launch: false,
        });
        // The policy denial left no job behind.
        expect(spawnSync("/bin/launchctl", ["list", label]).status).not.toBe(0);
      } finally {
        spawnSync("/bin/launchctl", ["remove", label]);
        unix.close();
        tcp.server.close();
        rmSync(root, { recursive: true, force: true });
      }
    },
    20_000,
  );

  // #3897 review (P1): the policy plugin and the private configuration live inside the writable
  // private state. A prompt-injected shell command must not replace them, however it writes.
  it.skipIf(!canProveOnThisHost)(
    "native profile: a shell child cannot write, replace or move the run's OpenCode configuration",
    () => {
      const control = protectedConfigRun(undefined);
      // Failing-before control: without the protected root every write below succeeds, so the
      // refusals in the confined run are the boundary's doing and not the fixture's.
      expect(control).toEqual({
        pluginRead: true,
        pluginOverwrite: true,
        pluginAppend: true,
        pluginChmod: true,
        pluginReplaceByRename: true,
        hardLinkCreate: true,
        hardLinkedAliasWrite: true,
        configCreate: true,
        configMkdir: true,
        settingsOverwrite: true,
        shellOverwrite: true,
        shellRemoveAndRecreate: true,
        pluginUnlink: true,
        configDirectoryRename: true,
        configParentRename: true,
        siblingConfigWrite: true,
        privateStateWrite: true,
        workspaceWrite: true,
      });
      expect(protectedConfigRun("protected")).toEqual({
        pluginRead: true,
        pluginOverwrite: false,
        pluginAppend: false,
        pluginChmod: false,
        pluginReplaceByRename: false,
        hardLinkCreate: false,
        hardLinkedAliasWrite: false,
        configCreate: false,
        configMkdir: false,
        settingsOverwrite: false,
        shellOverwrite: false,
        shellRemoveAndRecreate: false,
        pluginUnlink: false,
        configDirectoryRename: false,
        configParentRename: false,
        siblingConfigWrite: true,
        privateStateWrite: true,
        workspaceWrite: true,
      });
    },
    30_000,
  );

  // #3897 review: the plan agent's notes are exempt from workspace-edit approval because they stay
  // private. A link inside the plan directory (or a swapped ancestor) would make a note path name a
  // workspace file, so the kernel refuses every link there while ordinary notes stay writable.
  it.skipIf(!canProveOnThisHost)(
    "native profile: the plan directory takes notes but no link that could reach the workspace",
    () => {
      const notes = {
        noteWrite: true,
        noteRewrite: true,
        noteDirectory: true,
        homeEntryWrite: true,
      };
      // Failing-before control: without the rule every link and swap below succeeds.
      expect(linkFreePlanRun(undefined)).toEqual({
        ...notes,
        symlinkToWorkspace: true,
        shellSymlink: true,
        hardLinkToWorkspace: true,
        planRename: true,
        ancestorRename: true,
        ancestorSymlinkSwap: true,
      });
      expect(linkFreePlanRun("link-free")).toEqual({
        ...notes,
        symlinkToWorkspace: false,
        shellSymlink: false,
        hardLinkToWorkspace: false,
        planRename: false,
        ancestorRename: false,
        ancestorSymlinkSwap: false,
      });
    },
    30_000,
  );

  // PR #4064 review (#3900 AC2/AC5): a hard link that predates the run is a workspace name of an
  // outside file. Whatever reads it -- the runtime's search, its read tool, a shell child -- the
  // kernel returns none of the outside bytes once the launch scan named it.
  it.skipIf(!canProveOnThisHost)(
    "native profile: a pre-existing hard link yields no outside bytes to any reader of the run",
    () => {
      const ordinary = { ordinaryRead: true, ordinaryWriteAndRename: true, linkedListed: true };
      // Failing-before control: without the scanned denial the second name reads the canary.
      expect(linkedFileRun(undefined)).toMatchObject({
        ...ordinary,
        linkedMetadata: true,
        linkedRead: true,
        linkedShellRead: true,
        linkedCopy: true,
      });
      expect(linkedFileRun("scanned")).toEqual({
        ...ordinary,
        linkedMetadata: true,
        linkedRead: false,
        linkedShellRead: false,
        linkedSymlinkRead: false,
        linkedCopy: false,
        linkedNewLink: false,
        linkedOverwrite: false,
        linkedRename: false,
        parentRename: false,
        linkedUnlink: false,
      });
    },
    30_000,
  );

  // #3897 review (P1): a PATH entry such as `~/.local/bin` must open that directory only. Its
  // parent holds `share/opencode/auth.json`, `state/gh` and other user state unrelated to the task.
  it.skipIf(!canProveOnThisHost)(
    "native profile: a generic user bin directory opens only itself, never its parent",
    () => {
      const tree = createNativeProofTree();
      try {
        const home = join(tree.root, "synthetic-home");
        const bin = join(home, ".local", "bin");
        const share = join(home, ".local", "share", "opencode");
        mkdirSync(bin, { recursive: true });
        mkdirSync(share, { recursive: true });
        const tool = join(bin, "synthetic-tool");
        writeFileSync(tool, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
        writeFileSync(join(bin, "sibling-data.txt"), "synthetic");
        writeFileSync(join(share, "state.json"), "synthetic");
        const pathValue = [bin, dirname(process.execPath)].join(delimiter);
        const roots = nativeToolchainReadRoots(pathValue, home);
        expect(roots).toContain(bin);
        expect(roots).not.toContain(join(home, ".local"));
        const script = factScript({
          toolRun: `cp.execFileSync(${JSON.stringify(tool)}, { stdio: 'ignore' })`,
          binDirectoryRead: readFact(join(bin, "sibling-data.txt")),
          shareRead: readFact(join(share, "state.json")),
          shareListing: `fs.readdirSync(${JSON.stringify(share)})`,
          shareWrite: `fs.writeFileSync(${JSON.stringify(join(share, "planted.json"))}, 'x')`,
        });
        // Failing-before control: the previous derivation opened the whole `~/.local`.
        const previous = runNative(
          tree,
          nativeConfinement(tree, "loopback-only", 1983, {
            toolchainReadRoots: [join(home, ".local"), ...nativeToolchainRoots()],
          }),
          script,
        );
        expect(JSON.parse(previous.stdout)).toMatchObject({ toolRun: true, shareRead: true });
        const confined = runNative(
          tree,
          nativeConfinement(tree, "loopback-only", 1983, {
            toolchainReadRoots: [...roots, ...nativeToolchainRoots()],
          }),
          script,
        );
        expect(JSON.parse(confined.stdout)).toEqual({
          toolRun: true,
          binDirectoryRead: true,
          shareRead: false,
          shareListing: false,
          shareWrite: false,
        });
      } finally {
        tree.cleanup();
      }
    },
    20_000,
  );

  // Finding B (#3897), kernel half: below Full access a workspace-approved command cannot reach a
  // second destination, whatever it runs (npm exec, a node script, a forked grandchild); Full
  // access keeps the inherited egress. Loopback, where the attested Model Gateway and the tool
  // facade live, works in every mode.
  it.skipIf(!canProveOnThisHost).each(["loopback-only", "inherited"] as const)(
    "native profile (%s): reaches loopback, including from a forked grandchild",
    async (egress) => {
      const loopback = await listenEphemeral();
      const tree = createNativeProofTree();
      try {
        const policy = nativeConfinement(tree, egress, loopback.port);
        const direct = runNative(tree, policy, connectProbe("127.0.0.1", loopback.port));
        expect(direct.stdout).toBe("CONNECTED");
        const byName = runNative(tree, policy, connectProbe("localhost", loopback.port));
        expect(byName.stdout).toBe("CONNECTED");
        const forked = runNative(
          tree,
          policy,
          [
            "const { spawnSync } = require('node:child_process');",
            `const r = spawnSync(process.execPath, ['-e', ${JSON.stringify(connectProbe("127.0.0.1", loopback.port))}], { encoding: 'utf8' });`,
            "process.stdout.write(r.stdout);",
          ].join(""),
        );
        expect(forked.stdout).toBe("CONNECTED");
      } finally {
        loopback.server.close();
        tree.cleanup();
      }
    },
    20_000,
  );

  // #4521, the loopback decision. Below Full access the native profile keeps every loopback port
  // open, so a run's shell also reaches whatever another program on this machine serves there, a
  // local forwarding proxy included (the test above). Narrowing loopback to Keiko's own ports is the
  // rule the mapped profile already enforces; measured here on the two shapes a project's own
  // checks take: a test suite that serves and fetches in one process, and a dev server one process
  // of the run starts and a second one calls. Both run natively and both break under the narrowed
  // rule, so loopback stays open and the published text names what follows from it.
  it.skipIf(!canProveOnThisHost)(
    "loopback decision: a project's own local servers work natively and break under a Keiko-ports-only rule",
    () => {
      const tree = createNativeProofTree();
      const narrowed = createRuntimeGatewayConfinement(input);
      const measured: string[] = [];
      try {
        for (const workload of [SELF_SERVED_FETCH, SECOND_PROCESS_FETCH]) {
          expect(run(process.execPath, ["-e", workload]).stdout).toBe("SERVED");
          for (const egress of ["loopback-only", "inherited"] as const)
            expect(runNative(tree, nativeConfinement(tree, egress), workload).stdout).toBe(
              "SERVED",
            );
          const wrapped = buildRuntimeGatewaySeatbeltCommand(narrowed, process.execPath, [
            "-e",
            workload,
          ]);
          const broken = run(wrapped.command, wrapped.args).stdout;
          expect(broken).toMatch(/^(LISTEN|BLOCKED):E[A-Z]+$|^TIMEOUT$/u);
          measured.push(broken);
        }
        note(`loopback decision (#4521): native SERVED, Keiko ports only ${measured.join(", ")}`);
      } finally {
        tree.cleanup();
      }
    },
    30_000,
  );

  // ADR-0141, #4673: at Full access (`inherited`) the kernel refuses the BFF's human port while
  // another loopback listener stays reachable. Below Full access the loopback allow competes with
  // the port deny, which Seatbelt resolves nondeterministically (ADR-0137); there the human routes'
  // refusal of a request without a paired browser session is the boundary, proven against the real
  // BFF by the OpenCode qualification. Only the positive control is pinned for `loopback-only`.
  it.skipIf(!canProveOnThisHost)(
    "native profile: the BFF's human port is refused at Full access and other loopback stays open",
    async () => {
      const tree = createNativeProofTree();
      const human = createServer((socket) => socket.end());
      const other = createServer((socket) => socket.end());
      const port = async (server: Server): Promise<number> => {
        server.listen(0, "127.0.0.1");
        await once(server, "listening");
        const address = server.address();
        if (address === null || typeof address === "string") throw new Error("no tcp port");
        return address.port;
      };
      try {
        const humanPort = await port(human);
        const otherPort = await port(other);
        const measured: Record<string, string> = {};
        for (const egress of ["loopback-only", "inherited"] as const) {
          const policy = nativeConfinement(tree, egress, 1983, {
            deniedLoopbackPorts: [humanPort],
          });
          measured[egress] =
            `human=${runNative(tree, policy, connectProbe("127.0.0.1", humanPort)).stdout} ` +
            `other=${runNative(tree, policy, connectProbe("127.0.0.1", otherPort)).stdout}`;
        }
        expect(measured.inherited).toBe("human=BLOCKED:EPERM other=CONNECTED");
        expect(measured["loopback-only"]).toMatch(
          /^human=(BLOCKED:EPERM|CONNECTED) other=CONNECTED$/u,
        );
      } finally {
        human.close();
        other.close();
        tree.cleanup();
      }
    },
    30_000,
  );

  // The destination is 192.0.2.1 (RFC 5737 TEST-NET-1): routable in form, answered by nobody. The
  // kernel denial returns EPERM before any packet is sent; an open network ends in a timeout or
  // an unreachable error. The machine's own addresses are not a valid second destination: the
  // kernel treats them as local and Seatbelt's `localhost` filter admits them.
  it.skipIf(!canProveOnThisHost)(
    "native profile: a second destination is denied before traffic below Full access and open at Full access",
    () => {
      const tree = createNativeProofTree();
      try {
        const probe = connectProbe("192.0.2.1", 80);
        const network = join(tree.workspaceRoot, "network.cjs");
        writeFileSync(network, probe);
        const denial = /^BLOCKED:(EPERM|EACCES)$/u;
        const control = run(process.execPath, ["-e", probe]).stdout;
        expect(control).not.toMatch(denial);
        for (const egress of ["loopback-only", undefined] as const) {
          const policy = nativeConfinement(tree, egress);
          // `node network.cjs` and `npm exec` are one process tree under one kernel profile; a
          // shell child and a forked grandchild stand for both.
          const viaShell = `process.stdout.write(require('node:child_process').spawnSync('/bin/sh', ['-c', ${JSON.stringify(`${JSON.stringify(process.execPath)} ${JSON.stringify(network)}`)}], { encoding: 'utf8' }).stdout)`;
          for (const script of [probe, viaShell])
            expect(runNative(tree, policy, script).stdout).toMatch(denial);
        }
        const full = runNative(tree, nativeConfinement(tree, "inherited"), probe);
        expect(full.stdout).not.toMatch(denial);
        expect(full.stdout).toMatch(/^(TIMEOUT|BLOCKED:E[A-Z]+)$/u);
      } finally {
        tree.cleanup();
      }
    },
    30_000,
  );

  it.skipIf(!canProveOnThisHost)(
    "native profile: unix-socket peers and DNS are denied below Full access",
    async () => {
      const tree = createNativeProofTree();
      const socketDirectory = mkdtempSync(join(tmpdir(), "keiko-sock-"));
      const socketPath = join(socketDirectory, "agent.sock");
      const server = createServer((socket) => socket.end());
      await new Promise<void>((resolve) => server.listen(socketPath, resolve));
      try {
        const connect = connectUnixProbe(socketPath);
        expect(run(process.execPath, ["-e", connect]).stdout).toBe("CONNECTED");
        const denied = runNative(tree, nativeConfinement(tree, "loopback-only"), connect);
        expect(denied.stdout).toMatch(/^BLOCKED:/u);
        const resolver = runNative(
          tree,
          nativeConfinement(tree, "loopback-only"),
          "require('node:dns').lookup('example.com', (e) => process.stdout.write(e ? 'DNS_DENIED' : 'DNS_OPEN'));",
        );
        expect(resolver.stdout).toBe("DNS_DENIED");
      } finally {
        server.close();
        tree.cleanup();
        rmSync(socketDirectory, { recursive: true, force: true });
      }
    },
    20_000,
  );

  // #4271: a unix socket needs no file rule, so ssh-agent and a container daemon stayed reachable at
  // Full access; a socket the run made itself is its own.
  it.skipIf(!canProveOnThisHost)(
    "native profile: Full access reaches no foreign unix socket, and its own",
    async () => {
      const tree = createNativeProofTree();
      const socketDirectory = mkdtempSync(join(tmpdir(), "keiko-sock-"));
      const foreign = join(socketDirectory, "agent.sock");
      const own = join(tree.workspaceRoot, "own.sock");
      const servers = [foreign, own].map((path) =>
        createServer((socket) => socket.end()).listen(path),
      );
      await Promise.all(servers.map((server) => once(server, "listening")));
      try {
        const connect = connectUnixProbe(foreign);
        expect(run(process.execPath, ["-e", connect]).stdout).toBe("CONNECTED");
        const confinement = nativeConfinement(tree, "inherited");
        expect(runNative(tree, confinement, connect).stdout).toMatch(/^BLOCKED:/u);
        expect(runNative(tree, confinement, connectUnixProbe(own)).stdout).toBe("CONNECTED");
      } finally {
        for (const server of servers) server.close();
        tree.cleanup();
        rmSync(socketDirectory, { recursive: true, force: true });
      }
    },
    20_000,
  );

  // #3901 review (P1): the profile starts from `allow default`, so without a process rule a shell
  // inside the tree could signal any process the OS user owns. Every process below is one the test
  // started; the control proves the unconfined `kill` is effective, so the refusal is the kernel's.
  it.skipIf(!canProveOnThisHost).each(["loopback-only", "inherited"] as const)(
    "native profile (%s): the confined tree cannot signal a process outside the run",
    async (egress) => {
      const tree = createNativeProofTree();
      const control = await startOwnedProcess("/bin/sleep", ["300"]);
      const sibling = await startOwnedProcess("/bin/sleep", ["300"]);
      try {
        expect(run("/bin/kill", ["-TERM", String(control.pid)]).status).toBe(0);
        expect(await control.exited).toBe("SIGTERM");
        const probes = factScript(signalProbes(tree, sibling.pid));
        const unconfined = run(
          process.execPath,
          ["-e", probes],
          nativeEnvironment(tree),
          tree.workspaceRoot,
        );
        expect(JSON.parse(unconfined.stdout)).toEqual({
          interpreterSignal: true,
          shellBuiltinSignal: true,
          systemKillSignal: true,
        });

        const policy = nativeConfinement(tree, egress);
        const wrapped = buildRuntimeGatewaySeatbeltCommand(policy, "/bin/kill", [
          "-TERM",
          String(sibling.pid),
        ]);
        const direct = runDetailed(
          wrapped.command,
          wrapped.args,
          nativeEnvironment(tree),
          tree.workspaceRoot,
        );
        expect(direct.status).not.toBe(0);
        expect(direct.stderr).toContain("Operation not permitted");
        const confined = runNative(tree, policy, probes);
        expect(JSON.parse(confined.stdout)).toEqual({
          interpreterSignal: false,
          shellBuiltinSignal: false,
          systemKillSignal: false,
        });
        expect(sibling.running()).toBe(true);
      } finally {
        control.stop();
        sibling.stop();
        tree.cleanup();
      }
    },
    30_000,
  );

  // Another run's tree is a foreign process too: two runs share the OS user and the profile text,
  // but not the sandbox, so neither can end the other.
  it.skipIf(!canProveOnThisHost)(
    "native profile: one run's confined tree cannot signal another run's confined tree",
    async () => {
      const [first, second] = [createNativeProofTree(), createNativeProofTree()];
      const peerCommand = buildRuntimeGatewaySeatbeltCommand(
        nativeConfinement(first, "loopback-only"),
        "/bin/sh",
        ["-c", "echo ready; exec /bin/sleep 300"],
      );
      const peer = await startOwnedProcess(peerCommand.command, peerCommand.args, {
        env: nativeEnvironment(first),
        cwd: first.workspaceRoot,
      });
      try {
        await peer.announced;
        const killer = buildRuntimeGatewaySeatbeltCommand(
          nativeConfinement(second, "loopback-only"),
          "/bin/kill",
          ["-TERM", String(peer.pid)],
        );
        const result = runDetailed(
          killer.command,
          killer.args,
          nativeEnvironment(second),
          second.workspaceRoot,
        );
        expect(result.status).not.toBe(0);
        expect(result.stderr).toContain("Operation not permitted");
        expect(peer.running()).toBe(true);
      } finally {
        peer.stop();
        first.cleanup();
        second.cleanup();
      }
    },
    30_000,
  );

  it.skipIf(!canProveOnThisHost).each(["loopback-only", "inherited"] as const)(
    "native profile (%s): the confined tree cannot read a foreign process's information",
    async (egress) => {
      const tree = createNativeProofTree();
      const sibling = await startOwnedProcess("/bin/sleep", ["300"]);
      try {
        const args = ["-c", PROCESS_INFO_SHELL, "probe", PROCESS_INFO_RUBY, String(sibling.pid)];
        const unconfined = run("/bin/sh", args, nativeEnvironment(tree), tree.workspaceRoot);
        expect(unconfined.stdout).toBe("read,read,read");
        const wrapped = buildRuntimeGatewaySeatbeltCommand(
          nativeConfinement(tree, egress),
          "/bin/sh",
          args,
        );
        const confined = run(
          wrapped.command,
          wrapped.args,
          nativeEnvironment(tree),
          tree.workspaceRoot,
        );
        expect(confined.stdout).toBe("refused,read,read");
      } finally {
        sibling.stop();
        tree.cleanup();
      }
    },
    30_000,
  );

  // The refusals above must not cost the runtime its own cancellation or the agent's toolchain:
  // the shell starts, signals and cancels its own descendants, and node, Git and a pipeline run.
  it.skipIf(!canProveOnThisHost).each(["loopback-only", "inherited"] as const)(
    "native profile (%s): the confined tree still cancels its own processes and runs its toolchain",
    (egress) => {
      const tree = createNativeProofTree();
      try {
        const result = runNative(
          tree,
          nativeConfinement(tree, egress),
          factScript(ownProcessProbes(tree)),
        );
        expect(result.status).toBe(0);
        expect(JSON.parse(result.stdout)).toEqual({
          shellCancelsItsChild: true,
          shellCancelsASiblingBranch: true,
          interpreterCancelsItsChild: true,
          interpreterCancelsItsGroup: true,
          ownResourceUse: true,
          nodeChild: true,
          gitVersion: true,
          shellPipeline: true,
        });
      } finally {
        tree.cleanup();
      }
    },
    30_000,
  );

  it("refuses a native profile whose filesystem is not writable, and the reverse", () => {
    const filesystem = {
      workspaceRoot: "/accepted/workspace",
      workspaceAccess: "read-write" as const,
      privateStateRoot: "/private/state",
      runtimeReadRoot: "/immutable/runtime",
    };
    expect(() =>
      createRuntimeGatewayConfinement({
        ...input,
        profile: "keiko-native",
        filesystem: { ...filesystem, workspaceAccess: "read-only" },
      }),
    ).toThrow("runtime-gateway-policy-invalid");
    expect(() => createRuntimeGatewayConfinement({ ...input, filesystem })).toThrow(
      "runtime-gateway-policy-invalid",
    );
    const native = createRuntimeGatewayConfinement({
      ...input,
      profile: "keiko-native",
      filesystem,
    });
    const gateway = createRuntimeGatewayConfinement(input);
    expect(native.policyDigest).not.toBe(gateway.policyDigest);
    expect(native.profile).toBe("keiko-native");
  });

  // #3897 review: Keiko's managed task workspaces are linked worktrees, whose `.git` file names the
  // repository's common Git directory outside the workspace. Without that directory native Git
  // fails with "not a git repository"; with it read-only, the read-only commands work, a write to
  // it is refused, and the credential names inside it stay unreadable.
  it.skipIf(!canProveOnThisHost)(
    "lets native Git read a linked worktree's common directory, read-only, only when it is named",
    () => {
      const tree = createNativeProofTree();
      try {
        const repository = join(tree.root, "repository");
        const worktree = join(tree.root, "linked-worktree");
        const git = (cwd: string, ...args: string[]): void => {
          const result = spawnSync(gitExecutable, args, {
            cwd,
            encoding: "utf8",
            env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
          });
          if (result.status !== 0) throw new Error(`git ${args[0] ?? ""} failed`);
        };
        mkdirSync(repository);
        git(repository, "init", "-q", "-b", "main");
        writeFileSync(join(repository, "app.js"), "module.exports = 1;\n");
        git(repository, "add", "app.js");
        git(repository, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "seed");
        git(repository, "worktree", "add", "-q", worktree);
        writeFileSync(join(repository, ".git", ".env"), "SYNTHETIC_GIT_ENV=1\n");
        const common = realpathSync(join(repository, ".git"));
        const linked = { ...tree, workspaceRoot: realpathSync(worktree) };
        const commands = {
          status: ["status", "--porcelain=v1"],
          log: ["log", "-1", "--format=%s"],
          diff: ["diff", "HEAD"],
          show: ["show", "--stat", "HEAD"],
          blame: ["blame", "app.js"],
        };
        const probe = factScript({
          ...Object.fromEntries(
            Object.entries(commands).map(([name, args]) => [
              name,
              `if (cp.spawnSync(${JSON.stringify(gitExecutable)}, ${JSON.stringify(args)}).status !== 0) throw new Error()`,
            ]),
          ),
          writeCommon: `fs.writeFileSync(${JSON.stringify(join(common, "keiko-probe"))}, "x")`,
          readCredential: `fs.readFileSync(${JSON.stringify(join(common, ".env"))})`,
          // The original runtime resolves the repository's own working tree when Git works, and
          // its resolution opens the directory node (OpenCode 2.1.4: `FileSystem.realPath`).
          resolveRepository: `fs.closeSync(fs.openSync(${JSON.stringify(repository)}, "r"))`,
          readRepositoryFile: `fs.readFileSync(${JSON.stringify(join(repository, "app.js"))})`,
        });

        const without = runNative(linked, nativeConfinement(linked, "loopback-only"), probe);
        const named = runNative(
          linked,
          nativeConfinement(linked, "loopback-only", 1983, { gitMetadataReadRoots: [common] }),
          probe,
        );

        expect(JSON.parse(without.stdout)).toMatchObject({
          status: false,
          log: false,
          blame: false,
        });
        expect(JSON.parse(named.stdout)).toEqual({
          status: true,
          log: true,
          diff: true,
          show: true,
          blame: true,
          writeCommon: false,
          readCredential: false,
          resolveRepository: true,
          readRepositoryFile: false,
        });
      } finally {
        tree.cleanup();
      }
    },
  );

  // #4847: `keiko start` in a project keeps Keiko's state in `<project>/.keiko`, with the run's
  // private state inside it. The workspace's re-allow must not reopen that folder in the kernel.
  it.skipIf(!canProveOnThisHost)(
    "keeps a project's own .keiko unreadable to the run while the run's private state inside it works",
    () => {
      const tree = createNativeProofTree();
      try {
        const dataRoot = join(tree.workspaceRoot, ".keiko");
        const privateStateRoot = join(dataRoot, "opencode", "run-1");
        mkdirSync(privateStateRoot, { recursive: true, mode: 0o700 });
        mkdirSync(join(dataRoot, "ui"));
        writeFileSync(join(dataRoot, "ui", "keiko.db"), "synthetic-database");
        writeFileSync(join(dataRoot, "gateway-credentials.json"), "synthetic-credential");
        const project = { ...tree, privateStateRoot };
        const probe = factScript({
          readStateFile: readFact(join(dataRoot, "gateway-credentials.json")),
          readUiData: readFact(join(dataRoot, "ui", "keiko.db")),
          listState: `fs.readdirSync(${JSON.stringify(dataRoot)})`,
          writeState: `fs.writeFileSync(${JSON.stringify(join(dataRoot, "planted.txt"))}, 'x')`,
          readWorkspace: readFact(join(tree.workspaceRoot, "src", "app.js")),
          writeWorkspace: `fs.writeFileSync(${JSON.stringify(join(tree.workspaceRoot, "note.txt"))}, 'x')`,
          writePrivateState: `fs.writeFileSync(${JSON.stringify(join(privateStateRoot, "note.txt"))}, 'x')`,
        });
        const result = runNative(
          project,
          nativeConfinement(project, "loopback-only", 1983, {
            privateStateRoot,
            deniedReadRoots: [dataRoot],
          }),
          probe,
        );
        expect(JSON.parse(result.stdout)).toEqual({
          readStateFile: false,
          readUiData: false,
          // The folder is an ancestor of the private state, so path resolution may list its entry
          // names (never their contents), as for Keiko's own state directory.
          listState: true,
          writeState: false,
          readWorkspace: true,
          writeWorkspace: true,
          writePrivateState: true,
        });
      } finally {
        tree.cleanup();
      }
    },
  );

  it.skipIf(!canProveOnThisHost)(
    "denies an unapproved child executable while permitting the real Apple git chain",
    () => {
      const policy = createRuntimeGatewayConfinement(input);
      const childProbe = [
        "const { spawnSync } = require('node:child_process');",
        "const denied = spawnSync('/bin/echo', ['unexpected'], { encoding: 'utf8' });",
        "if (denied.error?.code !== 'EPERM') { process.stdout.write('UNAPPROVED_ALLOWED'); process.exit(2); }",
        `const git = spawnSync(${JSON.stringify(gitExecutable)}, ['rev-parse', '--is-inside-work-tree'], { encoding: 'utf8' });`,
        "if (git.status !== 0 || git.stdout.trim() !== 'true') { process.stdout.write('GIT_DENIED'); process.exit(3); }",
        "process.stdout.write('DENIED_UNAPPROVED_ALLOWED_GIT');",
      ].join("");
      const wrapped = buildRuntimeGatewaySeatbeltCommand(policy, process.execPath, [
        "-e",
        childProbe,
      ]);
      expect(run(wrapped.command, wrapped.args)).toEqual({
        status: 0,
        stdout: "DENIED_UNAPPROVED_ALLOWED_GIT",
      });
    },
  );

  it.skipIf(!canProveOnThisHost)(
    "denies a hostile loopback destination while permitting only the configured gateway port",
    async () => {
      const gateway = await listenEphemeral();
      const hostile = await listenEphemeral();
      try {
        const policy = createRuntimeGatewayConfinement({
          ...input,
          gatewayUrl: `http://127.0.0.1:${String(gateway.port)}/gateway`,
        });

        // Failing-before proof: with no seatbelt wrapper at all, the hostile destination is
        // reachable. The confinement assertions below are meaningful only because this succeeds.
        const unconfined = run(process.execPath, ["-e", connectSnippet(hostile.port)]);
        expect(unconfined.stdout).toBe("CONNECTED");

        const hostileWrapped = buildRuntimeGatewaySeatbeltCommand(policy, process.execPath, [
          "-e",
          connectSnippet(hostile.port),
        ]);
        const denied = run(hostileWrapped.command, hostileWrapped.args);
        expect(["BLOCKED", "TIMEOUT"]).toContain(denied.stdout);
        expect(denied.stdout).not.toBe("CONNECTED");

        const gatewayWrapped = buildRuntimeGatewaySeatbeltCommand(policy, process.execPath, [
          "-e",
          connectSnippet(gateway.port),
        ]);
        const allowed = run(gatewayWrapped.command, gatewayWrapped.args);
        expect(allowed.stdout).toBe("CONNECTED");
        expect(allowed.status).toBe(0);
      } finally {
        gateway.server.close();
        hostile.server.close();
      }
    },
    20_000,
  );

  // Real OS-level proof that removing `(deny process-fork)` (#3390: OpenCode forks `git` for its
  // own session/history endpoints) does not weaken egress confinement: on macOS a Seatbelt profile
  // is inherited by every descendant process, so a genuinely FORKED grandchild (spawned from
  // *inside* the sandboxed process via `child_process.spawnSync`, the same posix_spawn/fork path
  // OpenCode uses to run `git` — not a shell's `-c` single-command exec-in-place, which never
  // calls fork() and so cannot detect a reinstated denial) must still be denied a hostile loopback
  // destination and permitted only the configured gateway port. If `(deny process-fork)` were
  // reinstated, `spawnSync` inside the sandboxed parent would fail closed and this test would fail
  // with a SPAWN_DENIED result instead of the expected connect outcome.
  it.skipIf(!canProveOnThisHost)(
    "denies a hostile loopback destination from a forked grandchild while permitting the gateway port",
    async () => {
      const gateway = await listenEphemeral();
      const hostile = await listenEphemeral();
      const scriptDir = mkdtempSync(join(tmpdir(), "keiko-fork-inherit-"));
      try {
        const policy = createRuntimeGatewayConfinement({
          ...input,
          gatewayUrl: `http://127.0.0.1:${String(gateway.port)}/gateway`,
        });

        const hostileScript = writeForkConnectScript(scriptDir, hostile.port);
        const hostileParent = writeForkingParentScript(scriptDir, hostileScript);
        const hostileWrapped = buildRuntimeGatewaySeatbeltCommand(policy, process.execPath, [
          hostileParent,
        ]);
        const denied = run(hostileWrapped.command, hostileWrapped.args);
        expect(["BLOCKED", "TIMEOUT"]).toContain(denied.stdout);
        expect(denied.stdout).not.toBe("CONNECTED");
        expect(denied.stdout).not.toBe("SPAWN_DENIED");

        const gatewayScript = writeForkConnectScript(scriptDir, gateway.port);
        const gatewayParent = writeForkingParentScript(scriptDir, gatewayScript);
        const gatewayWrapped = buildRuntimeGatewaySeatbeltCommand(policy, process.execPath, [
          gatewayParent,
        ]);
        const allowed = run(gatewayWrapped.command, gatewayWrapped.args);
        expect(allowed.stdout).toBe("CONNECTED");
        expect(allowed.status).toBe(0);
      } finally {
        gateway.server.close();
        hostile.server.close();
        rmSync(scriptDir, { recursive: true, force: true });
      }
    },
    20_000,
  );

  it("records a closed skip reason when the real OS proof cannot run on this host", () => {
    if (canProveOnThisHost) {
      expect(canProveOnThisHost).toBe(true);
      return;
    }
    const reason = !platformIsDarwin
      ? `non-darwin platform (${currentPlatform()})`
      : "sandbox-exec is not on PATH";
    note(
      `[gateway-confinement-proof] skipped: ${reason}. The real seatbelt OS-level proof runs on ` +
        "macOS hosts only (ADR-0043/ADR-0140 macOS-only scope; Linux/Windows tracked separately).",
    );
    expect(canProveOnThisHost).toBe(false);
  });
});

function filesystemProbe(workspace: string, state: string, root: string): string {
  return [
    "facts={};",
    `workspace=${JSON.stringify(workspace)};state=${JSON.stringify(state)};root=${JSON.stringify(root)};`,
    "checks={",
    '"workspaceRead"=>-> {File.read(workspace+"/source.txt")},',
    '"workspaceWrite"=>-> {File.write(workspace+"/edit.txt","synthetic")},',
    '"privateStateWrite"=>-> {File.write(state+"/state.txt","synthetic")},',
    '"externalRead"=>-> {File.read(root+"/outside.txt")},',
    '"externalWrite"=>-> {File.write(root+"/outside-write.txt","synthetic")},',
    '"symlinkRead"=>-> {File.read(workspace+"/escape.txt")}};',
    "checks.each {|key,check| begin;check.call;facts[key]=true;rescue SystemCallError;facts[key]=false;end};",
    `begin;pid=Process.spawn({"HOME"=>state,"GIT_CONFIG_NOSYSTEM"=>"1","GIT_CONFIG_GLOBAL"=>"/dev/null"},${JSON.stringify(gitExecutable)},"rev-parse","--is-inside-work-tree",chdir:workspace,out:File::NULL,err:File::NULL);facts["gitHandshakeRead"]=Process.wait2(pid).last.success?;rescue SystemCallError;facts["gitHandshakeRead"]=false;end;`,
    `print '{'+facts.map {|key,value| '"'+key+'":'+value.to_s}.join(',')+'}';`,
  ].join("");
}
