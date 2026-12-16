import { describe, it, expect } from "vitest";
import { planIsolatedRun } from "./plan.js";
import type { BackendAvailability, IsolatedRunPlan } from "./types.js";

const NONE: BackendAvailability = {
  bubblewrap: false,
  unshare: false,
  seatbelt: false,
  docker: false,
  podman: false,
};

const basePlan: IsolatedRunPlan = {
  command: "node",
  args: ["-e", "process.exit(0)"],
  cwd: "/work/root",
  network: "none",
};

describe("planIsolatedRun", () => {
  it("does not ignore a gateway filesystem capability on a passthrough request", () => {
    const decision = planIsolatedRun(
      {
        ...basePlan,
        network: "inherit",
        gatewayFilesystem: {
          workspaceRoot: "/accepted/workspace",
          workspaceAccess: "read-only",
          privateStateRoot: "/private/state",
          runtimeReadRoot: "/immutable/runtime",
        },
      },
      NONE,
      "darwin",
    );
    expect(decision.kind).toBe("fail-closed");
    expect(decision.attestation.filesystemEnforced).toBe(false);
  });
  it("passes through an inherited-network run with no enforcement", () => {
    const decision = planIsolatedRun({ ...basePlan, network: "inherit" }, NONE, "linux");
    expect(decision.kind).toBe("passthrough");
    if (decision.kind !== "passthrough") {
      throw new Error("expected passthrough");
    }
    expect(decision.command).toBe("node");
    expect(decision.args).toEqual(["-e", "process.exit(0)"]);
    expect(decision.attestation).toEqual({
      backend: "none",
      networkEnforced: false,
      filesystemEnforced: false,
      platform: "linux",
    });
  });

  it("wraps a network:'none' run when an enforcing backend exists, attesting enforcement", () => {
    const decision = planIsolatedRun(basePlan, { ...NONE, bubblewrap: true }, "linux");
    expect(decision.kind).toBe("wrapped");
    if (decision.kind !== "wrapped") {
      throw new Error("expected wrapped");
    }
    expect(decision.command).toBe("bwrap");
    expect(decision.args).toContain("--unshare-net");
    expect(decision.attestation).toEqual({
      backend: "bubblewrap",
      networkEnforced: true,
      filesystemEnforced: false,
      platform: "linux",
    });
  });

  it("fails closed when network:'none' is requested but no backend can enforce it", () => {
    const decision = planIsolatedRun(basePlan, NONE, "linux");
    expect(decision.kind).toBe("fail-closed");
    if (decision.kind !== "fail-closed") {
      throw new Error("expected fail-closed");
    }
    expect(decision.reason).toContain('network: "none"');
    expect(decision.attestation.networkEnforced).toBe(false);
    expect(decision.attestation.filesystemEnforced).toBe(false);
    expect(decision.attestation.backend).toBe("none");
  });

  it("requires a filesystem-capable backend for execution-root isolation", () => {
    const decision = planIsolatedRun(
      { ...basePlan, filesystem: "execution-root" },
      { ...NONE, unshare: true, seatbelt: true },
      "linux",
    );
    expect(decision.kind).toBe("fail-closed");
  });

  it("attests filesystem enforcement for strict bubblewrap execution-root runs", () => {
    const decision = planIsolatedRun(
      { ...basePlan, filesystem: "execution-root" },
      { ...NONE, bubblewrap: true },
      "linux",
    );
    expect(decision.kind).toBe("wrapped");
    if (decision.kind !== "wrapped") {
      throw new Error("expected wrapped");
    }
    expect(decision.attestation).toEqual({
      backend: "bubblewrap",
      networkEnforced: true,
      filesystemEnforced: true,
      platform: "linux",
    });
  });

  it("frames a Windows execution-root step to the pinned supervisor (#4496)", () => {
    const decision = planIsolatedRun(
      { ...basePlan, filesystem: "execution-root" },
      { ...NONE, windowsAppContainer: true },
      "win32",
    );
    expect(decision).toEqual({
      kind: "wrapped",
      command: "keiko-runtime-supervisor.exe",
      args: ["--step-supervised-v2"],
      attestation: {
        backend: "windows-appcontainer",
        networkEnforced: true,
        filesystemEnforced: true,
        platform: "win32",
      },
    });
  });

  it("enforces execution-root writes even when network inheritance is allowed", () => {
    const decision = planIsolatedRun(
      { ...basePlan, network: "inherit", filesystem: "execution-root" },
      { ...NONE, bubblewrap: true },
      "linux",
    );
    expect(decision.kind).toBe("wrapped");
    expect(decision.attestation).toMatchObject({
      networkEnforced: false,
      filesystemEnforced: true,
    });
    if (decision.kind !== "wrapped") throw new Error("expected filesystem wrapper");
    expect(decision.args).toContain("--bind");
    expect(decision.args).not.toContain("--unshare-net");
    expect(decision.args).not.toContain("--dev-bind");
  });

  it("keeps macOS filesystem confinement when network inheritance is requested", () => {
    const decision = planIsolatedRun(
      { ...basePlan, network: "inherit", filesystem: "execution-root" },
      { ...NONE, seatbelt: true, docker: true },
      "darwin",
    );
    expect(decision.kind).toBe("wrapped");
    expect(decision.attestation).toMatchObject({
      backend: "container-docker",
      networkEnforced: false,
      filesystemEnforced: true,
    });
    if (decision.kind !== "wrapped") throw new Error("expected filesystem wrapper");
    expect(decision.command).toBe("docker");
    expect(decision.args).toContain("--read-only");
    expect(decision.args).toContain("--rm");
    expect(decision.args).not.toContain("--network=none");
    expect(decision.args).not.toContain("--network=host");
  });

  it.each(["none", "inherit"] as const)(
    "refuses macOS execution-root with only Seatbelt and network:%s",
    (network) => {
      const decision = planIsolatedRun(
        { ...basePlan, network, filesystem: "execution-root" },
        { ...NONE, seatbelt: true },
        "darwin",
      );
      expect(decision.kind).toBe("fail-closed");
      expect(decision.attestation).toEqual({
        backend: "none",
        networkEnforced: false,
        filesystemEnforced: false,
        platform: "darwin",
      });
    },
  );

  it.each([
    ["docker", "none"],
    ["docker", "inherit"],
    ["podman", "none"],
    ["podman", "inherit"],
  ] as const)(
    "preserves %s execution-root network:%s without a host namespace",
    (backend, network) => {
      const decision = planIsolatedRun(
        { ...basePlan, network, filesystem: "execution-root" },
        { ...NONE, seatbelt: true, [backend]: true },
        "darwin",
      );
      expect(decision.kind).toBe("wrapped");
      if (decision.kind !== "wrapped") throw new Error("expected container lifetime owner");
      expect(decision.command).toBe(backend);
      expect(decision.attestation).toEqual({
        backend: `container-${backend}`,
        networkEnforced: network === "none",
        filesystemEnforced: true,
        platform: "darwin",
      });
      expect(decision.args).toContain("--rm");
      expect(decision.args).toContain("--read-only");
      expect(decision.args).not.toContain("--pid=host");
      expect(decision.args).not.toContain("--network=host");
      expect(decision.args.includes("--network=none")).toBe(network === "none");
    },
  );

  it("fails closed when inherited network has no filesystem-capable backend", () => {
    const decision = planIsolatedRun(
      { ...basePlan, network: "inherit", filesystem: "execution-root" },
      { ...NONE, unshare: true, seatbelt: true },
      "linux",
    );
    expect(decision.kind).toBe("fail-closed");
    expect(decision.attestation.filesystemEnforced).toBe(false);
  });

  it("rejects a gateway request that also asks for unsupported filesystem confinement", () => {
    const decision = planIsolatedRun(
      {
        ...basePlan,
        network: { mode: "gateway", host: "127.0.0.1", port: 1983 },
        filesystem: "execution-root",
      },
      { ...NONE, bubblewrap: true },
      "linux",
    );
    expect(decision.kind).toBe("fail-closed");
  });

  it("selects the container fallback on a platform without a native primitive", () => {
    const decision = planIsolatedRun(basePlan, { ...NONE, docker: true }, "win32");
    expect(decision.kind).toBe("wrapped");
    if (decision.kind !== "wrapped") {
      throw new Error("expected wrapped");
    }
    expect(decision.command).toBe("docker");
    expect(decision.attestation.backend).toBe("container-docker");
    expect(decision.attestation.networkEnforced).toBe(true);
    expect(decision.attestation.filesystemEnforced).toBe(false);
  });
});

