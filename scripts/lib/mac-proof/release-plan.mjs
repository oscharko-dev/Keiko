// Only the reviewed host checkout chooses commands. Every run step of the
// native and customer jobs executes, including the standard account action.
import { stepRefusal } from "../../verify-mac-proof.mjs";

// The workflow reaches the harness through `npm run`, which puts the workspace's own tools first on
// PATH. The harness needs them (the pinned corepack), so a direct guest call adds the same entry.
const harness =
  'PATH="$PWD/node_modules/.bin:$PATH" node scripts/testing/qualify-coding-workbench-customer-shape.mjs';
const archive = '"$RUNNER_TEMP/keiko-root.tgz"';
const account = ".github/actions/macos-standard-account/action.yml";

function command(name, script, minutes = 10) {
  return {
    kind: "run",
    name,
    script: 'export RUNNER_TEMP="$TMPDIR"\n' + script,
    minutes,
    // SECURITY-SHELL-OK: names the guest step's shell as its CI job does; no host process gets a
    // shell, and the script comes from the reviewed workflow and fixed text.
    shell: "bash",
  };
}

function accountSetup(read, parse) {
  const entries = parse(read(account)).runs.steps;
  if (entries.length !== 1 || !entries[0].run) throw new Error("unexpected standard account setup");
  // The mask command only means something on GitHub. In the guest it would write the generated
  // password into the step log.
  const script = entries[0].run.replace(/^.*::add-mask::.*$/mu, ":");
  return 'export GITHUB_WORKSPACE="$PWD" COPY_JDK=false\n' + script;
}

function unconditional(step) {
  return ["if", "env", "shell", "working-directory", "continue-on-error"].every(
    (key) => !Object.hasOwn(step, key),
  );
}

function guestStep(step, read, parse) {
  if (!unconditional(step) || step.with?.jdk)
    throw new Error("unsupported conditional release step");
  let script = step.run;
  if (step.uses === "./.github/actions/macos-standard-account") {
    script = accountSetup(read, parse);
  }
  if (!script || script.includes("$" + "{{")) throw new Error("unsupported release operation");
  return command(step.name, script, step["timeout-minutes"] ?? 45);
}

function journey(job, read, parse, sha) {
  const steps = job.steps.filter(
    (step) => !/^actions\/(?:checkout|setup-node)@/u.test(step.uses ?? ""),
  );
  return steps.map((step) => {
    const action = guestStep(step, read, parse);
    if (step.run === "npm run qualify:coding-workbench:customer-shape") {
      action.script =
        'export RUNNER_TEMP="$TMPDIR"\n' +
        harness +
        " --customer-shape-release " +
        archive +
        " " +
        sha;
    } else if (action.name === "Run customer-shape qualification") {
      throw new Error("unrecognized customer installation command");
    }
    return action;
  });
}

function admission(sha) {
  return [
    command(
      "Verify governed Node.js and npm toolchain",
      "node scripts/check-runtime-toolchain.mjs --exact",
    ),
    command("Install dependencies", "npm ci --ignore-scripts --no-audit --no-fund", 45),
    command("Build the released-artifact qualification harness", "npm run build:packages", 45),
    command(
      "Install and admit the npm runtime from the reviewed registry artifact",
      harness +
        ' --npm-runtime-release macos-arm64 "$RUNNER_TEMP/npm-runtime-receipt.json" ' +
        archive +
        " " +
        sha,
      45,
    ),
  ];
}

export function releasePlan({ check, read, parse, sha }) {
  if (!/^[a-f0-9]{64}$/u.test(sha)) throw new Error("missing release digest");
  const jobs = parse(read(check.workflow)).jobs;
  const boundary = check.purpose === "native-boundary";
  const runtime = check.purpose === "fresh-npm-runtime";
  const qualification = runtime ? "qualify-npm-runtime" : "qualify";
  const job = jobs[boundary ? "native-boundary" : qualification];
  if (!Number.isSafeInteger(job["timeout-minutes"]))
    throw new Error("release job lacks a deadline");
  const steps = [
    command(
      "Verify native Apple silicon hardware",
      [
        'test "$(uname -m)" = arm64',
        'test "$(sysctl -n hw.optional.arm64)" = 1',
        'test "$(sysctl -n machdep.cpu.brand_string | cut -d" " -f1)" = Apple',
        'test "$(node -p process.arch)" = arm64',
        'test "$(node -p process.platform)" = darwin',
        'test "$(git rev-parse HEAD)" = "$GITHUB_SHA"',
      ].join("\n"),
    ),
    ...(runtime ? admission(sha) : journey(job, read, parse, sha)),
  ];
  const refusal = stepRefusal(
    steps.map(({ name }) => ({ name, outcome: "success" })),
    check.steps,
  );
  if (refusal) throw new Error(refusal);
  if (JSON.stringify(steps.map((step) => step.name)) !== JSON.stringify(check.steps))
    throw new Error("release plan differs from the register");
  return { minutes: job["timeout-minutes"], steps };
}
