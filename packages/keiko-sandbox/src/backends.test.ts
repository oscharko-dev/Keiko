import { describe, it, expect } from "vitest";
import {
  buildGatewaySeatbeltCommand,
  buildWrappedCommand,
  DEFAULT_CONTAINER_IMAGE,
  EXECUTION_ROOT_MOUNT,
  EXECUTION_ROOT_TMP,
  executionRootSeatbeltEnvironment,
  executionRootSystemReadRoots,
  SEATBELT_DENY_EGRESS_PROFILE,
  type WrappedCommand,
} from "./backends.js";
import { SANDBOX_MEMBER_SHELL, sandboxMemberLaunch } from "./darwin-sandbox-membership.js";
import { LOCAL_AUTHORITY_SEATBELT_RULE } from "./seatbelt-credential-paths.js";
import {
  executionGitPath,
  executionRootSeatbeltProfile,
  OWN_PROCESS_TARGETS_SEATBELT_RULE,
} from "./seatbelt-execution-root.js";
import type { IsolatedRunPlan, NetworkGatewayPolicy } from "./types.js";

const plan: IsolatedRunPlan = {
  command: "node",
  args: ["-e", "process.exit(0)"],
  cwd: "/work/root",
  network: "none",
};

function expectWrapped(command: WrappedCommand | undefined): WrappedCommand {
  expect(command).toBeDefined();
  if (command === undefined) {
    throw new Error("expected a wrapped command");
  }
  return command;
}