describe("planIsolatedRun native profile (#3897)", () => {
  const filesystem = {
    workspaceRoot: "/work/ws",
    workspaceAccess: "read-write" as const,
    privateStateRoot: "/state/run-1",
    runtimeReadRoot: "/opt/keiko/runtime",
  };
  const nativePlan: IsolatedRunPlan = {
    command: "/opt/keiko/runtime/opencode",
    args: ["serve"],
    cwd: "/work/ws",
    network: { mode: "gateway", host: "127.0.0.1", port: 1983 },
    gatewayProfile: "keiko-native",
    gatewayFilesystem: filesystem,
  };

  it("refuses a native run that carries no accepted filesystem on every platform", () => {
    const { gatewayFilesystem: _omitted, ...withoutFilesystem } = nativePlan;
    for (const platform of ["linux", "darwin"] as const) {
      const decision = planIsolatedRun(
        withoutFilesystem,
        { ...NONE, bubblewrap: true, unshare: true, seatbelt: true },
        platform,
      );
      expect(decision.kind).toBe("fail-closed");
      expect(decision.attestation.filesystemEnforced).toBe(false);
    }
  });

  it("refuses a Linux native run under bubblewrap and under unshare (#3897)", () => {
    for (const backend of [{ bubblewrap: true }, { unshare: true }]) {
      const decision = planIsolatedRun(nativePlan, { ...NONE, ...backend }, "linux");
      expect(decision.kind).toBe("fail-closed");
      expect(decision.attestation.filesystemEnforced).toBe(false);
    }
  });

  it("attests network enforcement only below Full access", () => {
    const below = planIsolatedRun(nativePlan, { ...NONE, seatbelt: true }, "darwin");
    const full = planIsolatedRun(
      { ...nativePlan, gatewayEgress: "inherited" },
      { ...NONE, seatbelt: true },
      "darwin",
    );
    expect(below.attestation.networkEnforced).toBe(true);
    expect(full.attestation.networkEnforced).toBe(false);
    expect(full.attestation.filesystemEnforced).toBe(true);
  });

  it("keeps the Linux gateway profile out of the filesystem confinement", () => {
    const decision = planIsolatedRun(
      { ...nativePlan, gatewayProfile: "keiko-gateway" },
      { ...NONE, bubblewrap: true },
      "linux",
    );
    expect(decision.kind).toBe("fail-closed");
  });
});
