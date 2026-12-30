import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it, onTestFinished, vi, type Mock } from "vitest";
import {
  createRuntimeGatewayConfinement,
  planWindowsGatewayRuntimeSandbox,
} from "@oscharko-dev/keiko-sandbox";
import { createNativeRuntimeProcessBackend } from "./nativeRuntimeProcessBackend.js";
import {
  createRuntimeProcessSupervisor,
  type RuntimeSupervisorLaunchRequest,
} from "./runtimeProcessSupervisor.js";

function launch(runtime: string, workspace: string): RuntimeSupervisorLaunchRequest {
  return {
    runId: "run-4931",
    recoveryHandle: "c".repeat(32),
    treeBindingId: "a".repeat(64),
    executable: runtime,
    args: ["serve"],
    cwd: workspace,
    env: { KEIKO_RUNTIME_MODE: "managed" },
    qualification: {
      platform: "win32",
      arch: "x64",
      backend: "windows-job-object",
      releaseReceipt: `sha256:${"b".repeat(64)}`,
    },
    launchProfile: {
      upstreamEditAuthority: false,
      upstreamShellAuthority: false,
      upstreamGitAuthority: false,
      upstreamDeliveryAuthority: false,
      upstreamConnectorAuthority: false,
      upstreamBrowserAuthority: false,
      unrestrictedNetworkAuthority: false,
    },
    runtimeSource: "keiko-sidecar",
    modelSource: "keiko-model-gateway",
    authorityEnvelopeDigest: "b".repeat(64),
    egressPolicy: { kind: "loopback-only", reviewedEgressReceipt: `sha256:${"b".repeat(64)}` },
  };
}

type Backend = ReturnType<typeof createNativeRuntimeProcessBackend>;
type Preflight = ReturnType<ReturnType<typeof createRuntimeProcessSupervisor>["preflight"]>;

interface WindowsPlanFixture {
  readonly request: RuntimeSupervisorLaunchRequest;
  readonly plan: Extract<Preflight, { readonly ok: true }>["sandbox"];
  readonly startProcess: Mock<() => never>;
  readonly beforeSpawn: Mock;
  readonly admission: { readonly signal: AbortSignal; readonly beforeSpawn: Mock };
  readonly launchAsync: NonNullable<Backend["spawnOwnedTreeAsync"]>;
}

function windowsPlan(): WindowsPlanFixture {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "keiko-runtime-plan-")));
  onTestFinished(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const root = join(dir, "checkout");
  mkdirSync(root);
  const executable = join(dir, "runtime.exe");
  writeFileSync(executable, "fixture only");
  const request = launch(executable, root);
  const startProcess = vi.fn((): never => {
    throw new Error("host boundary reached");
  });
  const backend = createNativeRuntimeProcessBackend({
    helperPath: undefined,
    windowsSupervisorUnavailable: "chosen-standalone",
    useWindowsRelayConfinement: true,
    workspaceRoot: root,
    runtimeRoots: [dirname(executable)],
    gatewayConfinement: createRuntimeGatewayConfinement({
      gatewayUrl: "http://127.0.0.1:1983/api/coding-sidecar/gateway",
      runId: request.runId,
      treeBindingId: request.treeBindingId,
      envelopeDigest: request.authorityEnvelopeDigest,
      runtimeArtifactDigest: "c".repeat(64),
      modelProfileDigest: "d".repeat(64),
    }),
    unguardedProcessHost: {
      startProcess,
      killTree: vi.fn(),
      killProcess: vi.fn(),
      listProcesses: vi.fn(),
    },
  });
  const supervisor = createRuntimeProcessSupervisor({
    backend,
    qualifications: [request.qualification],
    planSandbox: planWindowsGatewayRuntimeSandbox,
  });
  const plan = supervisor.preflight(request);
  if (!plan.ok || backend.spawnOwnedTreeAsync === undefined) {
    throw new Error("Fixture setup failed");
  }
  const beforeSpawn = vi.fn();
  const admission = { signal: new AbortController().signal, beforeSpawn };
  const launchAsync = backend.spawnOwnedTreeAsync.bind(backend);
  return { request, plan: plan.sandbox, startProcess, beforeSpawn, admission, launchAsync };
}

it.each([
  ["command", { command: "different.exe" }],
  ["argument", { args: ["version"] }],
  ["argument count", { args: [] }],
  ["backend", { backend: "unshare" }],
] as const)(
  "checks the prepared Windows %s before the plain process starts",
  async (_field, change) => {
    const { request, plan, startProcess, beforeSpawn, admission, launchAsync } = windowsPlan();
    const altered: typeof plan =
      "backend" in change
        ? { ...plan, attestation: { ...plan.attestation, backend: change.backend } }
        : { ...plan, ...change };
    await expect(launchAsync(request, altered, admission)).rejects.toThrow(
      "native-runtime-request-invalid",
    );
    expect(beforeSpawn).not.toHaveBeenCalled();
    expect(startProcess).not.toHaveBeenCalled();
  },
);

it("continues to the plain host for an unchanged plan", async () => {
  const { request, plan, startProcess, beforeSpawn, admission, launchAsync } = windowsPlan();
  await expect(launchAsync(request, plan, admission)).rejects.toThrow("host boundary reached");
  expect(beforeSpawn).toHaveBeenCalledOnce();
  expect(startProcess).toHaveBeenCalledOnce();
});