describe("buildWrappedCommand", () => {
  it("pins the default container backend to the governed Node.js 24 LTS patch", () => {
    expect(DEFAULT_CONTAINER_IMAGE).toBe("node:26.13.1-slim");
  });

  it("bubblewrap preserves compatibility mode for network-only runs", () => {
    const wrapped = expectWrapped(buildWrappedCommand("bubblewrap", plan));
    expect(wrapped.command).toBe("bwrap");
    expect(wrapped.args).toEqual([
      "--unshare-net",
      "--die-with-parent",
      "--dev-bind",
      "/",
      "/",
      "--chdir",
      "/work/root",
      "--",
      "node",
      "-e",
      "process.exit(0)",
    ]);
  });

  it("bubblewrap execution-root mode avoids a broad host-root bind", () => {
    const wrapped = expectWrapped(
      buildWrappedCommand("bubblewrap", { ...plan, filesystem: "execution-root" }),
    );
    expect(wrapped.command).toBe("bwrap");
    expect(wrapped.args).toEqual([
      "--unshare-net",
      "--die-with-parent",
      "--new-session",
      "--unshare-pid",
      "--proc",
      "/proc",
      "--dev",
      "/dev",
      "--setenv",
      "HOME",
      "/tmp",
      "--setenv",
      "USERPROFILE",
      "/tmp",
      "--setenv",
      "TMPDIR",
      "/tmp",
      "--ro-bind-try",
      "/usr",
      "/usr",
      "--ro-bind-try",
      "/bin",
      "/bin",
      "--ro-bind-try",
      "/lib",
      "/lib",
      "--ro-bind-try",
      "/lib64",
      "/lib64",
      "--ro-bind-try",
      "/opt",
      "/opt",
      "--ro-bind-try",
      "/nix/store",
      "/nix/store",
      "--dir",
      EXECUTION_ROOT_MOUNT,
      "--bind",
      "/work/root",
      EXECUTION_ROOT_MOUNT,
      "--dir",
      EXECUTION_ROOT_TMP,
      "--symlink",
      EXECUTION_ROOT_TMP,
      "/tmp",
      "--chdir",
      EXECUTION_ROOT_MOUNT,
      "--",
      "node",
      "-e",
      "process.exit(0)",
    ]);
  });

  it("bubblewrap execution-root mode read-only binds an absolute command directory", () => {
    const wrapped = expectWrapped(
      buildWrappedCommand("bubblewrap", {
        ...plan,
        command: "/usr/local/bin/node",
        filesystem: "execution-root",
      }),
    );
    expect(wrapped.args).toEqual([
      "--unshare-net",
      "--die-with-parent",
      "--new-session",
      "--unshare-pid",
      "--proc",
      "/proc",
      "--dev",
      "/dev",
      "--setenv",
      "HOME",
      "/tmp",
      "--setenv",
      "USERPROFILE",
      "/tmp",
      "--setenv",
      "TMPDIR",
      "/tmp",
      "--ro-bind-try",
      "/usr",
      "/usr",
      "--ro-bind-try",
      "/bin",
      "/bin",
      "--ro-bind-try",
      "/lib",
      "/lib",
      "--ro-bind-try",
      "/lib64",
      "/lib64",
      "--ro-bind-try",
      "/opt",
      "/opt",
      "--ro-bind-try",
      "/nix/store",
      "/nix/store",
      "--ro-bind-try",
      "/usr/local/bin",
      "/usr/local/bin",
      "--dir",
      EXECUTION_ROOT_MOUNT,
      "--bind",
      "/work/root",
      EXECUTION_ROOT_MOUNT,
      "--dir",
      EXECUTION_ROOT_TMP,
      "--symlink",
      EXECUTION_ROOT_TMP,
      "/tmp",
      "--chdir",
      EXECUTION_ROOT_MOUNT,
      "--",
      "/usr/local/bin/node",
      "-e",
      "process.exit(0)",
    ]);
  });

  // PR #4095: the execution root is the caller's real worktree, so the shared tmp directory left
  // npm logs and Node's compile cache behind as untracked files after every governed verification.
  it("bubblewrap execution-root mode gives the child the caller's per-run tmp directory", () => {
    const wrapped = expectWrapped(
      buildWrappedCommand("bubblewrap", {
        ...plan,
        filesystem: "execution-root",
        executionTmp: "/work/root/.keiko-home-AbC123",
      }),
    );
    const perRunTmp = `${EXECUTION_ROOT_MOUNT}/.keiko-home-AbC123`;
    const chdir = wrapped.args.indexOf("--chdir");
    expect(wrapped.args.slice(chdir - 5, chdir)).toEqual([
      "--dir",
      perRunTmp,
      "--symlink",
      perRunTmp,
      "/tmp",
    ]);
    expect(wrapped.args).not.toContain(EXECUTION_ROOT_TMP);
    expect(wrapped.args).toEqual(
      expect.arrayContaining(["--setenv", "HOME", "/tmp", "--setenv", "TMPDIR", "/tmp"]),
    );
  });

  it("refuses a per-run tmp directory that is not a direct child of the execution root", () => {
    for (const executionTmp of [
      "/work/other/.keiko-home-AbC123",
      "/work/root/nested/.keiko-home-AbC123",
      "/work/root",
      "/work/root/..",
      "/work/root/.keiko-home-\0",
    ]) {
      expect(() =>
        buildWrappedCommand("bubblewrap", { ...plan, filesystem: "execution-root", executionTmp }),
      ).toThrow("sandbox-execution-tmp-invalid");
    }
  });

  it("keeps execution-root process confinement when networking is explicitly inherited", () => {
    const wrapped = expectWrapped(
      buildWrappedCommand("bubblewrap", {
        ...plan,
        filesystem: "execution-root",
        network: "inherit",
      }),
    );
    expect(wrapped.command).toBe("bwrap");
    expect(wrapped.args).toContain("--unshare-pid");
    expect(wrapped.args).not.toContain("--unshare-net");
  });

  it("unshare maps root and creates a fresh network namespace", () => {
    const wrapped = expectWrapped(buildWrappedCommand("unshare", plan));
    expect(wrapped.command).toBe("unshare");
    expect(wrapped.args).toEqual(["--map-root-user", "--net", "node", "-e", "process.exit(0)"]);
  });

  it("seatbelt denies outbound egress via the deny profile", () => {
    const wrapped = expectWrapped(buildWrappedCommand("seatbelt", plan));
    expect(wrapped.command).toBe("/usr/bin/sandbox-exec");
    expect(wrapped.args[0]).toBe("-p");
    expect(wrapped.args[1]).toBe(SEATBELT_DENY_EGRESS_PROFILE);
    expect(wrapped.args.slice(2)).toEqual(["node", "-e", "process.exit(0)"]);
  });

  it("supports execution-root Seatbelt without granting the host home or loopback network", () => {
    const wrapped = expectWrapped(
      buildWrappedCommand("seatbelt", {
        ...plan,
        filesystem: "execution-root",
        cwd: '/work/root"quoted',
      }),
    );
    const profile = wrapped.args[1];
    expect(profile).toContain(
      "(deny file-read* file-write* network* mach-lookup appleevent-send lsopen)",
    );
    expect(profile).toContain('(subpath "/work/root\\"quoted")');
    expect(profile).toContain(OWN_PROCESS_TARGETS_SEATBELT_RULE);
    expect(profile).not.toContain("localhost");
    expect(profile).not.toContain('(subpath "/Users")');
    const home = "/Users/test-owner";
    const nvm = `${home}/.nvm/versions/node/v24/bin`;
    const bounded = executionRootSeatbeltProfile({ ...plan, filesystem: "execution-root" }, [nvm]);
    expect(bounded).toContain(`(subpath ${JSON.stringify(nvm)})`);
    expect(bounded).not.toContain(`(subpath ${JSON.stringify(home)})`);
  });

  // #4878: the step starts beside its sandbox member, in the same instance, so the member can end
  // every process the step leaves behind. Network-only runs own no execution root and keep the
  // plain command.
  it("starts an execution-root Seatbelt step beside its sandbox member", () => {
    const wrapped = expectWrapped(
      buildWrappedCommand("seatbelt", { ...plan, filesystem: "execution-root" }),
    );
    const launch = sandboxMemberLaunch(plan.command, plan.args);
    expect(wrapped.command).toBe("/usr/bin/sandbox-exec");
    expect(wrapped.args.slice(2)).toEqual([launch.executable, ...launch.args]);
    expect(launch.executable).toBe(SANDBOX_MEMBER_SHELL);
    expect(launch.args.slice(-3)).toEqual(["node", "-e", "process.exit(0)"]);
    // The profile admits the shell and the member's interpreter, and signals only its own instance.
    expect(wrapped.args[1]).toContain('(subpath "/bin")');
    expect(wrapped.args[1]).toContain('(subpath "/usr/bin")');
    expect(wrapped.args[1]).toContain(OWN_PROCESS_TARGETS_SEATBELT_RULE);
    const networkOnly = expectWrapped(buildWrappedCommand("seatbelt", plan));
    expect(networkOnly.args.slice(2)).toEqual(["node", "-e", "process.exit(0)"]);
  });

  // #4673 M-1/M-2/M-3: a step creates no launchd job, links or clones nothing from outside its
  // root, and never writes the repository's Git metadata, Keiko's folder or a root `.env` file.
  it("closes host escapes and protects .git, .keiko and .env in an execution-root step", () => {
    const profile = executionRootSeatbeltProfile(
      { ...plan, filesystem: "execution-root", cwd: "/work/my root.v2" },
      [],
    );
    const writeAllow = profile.indexOf('(allow file-write* (subpath "/work/my root.v2")');
    expect(writeAllow).toBeGreaterThan(-1);
    const tail = profile.slice(writeAllow);
    expect(tail).toContain("(deny job-creation)");
    expect(tail).toContain(
      '(deny file-link file-clone)(allow file-link file-clone (subpath "/work/my root.v2"))',
    );
    expect(tail).toContain(
      '(deny file-write* (subpath "/work/my root.v2/.git") (subpath "/work/my root.v2/.keiko") ' +
        '(regex "^/work/my.root[.]v2/[.]env[^/]*$"))',
    );
    // The running Keiko's local authority files stay unreadable inside the checkout (#4673).
    expect(profile.endsWith(LOCAL_AUTHORITY_SEATBELT_RULE)).toBe(true);
    expect(LOCAL_AUTHORITY_SEATBELT_RULE).toMatch(/^\(deny file-read\* file-write\* /u);
  });

  it("does not import broad Linux install roots or mutable System volumes into macOS", () => {
    const wrapped = expectWrapped(
      buildWrappedCommand("seatbelt", {
        ...plan,
        command: "/trusted/node/bin/node",
        filesystem: "execution-root",
      }),
    );
    expect(wrapped.args[1]).not.toContain('(subpath "/opt")');
    expect(wrapped.args[1]).not.toContain('(subpath "/usr")');
    expect(wrapped.args[1]).not.toContain('(subpath "/System")');
    expect(wrapped.args[1]).toContain('(subpath "/System/Library")');
    expect(wrapped.args[1]).toContain('(literal "/private/var/select/sh")');
  });

  it("admits a resolved npm package without granting its installation parent's other files", () => {
    const wrapped = expectWrapped(
      buildWrappedCommand("seatbelt", {
        ...plan,
        filesystem: "execution-root",
        command: "/trusted/node/lib/node_modules/npm/bin/npx-cli.js",
      }),
    );
    expect(wrapped.args[1]).toContain('(subpath "/trusted/node/lib/node_modules/npm")');
    expect(wrapped.args[1]).not.toContain('(subpath "/trusted/node")');
  });

  it.each(["relative/root", "/work/root\nother", "/work/root\0other", "/work/root\tother"])(
    "refuses an unsafe execution root before building the profile: %j",
    (cwd) => {
      expect(() =>
        buildWrappedCommand("seatbelt", { ...plan, filesystem: "execution-root", cwd }),
      ).toThrow("seatbelt-execution-root-invalid");
    },
  );

  it("the seatbelt profile denies remote egress and local services but keeps loopback", () => {
    expect(SEATBELT_DENY_EGRESS_PROFILE).toContain("(deny network-outbound)");
    expect(SEATBELT_DENY_EGRESS_PROFILE).not.toContain("(remote unix-socket)");
    expect(SEATBELT_DENY_EGRESS_PROFILE).toContain('(remote ip "localhost:*")');
    expect(SEATBELT_DENY_EGRESS_PROFILE).toContain(
      '(allow network-outbound (literal "/private/var/run/mDNSResponder"))',
    );
    for (const rule of [
      "(deny appleevent-send)",
      "(deny lsopen)",
      "(deny job-creation)",
      '(global-name "com.apple.pasteboard.1")',
      '(global-name "com.apple.SecurityServer")',
      OWN_PROCESS_TARGETS_SEATBELT_RULE,
    ]) {
      expect(SEATBELT_DENY_EGRESS_PROFILE).toContain(rule);
    }
  });

  it("container backends run with no network and bind-mount the execution root", () => {
    for (const [backend, bin] of [
      ["container-docker", "docker"],
      ["container-podman", "podman"],
    ] as const) {
      const wrapped = expectWrapped(buildWrappedCommand(backend, plan));
      expect(wrapped.command).toBe(bin);
      expect(wrapped.args).toEqual([
        "run",
        "--rm",
        "--network=none",
        "--volume",
        "/work/root:/work/root:rw",
        "--workdir",
        "/work/root",
        DEFAULT_CONTAINER_IMAGE,
        "node",
        "-e",
        "process.exit(0)",
      ]);
    }
  });

  it("container execution-root mode uses a read-only image root plus private tmp", () => {
    const wrapped = expectWrapped(
      buildWrappedCommand("container-docker", { ...plan, filesystem: "execution-root" }),
    );
    expect(wrapped.args).toEqual([
      "run",
      "--rm",
      "--network=none",
      "--read-only",
      "--tmpfs",
      "/tmp:rw,nosuid,nodev,size=256m",
      "--volume",
      "/work/root:/work/root:rw",
      "--workdir",
      "/work/root",
      DEFAULT_CONTAINER_IMAGE,
      "node",
      "-e",
      "process.exit(0)",
    ]);
  });

  // #4068: a Windows host runs the container fallback in a Linux engine (Docker Desktop, podman
  // machine). Mirroring `C:\work\root` as the container path gave `C:\work\root:C:\work\root:rw`,
  // which the engine rejects before the step starts ("too many colons", exit 125), so every
  // enforced verification step on Windows failed. A host path that is not POSIX-absolute is mounted
  // at the sandbox's own execution-root path instead, and the step runs from there.
  it("container backends mount a Windows execution root at a POSIX container path", () => {
    for (const cwd of ["C:\\work\\root", "\\\\?\\C:\\work\\root", "\\\\server\\share\\root"]) {
      for (const filesystem of ["inherit", "execution-root"] as const) {
        const wrapped = expectWrapped(
          buildWrappedCommand("container-docker", { ...plan, cwd, filesystem }),
        );
        const volume = wrapped.args.indexOf("--volume");
        const workdir = wrapped.args.indexOf("--workdir");
        expect(wrapped.args[volume + 1]).toBe(`${cwd}:${EXECUTION_ROOT_MOUNT}:rw`);
        expect(wrapped.args[workdir + 1]).toBe(EXECUTION_ROOT_MOUNT);
        expect(wrapped.args.slice(-4)).toEqual([
          DEFAULT_CONTAINER_IMAGE,
          "node",
          "-e",
          "process.exit(0)",
        ]);
      }
    }
  });

  it("returns undefined for the 'none' backend (no enforcing wrapper)", () => {
    expect(buildWrappedCommand("none", plan)).toBeUndefined();
  });

  it("fails closed for an unsupported backend value", () => {
    expect(() => buildWrappedCommand("unsupported" as never, plan)).toThrow(
      "Unsupported sandbox backend: unsupported",
    );
  });

  it("preserves an empty argument list", () => {
    const wrapped = expectWrapped(
      buildWrappedCommand("seatbelt", { ...plan, args: [], command: "true" }),
    );
    expect(wrapped.args).toEqual(["-p", SEATBELT_DENY_EGRESS_PROFILE, "true"]);
  });
});

describe("buildGatewaySeatbeltCommand child process policy (#3390 live run)", () => {
  const gateway: NetworkGatewayPolicy = { mode: "gateway", host: "127.0.0.1", port: 1983 };

  // Regression pin: `(deny process-fork)` broke the OpenCode git handshake. Fork itself therefore
  // remains available, but the executable transition is deny-by-default and admits only the
  // verified runtime plus the one caller-attested Git executable (#3394 T47) — no conventional
  // Xcode/CommandLineTools path is trusted unconditionally, since a local user can replace it.
  it("denies arbitrary child executables while admitting only the runtime and the attested git", () => {
    const wrapped = buildGatewaySeatbeltCommand(
      gateway,
      "/trusted/opencode",
      ["serve"],
      "/qualified/apple/git",
    );
    const profile = wrapped.args[1];
    expect(profile).not.toContain("process-fork");
    expect(profile).toContain("(deny process-exec)");
    expect(profile).toContain('(literal "/trusted/opencode")');
    expect(profile).toContain('(literal "/qualified/apple/git")');
    expect(profile).not.toContain('(literal "/usr/bin/git")');
    expect(profile).not.toContain("CommandLineTools");
    expect(profile).not.toContain("Xcode.app");
    expect(profile).not.toContain("(allow process-exec)");
    for (const denied of ["network*", "mach-lookup", "appleevent-send", "lsopen"])
      expect(profile).toContain(`(deny ${denied})`);
    // #3897 review (P1): the gateway profile also starts from `allow default`, so it carries the
    // same own-process rule as the native and execution-root profiles, exactly once.
    expect(profile?.split(OWN_PROCESS_TARGETS_SEATBELT_RULE)).toHaveLength(2);
  });

  it("rejects a relative runtime executable before compiling the profile", () => {
    expect(() =>
      buildGatewaySeatbeltCommand(gateway, "opencode", ["serve"], "/qualified/apple/git"),
    ).toThrow("gateway-seatbelt-command-not-absolute");
  });

  // #3897: the native profile runs the agent's own toolchains like standalone OpenCode; at Full
  // access the wrapper also leaves egress inherited. What it always enforces is the filesystem
  // boundary and the service escapes. The pins below keep the original inherited-exec,
  // inherited-egress shape for `inherited` and add the kernel read allowlist.
  const nativeFilesystem = {
    workspaceRoot: "/accepted/workspace",
    workspaceAccess: "read-write" as const,
    privateStateRoot: "/private/state",
    runtimeReadRoot: "/immutable/runtime",
    deniedReadRoots: ["/Users/owner/.ssh", "/Users/owner/Library/Application Support/Keiko"],
    toolchainReadRoots: ["/opt/homebrew"],
  };

  function nativeProfile(egress?: "inherited" | "loopback-only"): string {
    return (
      buildGatewaySeatbeltCommand(
        gateway,
        "/trusted/opencode",
        ["serve"],
        "/qualified/apple/git",
        nativeFilesystem,
        "keiko-native",
        egress,
      ).args[1] ?? ""
    );
  }

  // OpenCode reads machine-wide configuration from these two trees and lets it win over the
  // configuration Keiko hands the run. The read boundary is what keeps it out on macOS.
  it("keeps machine-wide OpenCode configuration outside the native read boundary", () => {
    const profile = nativeProfile("inherited");
    expect(profile).not.toContain('(subpath "/Library")');
    expect(profile).not.toContain('(subpath "/Library/Application Support');
    expect(profile).not.toContain('(subpath "/Library/Managed Preferences');
  });

  it("compiles the native profile with inherited exec and egress at Full access", () => {
    const wrapped = buildGatewaySeatbeltCommand(
      gateway,
      "/trusted/opencode",
      ["serve"],
      "/qualified/apple/git",
      nativeFilesystem,
      "keiko-native",
      "inherited",
    );
    const profile = wrapped.args[1] ?? "";
    expect(wrapped.command).toBe("/usr/bin/sandbox-exec");
    expect(profile).not.toContain("(deny network*)");
    expect(profile).not.toContain("(deny process-exec)");
    expect(profile).not.toContain("(deny mach-lookup)");
    for (const denied of ["appleevent-send", "lsopen"])
      expect(profile).toContain(`(deny ${denied})`);
    // #4271: named services only; a toolchain's other lookups stay open (see the pin above).
    for (const service of [
      "com.apple.pasteboard.1",
      "com.apple.pboard",
      "com.apple.SecurityServer",
      "com.apple.secd",
      "com.apple.securityd.xpc",
      "com.apple.security.agent",
      "com.apple.SecurityAgent",
    ])
      expect(profile).toContain(`(global-name "${service}")`);
    expect(profile).toContain('(subpath "/usr/local/var")');
    expect(profile).toContain('(subpath "/accepted/workspace")');
    expect(profile).toContain('(deny file-read* file-write* (subpath "/Users/owner/.ssh")');
    // The workspace and the private state root are re-allowed after the denied roots, so Keiko's
    // own state directory may contain both (managed task workspaces do live there) while every
    // other file of that directory stays unreadable (#3897).
    expect(
      profile.lastIndexOf(
        '(allow file-read* file-write* (subpath "/accepted/workspace") (subpath "/private/state"))',
      ),
    ).toBeGreaterThan(profile.lastIndexOf('(deny file-read* file-write* (subpath "/Users'));
  });

  // Strengthens the former `(deny file-write*)` pin: reads are denied by default as well, so the
  // process can open only the admitted roots (finding A, #3897).
  it("denies reads and writes by default and admits only the explicit roots", () => {
    const profile = nativeProfile("inherited");
    expect(profile.indexOf("(deny file-read* file-write*)")).toBeGreaterThan(
      profile.indexOf("(allow default)"),
    );
    expect(profile).toContain('(subpath "/opt/homebrew")');
    expect(profile).toContain('(subpath "/immutable/runtime")');
    expect(profile).not.toContain('(subpath "/Users")');
    expect(profile).not.toContain('(subpath "/System/Volumes/Data")');
    // Credential names are denied LAST, after the workspace re-allow, so a `.env` inside the
    // workspace cannot be reopened by any earlier rule.
    expect(profile.lastIndexOf("(deny file-read* file-write* ")).toBeGreaterThan(
      profile.lastIndexOf("(allow file-read* file-write* (subpath"),
    );
    expect(profile.endsWith("))")).toBe(true);
  });

  it("confines network to loopback below Full access and fails closed without a disposition", () => {
    const loopback =
      '(deny network*)(allow network-outbound (remote ip "localhost:*"))' +
      '(allow network-inbound (local ip "localhost:*"))' +
      '(allow network-bind (local ip "localhost:*"))';
    expect(nativeProfile("loopback-only").endsWith(loopback)).toBe(true);
    // An absent disposition is the restrictive one; only an explicit `inherited` opens egress.
    expect(nativeProfile()).toBe(nativeProfile("loopback-only"));
    expect(nativeProfile("inherited")).not.toContain("(deny network*)");
    expect(nativeProfile("loopback-only")).not.toContain("remote unix-socket");
  });

  // ADR-0141: a run reaches Keiko only through its runtime port; the ports serving the BFF's human
  // routes are denied after every network allow, in both dispositions.
  it("denies the BFF's human ports last in every network disposition", () => {
    const deny = (port: number): string =>
      `(deny network-outbound (remote ip "localhost:${String(port)}"))`;
    for (const egress of ["inherited", "loopback-only"] as const) {
      const profile =
        buildGatewaySeatbeltCommand(
          gateway,
          "/trusted/opencode",
          ["serve"],
          "/qualified/apple/git",
          { ...nativeFilesystem, deniedLoopbackPorts: [1983, 61_234] },
          "keiko-native",
          egress,
        ).args[1] ?? "";
      expect(profile.endsWith(deny(1983) + deny(61_234))).toBe(true);
      expect(profile.lastIndexOf(deny(1983))).toBeGreaterThan(
        profile.lastIndexOf("(allow network"),
      );
    }
    // #4673: a `require-not` carve-out does not apply to network filters (ADR-0137), so none is
    // emitted; the human routes' own refusal is the boundary below Full access.
    expect(
      buildGatewaySeatbeltCommand(
        gateway,
        "/trusted/opencode",
        ["serve"],
        "/qualified/apple/git",
        { ...nativeFilesystem, deniedLoopbackPorts: [1983] },
        "keiko-native",
        "loopback-only",
      ).args[1],
    ).not.toContain("require-not (remote ip");
    expect(nativeProfile("inherited")).not.toContain("(deny network-outbound (remote ip");
  });

  // #4673 M-1/M-2/M-4: no launchd job, no link or clone of a file outside the run's own roots, no
  // task port of another process, in every network disposition.
  it("closes launchd, link, clone and task-port escapes in the native profile", () => {
    for (const egress of ["inherited", "loopback-only"] as const) {
      const profile = nativeProfile(egress);
      expect(profile).toContain("(deny job-creation)");
      expect(profile).toContain(
        '(deny file-link file-clone)(allow file-link file-clone (subpath "/accepted/workspace") (subpath "/private/state"))',
      );
      expect(profile).toContain("(deny signal process-info* mach-priv-task-port mach-task-name)");
    }
  });

  it("refuses denied loopback ports that are not distinct TCP ports", () => {
    for (const deniedLoopbackPorts of [[], [0], [65_536], [1.5], [1983, 1983], [1, 2, 3, 4, 5]])
      expect(() =>
        buildGatewaySeatbeltCommand(
          gateway,
          "/trusted/opencode",
          [],
          "/git",
          { ...nativeFilesystem, deniedLoopbackPorts },
          "keiko-native",
        ),
      ).toThrow("native-seatbelt-filesystem-invalid");
  });

  it("refuses a native profile without a writable filesystem", () => {
    expect(() =>
      buildGatewaySeatbeltCommand(
        gateway,
        "/trusted/opencode",
        ["serve"],
        "/git",
        undefined,
        "keiko-native",
      ),
    ).toThrow("native-seatbelt-filesystem-invalid");
    expect(() =>
      buildGatewaySeatbeltCommand(
        gateway,
        "/trusted/opencode",
        ["serve"],
        "/git",
        { ...nativeFilesystem, workspaceAccess: "read-only" },
        "keiko-native",
      ),
    ).toThrow("native-seatbelt-filesystem-invalid");
  });

  it("refuses toolchain roots that would open a top-level directory", () => {
    for (const toolchainReadRoots of [["/Users"], ["/"], ["relative/root"]])
      expect(() =>
        buildGatewaySeatbeltCommand(
          gateway,
          "/trusted/opencode",
          [],
          "/git",
          { ...nativeFilesystem, toolchainReadRoots },
          "keiko-native",
        ),
      ).toThrow("native-seatbelt-filesystem-invalid");
  });
});

// #3900 AC5: an operator-accepted external reference is a read-only root; the denied roots and the
// credential names stay unreadable inside it, and it can never open a top-level directory or
// overlap the workspace or the private state.
describe("native accepted external read roots (#3900 AC5)", () => {
  const gateway: NetworkGatewayPolicy = { mode: "gateway", host: "127.0.0.1", port: 1983 };
  const filesystem = {
    workspaceRoot: "/accepted/workspace",
    workspaceAccess: "read-write" as const,
    privateStateRoot: "/private/state",
    runtimeReadRoot: "/immutable/runtime",
    deniedReadRoots: ["/Users/owner/.ssh"],
  };
  const profileWith = (externalReadRoots: readonly string[]): string =>
    buildGatewaySeatbeltCommand(
      gateway,
      "/trusted/opencode",
      [],
      "/git",
      { ...filesystem, externalReadRoots },
      "keiko-native",
    ).args[1] ?? "";

  it("reads an accepted root, never writes it, and keeps the denials after it", () => {
    const profile = profileWith(["/Users/owner/reference/docs"]);
    const allowed = profile.indexOf('(subpath "/Users/owner/reference/docs")');
    expect(allowed).toBeGreaterThan(-1);
    expect(profile.slice(0, allowed)).toContain("(allow file-read*");
    const writes = profile.match(/\(allow file-write\*[^)]*(?:\([^)]*\)[^)]*)*\)/gu) ?? [];
    expect(writes.join("")).not.toContain("/Users/owner/reference/docs");
    expect(
      profile.indexOf('(deny file-read* file-write* (subpath "/Users/owner/.ssh"))'),
    ).toBeGreaterThan(allowed);
  });

  it("refuses a denied root the profile would reopen as its own", () => {
    for (const own of ["/accepted/workspace", "/private/state"])
      expect(() =>
        buildGatewaySeatbeltCommand(
          gateway,
          "/trusted/opencode",
          [],
          "/git",
          { ...filesystem, deniedReadRoots: [own] },
          "keiko-native",
        ),
      ).toThrow("native-seatbelt-filesystem-invalid");
  });

  it("refuses a top-level, relative, overlapping or excess root", () => {
    for (const externalReadRoots of [
      ["/Users"],
      ["/Users/owner"],
      ["relative/root"],
      ["/accepted/workspace/sub"],
      ["/accepted"],
      ["/private/state/x/y"],
      Array.from({ length: 9 }, (_, index) => `/Users/owner/ref/r${String(index)}`),
    ])
      expect(() => profileWith(externalReadRoots), externalReadRoots.join()).toThrow(
        "native-seatbelt-filesystem-invalid",
      );
  });
});

