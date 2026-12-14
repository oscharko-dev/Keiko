import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { copyFile, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import { resolveWindowsMsvcEnv, windowsToolFromPath } from "../../scripts/lib/windows-msvc.mjs";
import { withRelayBudgetStage } from "../../scripts/testing/test-windows-relay-confinement.mjs";
import {
  windowsGatewaySources,
  windowsGatewayLibraries,
} from "../../scripts/build-runtime-supervisor.mjs";
// KEIKO-0304: the codec and process helpers below used to live in a per-platform copy alongside a
// second copy under `macos/test-protocol.mjs` that had drifted in six observable ways. Both now
// import them from `./protocol-harness.mjs`, which reconciled each divergence deliberately (see
// its header). Windows owns MSVC compilation, the hermetic environment and its source contract.
import {
  explained,
  fileURLToPath,
  launchPacket as sharedLaunchPacket,
  readBytes,
  response,
  streamReader,
  waitForExit,
  withRuntimeSupervisorFixture,
  writeSplitControlFrame,
} from "./protocol-harness.mjs";
// Codex 3793795571 on #3202: the Windows source-contract assertions used to run against the
// raw file text, so a control retained only inside `/* ... */`, a diagnostic `"..."`, or a
// compiler-dead `#if 0` branch still satisfied the pin — the source-only lane runs on non-
// Windows hosts where behavioural qualification is skipped, so those pins were the only
// defence. Route through the shared scanner: `prepareCSource` for the negative shell-launch
// check (needs to see actual string bytes so `"cmd.exe"` inside a diagnostic string doesn't
// evade it) and `stripStringLiteralBodies(prepareCSource(...))` for positive identifier /
// call pins (blanks string bodies so a diagnostic `"CREATE_SUSPENDED"` cannot satisfy an
// assertion on the identifier).
import {
  prepareCSource,
  prepareCSourcePreservingLiterals,
  stripStringLiteralBodies,
  windowsDllSearchGuard,
} from "../lib/c-source-scanner.mjs";

const source = fileURLToPath(new URL("./windows/keiko_runtime_supervisor.c", import.meta.url));
const fixtureSource = fileURLToPath(new URL("./windows/qualification_fixture.c", import.meta.url));
const DEADLINE_MS = 10_000;

// Windows-specific env pairs (the supervised child needs SystemRoot for Win32/CRT plumbing).
function launchPacket(executable, cwd, detached, { args, recoveryHandle } = {}) {
  return sharedLaunchPacket(
    executable,
    cwd,
    [
      ["KEIKO_ALPHA", "one"],
      ["KEIKO_BETA", "two"],
      ["SystemRoot", process.env.SystemRoot ?? String.raw`C:\Windows`],
    ],
    args ?? [detached ? "--qualified-detached" : "--qualified", "second-argument"],
    recoveryHandle,
  );
}

async function compile(sourcePath, output) {
  const objectPath = join(dirname(output), `${basename(output)}.obj`);
  const compileEnv = resolveWindowsMsvcEnv(process.env);
  const result = await runProcess(windowsToolFromPath(compileEnv.PATH, "cl.exe"), compileEnv, [
    "/nologo",
    "/std:c11",
    "/W4",
    "/WX",
    "/O2",
    "/DUNICODE",
    "/D_UNICODE",
    "/D_CRT_SECURE_NO_WARNINGS",
    `/Fe:${output}`,
    `/Fo:${sourcePath === source ? dirname(output) + "\\" : objectPath}`,
    sourcePath,
    ...(sourcePath === source
      ? [...windowsGatewaySources, "/link", ...windowsGatewayLibraries]
      : []),
  ]);
  assert.equal(
    result.code,
    0,
    `native compile failed:\n  ${boundedDiagnostic("stdout", result.stdout)}\n  ${boundedDiagnostic(
      "stderr",
      result.stderr,
    )}`,
  );
}

function runProcess(command, env, args, { timeout, stdin = "ignore" } = {}) {
  return new Promise((resolveResult, reject) => {
    // KEIKO-0802: MSVC's `cl.exe` writes `error C####` diagnostics to STDOUT, not stderr, so the
    // pre-fix stdio: ["ignore", "ignore", "pipe"] tuple threw them away and every compile failure
    // reported an empty `${result.stderr.toString("utf8")}` — a "native compile failed:" with no
    // clue what failed. Capture both streams and hand both back for the assertion message.
    const child = spawn(command, args, {
      env,
      stdio: [stdin, "pipe", "pipe"],
      timeout,
    });
    const stdout = [];
    const stderr = [];
    child.stdout.on("data", (chunk) => stdout.push(chunk));
    child.stderr.on("data", (chunk) => stderr.push(chunk));
    child.once("error", reject);
    child.once("close", (code) =>
      resolveResult({
        code,
        stdout: Buffer.concat(stdout),
        stderr: Buffer.concat(stderr),
      }),
    );
  });
}

// Bounded diagnostic slice for the compile-failed assertion message. cl.exe can produce many KB
// of `error C####` output on a bad file; the whole thing hitting the exception message is
// unhelpful noise, and a bare truncation drops the leading errors that actually name the fault.
// Take the first 4 KB and mark the truncation, so the assertion carries the FIRST diagnostics.
function boundedDiagnostic(label, buffer) {
  const cap = 4096;
  const text = buffer.toString("utf8");
  if (text.length <= cap) return text.length === 0 ? "" : `${label}=${text}`;
  return `${label}=${text.slice(0, cap)}<truncated, ${String(text.length - cap)} more bytes>`;
}

/* Windows children need SystemRoot for Win32/CRT plumbing; everything else stays withheld. */
function hermeticWindowsEnv() {
  return { SystemRoot: process.env.SystemRoot ?? String.raw`C:\Windows` };
}

async function withWindowsFixture(helper, runtime, root, detached, probeName, verify, fixture) {
  const relay = fixture?.relay;
  await withRuntimeSupervisorFixture(
    helper,
    {
      args: relay === undefined ? [] : ["--relay-supervised"],
      env: { ...hermeticWindowsEnv(), ...fixture?.helperEnvironment },
      deadlineMs: relay === undefined ? DEADLINE_MS : 30_000,
      label: probeName,
      packet: relay?.frames ?? launchPacket(runtime, root, detached, fixture),
    },
    async ({ child, responses, output, exited, stderr }) => {
      const acknowledgement = await explained(
        "launch acknowledgement",
        response(responses, { confinedLaunch: relay !== undefined }),
        exited,
        stderr,
      );
      assert.equal(acknowledgement.kind, 1, "the native launch must be acknowledged");
      const pids = await observedLiveProcesses(output, exited, stderr);
      await verify({ child, responses, output, exited, stderr, pids });
    },
  );
}

async function qualifyWindows(helper, runtime, root, detached) {
  await withWindowsFixture(
    helper,
    runtime,
    root,
    detached,
    "qualifyWindows",
    async ({ child, responses, exited, stderr, pids }) => {
      await writeSplitControlFrame(child.stdio[3]);
      const reap = await explained("reap response", response(responses), exited, stderr);
      assert.equal(reap.kind, 2);
      assert.equal(reap.payload.readUInt32LE(4), 0, "Job Object must report zero active processes");
      await Promise.all(pids.map(waitForExit));
      assert.equal(await exited, 0);
      assert.equal(Buffer.concat(stderr).length, 0, "helper diagnostics must remain content-free");
    },
  );
}

async function reapBudgetFixture(fixture, reason) {
  const { child, responses, exited, stderr, pids } = fixture;
  child.stdin.write(Buffer.of(1));
  const resourceReap = reason !== undefined;
  const reap = await explained(
    "budget reap response",
    response(responses, { resourceReap }),
    exited,
    stderr,
  );
  assert.equal(reap.kind, 2);
  assert.equal(reap.payload.readUInt32LE(4), 0, "Job accounting must prove zero active processes");
  if (resourceReap) assert.equal(reap.payload.readUInt32LE(8), reason);
  await Promise.all(pids.map(waitForExit));
  assert.equal(await exited, 0);
  assert.equal(Buffer.concat(stderr).length, 0, "budget diagnostics must remain content-free");
  return reap.payload.readUInt32LE(0);
}

async function qualifyBudgetIsolation(helper, runtime, root, scenario) {
  const peer = { args: ["--budget-peer"], recoveryHandle: "1".repeat(32) };
  const pressured = {
    args: [scenario.argument],
    recoveryHandle: "2".repeat(32),
    helperEnvironment: scenario.helperEnvironment,
  };
  await withWindowsFixture(
    helper,
    runtime,
    root,
    false,
    "budget peer",
    async (healthy) => {
      await withWindowsFixture(
        helper,
        runtime,
        root,
        false,
        "budget pressure",
        async (affected) => {
          const limits = await explained(
            "installed Job limits",
            readBytes(affected.output, 8),
            affected.exited,
            affected.stderr,
          );
          assert.equal(limits.readUInt32LE(scenario.limitOffset), scenario.installedLimit);
          if (scenario.reason === 1) {
            const allocated = await explained(
              "descendant commit readiness",
              readBytes(affected.output, 1),
              affected.exited,
              affected.stderr,
            );
            assert.deepEqual(allocated, Buffer.of(1));
          }
          for (const pid of healthy.pids) process.kill(pid, 0);
          await reapBudgetFixture(affected, scenario.reason);
        },
        pressured,
      );
      for (const pid of healthy.pids) process.kill(pid, 0);
      assert.equal(await reapBudgetFixture(healthy), 0, "healthy peer must complete successfully");
    },
    peer,
  );
}

async function readRelayedBudget(fixture) {
  const budget = await explained(
    "installed relayed Job limits",
    readBytes(fixture.output, 14),
    fixture.exited,
    fixture.stderr,
  );
  const memory = budget.readUInt32LE(0);
  const processes = budget.readUInt32LE(4);
  const notification = budget.readUInt32LE(8);
  assert.ok(notification > 0 && notification < memory, "read the actual Job commit thresholds");
  assert.equal(processes, 1024, "relayed Job must keep its shipping process limit");
  assert.equal(budget[12], 1, "the runtime must be running in an AppContainer");
  assert.equal(budget[13], 0x0a, "relay must deliver the complete fixture observation");
  return { memory, processes, notification };
}

async function qualifyRelayedBudgetIsolation(helper, runtime, root, scenario) {
  await withRelayBudgetStage(helper, runtime, scenario.argument, async (peer, pressure) => {
    await withWindowsFixture(
      peer.supervisor,
      runtime,
      root,
      false,
      "relayed budget peer",
      async (healthy) => {
        const peerBudget = await readRelayedBudget(healthy);
        await withWindowsFixture(
          pressure.supervisor,
          runtime,
          root,
          false,
          scenario.label,
          async (affected) => {
            assert.deepEqual(await readRelayedBudget(affected), peerBudget);
            for (const pid of healthy.pids) process.kill(pid, 0);
            await scenario.verify(affected);
          },
          { relay: pressure },
        );
        for (const pid of healthy.pids) process.kill(pid, 0);
        assert.equal(
          await reapBudgetFixture(healthy),
          0,
          "relayed peer must complete successfully",
        );
      },
      { relay: peer },
    );
  });
}

const RELAYED_NESTED_RESULT = 2;
const MAX_NESTED_OBSERVATIONS = 3;
const NESTED_STAGES = new Map([
  [0, "inner Job reaped"],
  [1, "over-limit process refused"],
  [RELAYED_NESTED_RESULT, "inner Job fixture complete"],
  [6, "create inner Job"],
  [7, "set inner process limit"],
  [8, "create inner probe"],
  [9, "assign probe to inner Job"],
  [10, "verify inner membership"],
  [11, "read initial inner process count"],
  [12, "resume inner probe"],
  [13, "wait for inner probe"],
  [14, "read inner probe exit"],
  [15, "read inner Job limit"],
  [16, "create admitted process"],
  [17, "verify admitted process remains live"],
  [18, "read full inner process count"],
  [19, "verify over-limit process stopped"],
  [20, "read over-limit process exit"],
  [21, "terminate inner Job"],
  [22, "read final inner process count"],
  [23, "write fixture observation"],
]);

function parseNestedObservation(record, label) {
  const stage = record.readUInt32LE(4);
  assert.ok(
    record.subarray(0, 4).toString("ascii") === "KRN1" && NESTED_STAGES.has(stage),
    `${label}: invalid diagnostic record`,
  );
  return { stage, detail: record.readUInt32LE(8) };
}

async function nestedBudgetObservations(output, fixtureExit) {
  const count = output.size / 12;
  const label = `nested process budget: fixture exit=${String(fixtureExit)}`;
  assert.ok(
    Number.isInteger(count) && count <= MAX_NESTED_OBSERVATIONS,
    `${label}: invalid diagnostic byte count`,
  );
  const records = await readBytes(output, count * 12);
  return Array.from({ length: count }, (_unused, index) =>
    parseNestedObservation(records.subarray(index * 12, (index + 1) * 12), label),
  );
}

async function readRelayedNestedResult(fixture, observations) {
  const { output, exited, stderr } = fixture;
  const label = "relayed nested process budget";
  assert.ok(
    observations.length <= MAX_NESTED_OBSERVATIONS,
    `${label}: missing terminal observation`,
  );
  const record = await explained(label, readBytes(output, 12), exited, stderr);
  const observation = parseNestedObservation(record, label);
  if (observation.stage === RELAYED_NESTED_RESULT) {
    assert.deepEqual(
      await explained(label, readBytes(output, 1), exited, stderr),
      Buffer.of(0x0a),
      "relayed terminal record must be complete before acknowledging it",
    );
    return observation.detail;
  }
  observations.push(observation);
  return readRelayedNestedResult(fixture, observations);
}

async function verifyRelayedNestedBudget(fixture) {
  const observations = [];
  fixture.child.stdin.write(Buffer.of(1));
  const reportedExit = await readRelayedNestedResult(fixture, observations);
  const fixtureExit = await reapBudgetFixture(fixture);
  assert.equal(
    fixture.output.size,
    0,
    "relayed nested probe must emit exactly one terminal record",
  );
  assert.equal(fixtureExit, reportedExit, "owning relay Job must preserve the fixture exit");
  requireNestedBudgetProof(fixtureExit, observations);
}

function requireNestedBudgetProof(fixtureExit, observations) {
  if (fixtureExit !== 0) {
    const diagnostics = observations
      .filter(({ stage }) => stage >= 6)
      .map(({ stage, detail }) => `${NESTED_STAGES.get(stage)} (Win32 error=${String(detail)})`)
      .join("; ");
    throw new Error(
      `nested process budget: fixture exit=${String(fixtureExit)}; ${diagnostics || "no failure observation"}`,
    );
  }
  assert.equal(observations.length, 2, "nested Job must report refusal and reap");
  assert.equal(observations[0]?.stage, 1, "nested Job must refuse process creation at its own cap");
  assert.deepEqual(
    observations[1],
    { stage: 0, detail: 0 },
    "inner Job must prove zero active processes",
  );
}

async function qualifyNestedBudget(helper, runtime, root, argument) {
  await withWindowsFixture(
    helper,
    runtime,
    root,
    false,
    "nested process budget",
    async (fixture) => {
      const fixtureExit = await reapBudgetFixture(fixture);
      requireNestedBudgetProof(
        fixtureExit,
        await nestedBudgetObservations(fixture.output, fixtureExit),
      );
    },
    { args: [argument] },
  );
}

async function observedLiveProcesses(output, exited, stderr) {
  const observation = await explained("fixture observation", readBytes(output, 12), exited, stderr);
  assert.equal(observation.subarray(0, 4).toString("ascii"), "KRQ1");
  const pids = [observation.readUInt32LE(4), observation.readUInt32LE(8)];
  assert.equal(new Set(pids).size, 2, "fixture must report two distinct processes");
  for (const pid of pids) {
    assert.ok(pid > 0, "fixture process id must be positive");
    process.kill(pid, 0); // Positive control: both processes exist before cancellation.
  }
  return pids;
}

// KEIKO-0730: after the control-EOF closure has been observed and the supervised pids have
// exited, assert the Windows fail-closed contract — wmain returns 1 after
// send_error(ERROR_JOB_OBSERVE) on the PeekNamedPipe failure branch (windows/keiko_runtime_
// supervisor.c:389-392, 494-496, 502-508), and stderr stays empty because the error is
// reported through the KRS1 error frame, never through a stderr write. The pre-fix bare
// `await exited` observed both but asserted neither.
async function assertControlEofFinalization(exited, stderr) {
  const eofExitCode = await exited;
  assert.equal(
    eofExitCode,
    1,
    "supervisor must exit with 1 on control EOF (send_error(ERROR_JOB_OBSERVE))",
  );
  assert.equal(
    Buffer.concat(stderr).length,
    0,
    "supervisor must not leak stderr diagnostics on the EOF fail-closed path",
  );
}

async function assertControlEofFailsClosed(helper, runtime, root, detached) {
  await withWindowsFixture(
    helper,
    runtime,
    root,
    detached,
    "assertControlEofFailsClosed",
    async ({ child, responses, exited, stderr, pids }) => {
      child.stdio[3].end();
      const closure = await explained("eof-probe closure", response(responses), exited, stderr);
      assert.equal(closure.kind, 3);
      await Promise.all(pids.map(waitForExit));
      await assertControlEofFinalization(exited, stderr);
    },
  );
}

async function assertSourceContract() {
  const rawSource = await readFile(source, "utf8");
  runSourceContractOn(rawSource);
  assertMutationRejected(rawSource);
}

function runSourceContractOn(rawSource) {
  // Two composition modes over the shared scanner (codex 3793795571 on #3202): positive
  // identifier / call pins consume the string-blanked scan (so a diagnostic `"CREATE_SUSPENDED"`
  // cannot satisfy an assertion on the identifier); the negative shell-launch pin consumes
  // the literal-preserving scan (so a real `system("cmd.exe")` still trips it).
  const preparedText = prepareCSource(rawSource);
  const codeText = stripStringLiteralBodies(preparedText);
  for (const required of [
    /JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE/u,
    /limits\.BasicLimitInformation\.LimitFlags\s*=[^;]*\bJOB_OBJECT_LIMIT_JOB_MEMORY\b/u,
    /limits\.BasicLimitInformation\.LimitFlags\s*=[^;]*\bJOB_OBJECT_LIMIT_ACTIVE_PROCESS\b/u,
    /workbench_budget\s*=\s*stepped\s*\?\s*NULL\s*:\s*&budget/u,
    /wait_for_zero_active\(job, completion_port, process\.hProcess, workbench_budget/u,
    /CREATE_SUSPENDED/u,
    /PROC_THREAD_ATTRIBUTE_JOB_LIST,\s*job, sizeof\(\*job\)/u,
    /ResumeThread\(process->hThread\)/u,
    /JOB_OBJECT_MSG_ACTIVE_PROCESS_ZERO/u,
    /accounting\.ActiveProcesses == 0/u,
    /accounting\.ActiveProcesses >= process_limit/u,
    /observed_process_count\(job, budget->processes\)/u,
    /PROC_THREAD_ATTRIBUTE_HANDLE_LIST/u,
  ]) {
    assert.match(codeText, required);
  }
  // A crash between CreateProcess and subsequent job assignment would leave a suspended orphan.
  assert.doesNotMatch(codeText, /\bAssignProcessToJobObject\s*\(/u);
  assert.match(
    prepareCSourcePreservingLiterals(rawSource),
    windowsDllSearchGuard(/int wmain\([^)]*\)\s*\{/u),
  );
  // Coderabbit 3793899396 on #3202: the negative shell-launch regex must accept `system` /
  // `ShellExecute` calls with OPTIONAL whitespace before the opening parenthesis (`system
  // ("cmd")` and `ShellExecute (…)` both compile identically). Word boundary on `system`
  // avoids matching identifiers that merely CONTAIN "system" (`filesystem`, `MyShellExecute
  // Handler`).
  assert.doesNotMatch(preparedText, /\bsystem\s*\(|\bShellExecute\w*\s*\(|cmd\.exe|powershell/iu);
}

// Codex 3793905525 on #3202: fail-before-fix proof for the shared-scanner wiring. Move a
// required control (`CREATE_SUSPENDED`) into a `/* ... */` comment, then verify that
// `runSourceContractOn` rejects the mutated source. Without the scanner wiring the mutated
// source would still satisfy the raw-text match, so this test is what pins the trust-boundary
// remediation instead of hoping the future author remembers to run through the shared code.
function assertMutationRejected(rawSource) {
  const commentedOut = rawSource.replace(/CREATE_SUSPENDED/gu, "/* CREATE_SUSPENDED */ (void)0");
  assert.notEqual(commentedOut, rawSource, "mutation must have changed the source");
  assert.throws(
    () => runSourceContractOn(commentedOut),
    /CREATE_SUSPENDED/,
    "assertSourceContract must reject a mutation that hides CREATE_SUSPENDED in a comment " +
      "— pins that the shared scanner strips comments before running the identifier pin",
  );
  // Coderabbit 3794185693 on #3202: use global regexes so EVERY occurrence is mutated. If
  // `CREATE_SUSPENDED` appears twice, a non-global replace leaves the second occurrence
  // satisfying the pin and `assert.throws` sees no error — meta-test would pass against a
  // correct implementation.
  const diagnosticSource = rawSource.replace(/CREATE_SUSPENDED/gu, '(void)"CREATE_SUSPENDED"');
  assert.throws(
    () => runSourceContractOn(diagnosticSource),
    /CREATE_SUSPENDED/,
    "assertSourceContract must reject a mutation that hides CREATE_SUSPENDED inside a " +
      "diagnostic string — pins that `stripStringLiteralBodies` runs on the identifier pin",
  );
  const withoutLoaderHardening = rawSource.replace(
    "SetDefaultDllDirectories(LOAD_LIBRARY_SEARCH_SYSTEM32)",
    "0",
  );
  assert.notEqual(
    withoutLoaderHardening,
    rawSource,
    "loader-hardening mutation must change source",
  );
  assert.throws(
    () => runSourceContractOn(withoutLoaderHardening),
    /SetDefaultDllDirectories/,
    "assertSourceContract must reject a source that drops its runtime DLL search-path hardening",
  );
  const unsafeDllDirectory = rawSource.replace(
    /SetDllDirectoryW\(L""\)/gu,
    'SetDllDirectoryW(L"not-empty")',
  );
  assert.notEqual(unsafeDllDirectory, rawSource, "DLL-directory mutation must change source");
  assert.throws(
    () => runSourceContractOn(unsafeDllDirectory),
    /SetDllDirectoryW/u,
    "assertSourceContract must reject a non-empty DLL directory in the fail-closed startup guard",
  );
}

async function qualifyMcpStdioOwner(helper, runtime, root) {
  const provider = join(root, "MCP provider & quoted name.exe");
  await copyFile(runtime, provider);
  const child = spawn(
    helper,
    ["--stdio-owner", provider, "--mcp-argv-probe", String.raw`a\"b c`, "", "tail\\", "\u00fc"],
    {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    },
  );
  const reader = streamReader(child.stdout);
  const exited = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", resolve);
  });
  const pids = new Set();
  try {
    const deadline = setTimeout(() => child.kill(), DEADLINE_MS);
    const report = await readBytes(reader, 12).finally(() => clearTimeout(deadline));
    assert.equal(report.subarray(0, 4).toString(), "KRQ1");
    pids.add(report.readUInt32LE(4));
    pids.add(report.readUInt32LE(8));
    child.kill();
    await exited;
    await assertMcpProcessesGone(pids);
  } finally {
    child.kill();
    for (const pid of pids) {
      try {
        process.kill(pid, "SIGKILL");
      } catch (error) {
        if (error.code !== "ESRCH") process.emitWarning("MCP native qualification cleanup failed");
      }
    }
  }
}

async function assertMcpProcessesGone(pids) {
  const until = Date.now() + 2000;
  for (const pid of pids) {
    let running = true;
    while (running && Date.now() < until) {
      try {
        process.kill(pid, 0);
      } catch (error) {
        if (error.code !== "ESRCH") throw error;
        running = false;
      }
      if (running) await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(running, false, "MCP native job must remove the provider and grandchild");
    pids.delete(pid);
  }
}

async function qualifyMcpFinalResponse(helper) {
  const worker = fileURLToPath(
    new URL("../../packages/keiko-mcp/dist/owned-stdio-worker.js", import.meta.url),
  );
  const environment = hermeticWindowsEnv();
  environment.KEIKO_MCP_STDIO_ENV_0 = JSON.stringify(["SystemRoot", environment.SystemRoot]);
  const result = await runProcess(
    helper,
    environment,
    [
      "--stdio-owner",
      process.execPath,
      worker,
      "--native-job",
      process.execPath,
      "--eval",
      "process.stdout.write('MCP_FINAL_RESPONSE\\n');process.exitCode=7;",
    ],
    // Keep the transport open: EOF intentionally cancels a lifetime owner before provider exit.
    { timeout: DEADLINE_MS, stdin: "pipe" },
  );
  assert.equal(result.code, 7, "MCP native owner must preserve the provider exit status");
  assert.equal(result.stdout.toString(), "MCP_FINAL_RESPONSE\n", "MCP final output must drain");
}

await assertSourceContract();
// Codex on #3202: validate the ENTIRE argv on Windows too — parallel to the macOS harness's
// KNOWN_FLAGS check. A typo like `--helpr <path>` or a bare `--helper` (no value) previously
// slid past silently and compiled the repo source instead of qualifying the staged binary,
// so a release invocation could report success against the wrong artifact.
const WINDOWS_KNOWN_FLAGS = new Set(["--helper"]);
for (let i = 2; i < process.argv.length; i += 1) {
  const arg = process.argv[i];
  if (!WINDOWS_KNOWN_FLAGS.has(arg)) {
    throw new Error(
      `unknown Windows qualification flag: ${JSON.stringify(arg)}. Supported: --helper <path>`,
    );
  }
  if (arg === "--helper") i += 1; // consume path value; validity checked below.
}
if (process.platform === "win32") {
  const root = await mkdtemp(join(tmpdir(), "keiko-runtime-supervisor-"));
  try {
    const helperArgumentIndex = process.argv.indexOf("--helper");
    const suppliedHelper =
      helperArgumentIndex === -1 ? undefined : process.argv[helperArgumentIndex + 1];
    if (
      helperArgumentIndex !== -1 &&
      (suppliedHelper === undefined || suppliedHelper.length === 0)
    ) {
      throw new Error("--helper requires a non-empty path to the staged supervisor binary");
    }
    const helper = suppliedHelper ?? join(root, "keiko-runtime-supervisor.exe");
    const runtime = join(root, "qualification-fixture.exe");
    if (suppliedHelper === undefined) await compile(source, helper);
    await compile(fixtureSource, runtime);
    const encoding = await runProcess(runtime, hermeticWindowsEnv(), ["--observation-encoding"]);
    assert.equal(encoding.code, 0);
    assert.equal(encoding.stderr.length, 0);
    assert.deepEqual(
      encoding.stdout,
      Buffer.from("4b525131000d0a01041a0a02", "hex"),
      "fixture PID bytes must not undergo Windows CRT text-mode newline translation",
    );
    for (const detached of [false, true]) {
      await qualifyWindows(helper, runtime, root, detached);
      await assertControlEofFailsClosed(helper, runtime, root, detached);
      console.log(
        `windows-runtime-supervisor: PASS (${detached ? "detached" : "ordinary"} descendant; cancellation and control EOF)`,
      );
    }
    await qualifyBudgetIsolation(helper, runtime, root, {
      argument: "--memory-budget",
      helperEnvironment: { KEIKO_RUNTIME_QUALIFICATION_JOB_MEMORY_MIB: "256" },
      installedLimit: 256,
      limitOffset: 0,
      reason: 1,
    });
    await qualifyBudgetIsolation(helper, runtime, root, {
      argument: "--process-budget",
      helperEnvironment: { KEIKO_RUNTIME_QUALIFICATION_JOB_PROCESSES: "4" },
      installedLimit: 4,
      limitOffset: 4,
      reason: 2,
    });
    await assert.rejects(
      () => qualifyNestedBudget(helper, runtime, root, "--nested-budget-diagnostic-probe"),
      {
        message: "nested process budget: fixture exit=14; read inner probe exit (Win32 error=6)",
      },
    );
    await qualifyNestedBudget(helper, runtime, root, "--nested-process-budget");
    console.log(
      "windows-runtime-supervisor: PASS (one Job reaches its bound while its peer completes; a child Job limit leaves the owning run healthy)",
    );
    await qualifyRelayedBudgetIsolation(helper, runtime, root, {
      argument: "--relayed-memory-budget",
      label: "relayed memory pressure",
      verify: (affected) => reapBudgetFixture(affected, 1),
    });
    await qualifyRelayedBudgetIsolation(helper, runtime, root, {
      argument: "--relayed-nested-process-budget",
      label: "relayed nested process budget",
      verify: verifyRelayedNestedBudget,
    });
    console.log(
      "windows-runtime-supervisor: PASS (relayed AppContainer commit bound, nested process budget and peer isolation)",
    );
    await qualifyMcpStdioOwner(helper, runtime, root);
    await qualifyMcpFinalResponse(helper);
    console.log(
      "windows-runtime-supervisor: PASS (MCP owner exit reaps provider and descendant; final stdio reply drains)",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
} else {
  console.log("windows-runtime-supervisor: SKIP (source contracts only; requires native Windows)");
}