describe("native Git metadata read roots (#3897 review)", () => {
  const gateway: NetworkGatewayPolicy = { mode: "gateway", host: "127.0.0.1", port: 1983 };
  const filesystem = {
    workspaceRoot: "/accepted/workspace",
    workspaceAccess: "read-write" as const,
    privateStateRoot: "/private/state",
    runtimeReadRoot: "/immutable/runtime",
    deniedReadRoots: ["/Users/owner/Library/Application Support/Keiko"],
  };

  function profile(gitMetadataReadRoots: unknown): string {
    return (
      buildGatewaySeatbeltCommand(
        gateway,
        "/trusted/opencode",
        ["serve"],
        "/git",
        { ...filesystem, gitMetadataReadRoots } as never,
        "keiko-native",
      ).args[1] ?? ""
    );
  }

  it("opens a proven common Git directory read-only, after the denied roots, before credentials", () => {
    const rules = profile(["/Users/owner/Library/Application Support/Keiko/repos/app/.git"]);
    const allow =
      '(allow file-read* (subpath "/Users/owner/Library/Application Support/Keiko/repos/app/.git"))';
    expect(rules).toContain(allow);
    const deniedRoots =
      '(deny file-read* file-write* (subpath "/Users/owner/Library/Application Support/Keiko"))';
    expect(rules.indexOf(allow)).toBeGreaterThan(rules.indexOf(deniedRoots));
    // The credential names are denied by the last rule, inside the Git directory too.
    expect(rules.indexOf(allow)).toBeLessThan(rules.lastIndexOf("(deny file-read"));
    expect(rules).not.toMatch(/file-write\*[^)]*repos\/app\/\.git/u);
    expect(rules).toContain('(literal "/Users/owner/Library/Application Support/Keiko/repos/app")');
    // The repository's own working tree is a node the runtime resolves, never a readable subtree.
    expect(rules).not.toContain(
      '(subpath "/Users/owner/Library/Application Support/Keiko/repos/app")',
    );
  });

  it("adds nothing when no Git metadata root is named", () => {
    expect(profile(undefined)).not.toContain("repos/app");
  });

  it.each([
    ["a top-level directory", ["/Users"]],
    ["the workspace itself", ["/accepted/workspace"]],
    ["a directory inside the workspace", ["/accepted/workspace/.git"]],
    ["an ancestor of the workspace", ["/accepted"]],
    ["the private state", ["/private/state/git"]],
    ["a relative path", ["repo/.git"]],
    ["too many roots", ["/a/1/.git", "/a/2/.git", "/a/3/.git", "/a/4/.git", "/a/5/.git"]],
  ])("refuses %s as a Git metadata root", (_label, roots) => {
    expect(() => profile(roots)).toThrow("native-seatbelt-filesystem-invalid");
  });
});

describe("Linux native profile (#3897): refused until a Linux boundary is qualified", () => {
  const gateway: NetworkGatewayPolicy = { mode: "gateway", host: "127.0.0.1", port: 1983 };
  const nativePlan: IsolatedRunPlan = {
    command: "/opt/keiko/runtime/opencode",
    args: ["serve"],
    cwd: "/work/ws",
    network: gateway,
    gatewayProfile: "keiko-native",
    gatewayFilesystem: {
      workspaceRoot: "/work/ws",
      workspaceAccess: "read-write",
      privateStateRoot: "/state/run-1",
      runtimeReadRoot: "/opt/keiko/runtime",
    },
  };

  // The PR audit executed the previous bubblewrap mount plan in a Linux container: a shell child
  // read a workspace `.env`, and below Full access the runtime could not reach the gateway. Both
  // Linux wrappers therefore refuse a native run instead of launching a weaker boundary.
  it("refuses a native run under bubblewrap and under unshare, in both egress dispositions", () => {
    for (const backend of ["bubblewrap", "unshare"] as const) {
      for (const gatewayEgress of ["loopback-only", "inherited"] as const) {
        expect(() => buildWrappedCommand(backend, { ...nativePlan, gatewayEgress })).toThrow(
          "native-linux-backend-unqualified",
        );
      }
    }
  });

  it("still wraps the qualified gateway profile under bubblewrap", () => {
    const { gatewayProfile: _native, gatewayFilesystem: _filesystem, ...gatewayPlan } = nativePlan;
    expect(() => buildWrappedCommand("bubblewrap", gatewayPlan)).not.toThrow();
  });
});

// #4878: one rule for every step started under the execution-root Seatbelt profile, the product's
// (keiko-tools exec.ts) and the real-kernel test's alike.
describe("executionRootSeatbeltEnvironment", () => {
  const base = { HOME: "/private/state", PATH: "/usr/bin:/bin" };

  it("uses only the attested Git file for the network-denied execution root", () => {
    const executionGit = "/Library/Developer/CommandLineTools/usr/bin/git";
    const step = { ...plan, filesystem: "execution-root", executionGit } as const;
    const wrapper = expectWrapped(buildWrappedCommand("seatbelt", step));
    const profile = wrapper.args[1];
    expect(profile).toContain(`(literal "${executionGit}")`);
    expect(profile).not.toContain('(subpath "/Library/Developer');
    expect(profile).not.toContain("developer_dir");
    expect(profile).not.toContain("/Applications/Xcode");
    expect(profile).toContain("(deny file-read* file-write* network*");
    expect(profile).toContain('(deny file-write* (subpath "/work/root/.git")');
    expect(executionRootSeatbeltEnvironment(base, [], executionGit)).toMatchObject({
      HOME: base.HOME,
      PATH: "/Library/Developer/CommandLineTools/usr/bin:/usr/bin:/bin",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_OPTIONAL_LOCKS: "0",
      GIT_TERMINAL_PROMPT: "0",
    });
    expect(executionRootSeatbeltEnvironment({}, [], executionGit)).toEqual({
      OPENSSL_CONF: "/dev/null",
    });
    const inherited = expectWrapped(
      buildWrappedCommand("seatbelt", { ...step, network: "inherit" }),
    );
    expect(inherited.args[1]).not.toContain(executionGit);
    for (const bad of ["/tmp/git", executionGit + "/../other", "git", "/Users/test/bin/git"]) {
      expect(executionGitPath(bad)).toBeUndefined();
    }
  });

  it("keeps the ambient OpenSSL configuration out of a default step", () => {
    expect(executionRootSeatbeltEnvironment(base, ["-e", "1"])).toEqual({
      ...base,
      OPENSSL_CONF: "/dev/null",
    });
  });

  it("keeps a configuration the caller named, in the environment or as an option", () => {
    for (const name of ["OPENSSL_CONF", "OPENSSL_CONF_INCLUDE", "OPENSSL_MODULES"]) {
      const named = { ...base, [name]: "/admitted/openssl" };
      expect(executionRootSeatbeltEnvironment(named, [])).toEqual(named);
    }
    expect(executionRootSeatbeltEnvironment({ ...base, OPENSSL_CONF: "" }, [])).toEqual({
      ...base,
      OPENSSL_CONF: "",
    });
    expect(executionRootSeatbeltEnvironment(base, ["--openssl-config=/x"])).toEqual(base);
    expect(executionRootSeatbeltEnvironment(base, ["--enable-fips"])).toEqual(base);
    const options = { ...base, NODE_OPTIONS: "--max-old-space-size=4096 --force-fips" };
    expect(executionRootSeatbeltEnvironment(options, [])).toEqual(options);
  });

  it("reads an option only where it starts an argument, and never changes its input", () => {
    const input = { ...base };
    expect(executionRootSeatbeltEnvironment(input, ["-e", "x--openssl-config"])).toMatchObject({
      OPENSSL_CONF: "/dev/null",
    });
    expect(input).toEqual(base);
    const unrelated = { ...base, NODE_OPTIONS: "--max-old-space-size=4096" };
    expect(executionRootSeatbeltEnvironment(unrelated, [])).toEqual({
      ...unrelated,
      OPENSSL_CONF: "/dev/null",
    });
  });
});

describe("executionRootSystemReadRoots", () => {
  it.skipIf(process.platform === "win32").each([
    ["/opt/homebrew", "/usr/local"],
    ["/usr/local", "/opt/homebrew"],
  ])(
    "admits the Node keg library and only the active prefix's dylibs under %s",
    (prefix, inactive) => {
      const keg = `${prefix}/Cellar/node/26.13.1`;
      const roots = executionRootSystemReadRoots(`${keg}/bin/node`);
      expect(roots).toContain(`${keg}/lib`);
      const profile = executionRootSeatbeltProfile(
        { ...plan, filesystem: "execution-root" },
        roots,
      );
      expect(profile).toContain(`(subpath "${keg}/lib")`);
      const library = (base: string): string =>
        `(allow file-read-data (regex "^${base}/(Cellar/[^/]+/[^/]+|opt/[^/]+)/lib/[^/]+[.]dylib$"))`;
      expect(profile).toContain(library(prefix));
      expect(profile).not.toContain(library(inactive));
    },
  );

  it.each(["/opt/homebrew", "/usr/local"])(
    "scopes the relocated npm package to the active Homebrew prefix %s",
    (prefix) => {
      const roots = executionRootSystemReadRoots(`${prefix}/Cellar/node@26/26.13.1_1/bin/node`);
      expect(roots.filter((root) => root.startsWith(`${prefix}/lib`))).toEqual([
        `${prefix}/lib/node_modules/npm`,
      ]);
      expect(roots).not.toContain(
        prefix === "/usr/local"
          ? "/opt/homebrew/lib/node_modules/npm"
          : "/usr/local/lib/node_modules/npm",
      );
      for (const other of ["other", "node-fake", "node@abc", "nested/node"]) {
        expect(
          executionRootSystemReadRoots(`${prefix}/Cellar/${other}/26.13.1/bin/node`),
        ).not.toContain(`${prefix}/lib/node_modules/npm`);
      }
    },
  );

  it.skipIf(process.platform === "win32")("derives a custom Cellar from the Node keg alone", () => {
    const prefix = "/Volumes/Build.Tools/brew";
    const roots = executionRootSystemReadRoots(`${prefix}/Cellar/node@26/26.13.1/bin/node`);
    expect(roots).toContain(`${prefix}/lib/node_modules/npm`);
    const profile = executionRootSeatbeltProfile({ ...plan, filesystem: "execution-root" }, roots);
    expect(profile).toContain("^/Volumes/Build[.]Tools/brew/");
    expect(profile).toContain("/lib/ossl-modules/legacy[.]dylib$");
    expect(profile).toContain("/share/icu/[0-9.]+/icudt[0-9]+l[.]dat$");
    expect(profile).not.toContain(`(subpath "${prefix}/lib")`);
    expect(profile).not.toContain(`(subpath "${prefix}/share")`);
    for (const invalid of ["/tmp/../brew", "/Home/.*", "/Home/a|b", "/tmp//brew"]) {
      const bad = executionRootSystemReadRoots(`${invalid}/Cellar/node/26/bin/node`);
      expect(bad).not.toContain(`${invalid}/lib/node_modules/npm`);
      expect(executionRootSeatbeltProfile(plan, bad)).not.toContain("ossl-modules");
    }
  });

  it("names the OS folders and a Homebrew runtime's own lib folder", () => {
    expect(executionRootSystemReadRoots("/opt/homebrew/Cellar/node/26.13.1/bin/node")).toEqual([
      "/bin",
      "/usr/bin",
      "/usr/lib",
      "/opt/homebrew/Cellar/node/26.13.1/bin",
      "/opt/homebrew/Cellar/node/26.13.1/lib",
      "/opt/homebrew/lib/node_modules/npm",
    ]);
  });
});
