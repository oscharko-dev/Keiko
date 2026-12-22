import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { activityLogLines } from "../../lib/customer-shape-evidence.mjs";
import { writeCustomerShapeGatewayConfig } from "../../lib/customer-shape-litellm-twin.mjs";
import {
  createRepository,
  lifecycle,
  reservePort,
} from "../qualify-coding-workbench-customer-shape.mjs";
import { addCodingProject } from "./customer-coding-task.mjs";

/** One installed product with its own state, project, gateway settings and port. */
export async function setupProduct(root, profile, artifact, twin) {
  const stateDir = join(root, "state");
  const config = join(root, "gateway.json");
  const repository = join(root, "project");
  const port = await reservePort();
  const pairingSecret = randomBytes(32).toString("hex");
  writeCustomerShapeGatewayConfig(config, twin.baseUrl, {
    pod: profile === "pod-turns",
    recovery: profile === "workbench-recovery",
  });
  createRepository(repository, "https://code.example.invalid/team/synthetic.git");
  if (profile === "windows-application-control") addCodingProject(repository);
  const cli = lifecycle(artifact.installDir, stateDir, port, config, pairingSecret, {
    npmRuntime: true,
  });
  let running = false;
  return {
    profile,
    stateDir,
    repository,
    pairingSecret,
    twin,
    port,
    command: cli,
    start() {
      running = true;
      cli("start");
    },
    stop() {
      if (!running) return;
      cli("stop");
      running = false;
    },
  };
}

const FAILURE_FIELDS = [
  ...["reason", "reasonCode", "errorKind", "outcome", "state", "stage", "code", "launchPhase"],
  ...["verificationOutcome", "resultStatus"],
];
const CLOSED_WORD = /^[A-Za-z0-9_.-]{1,64}$/u;
const FRAME = /^[A-Za-z0-9_@./:-]{1,200}$/u;

/** The body-free warnings and errors of the case's own server; the job deletes its state. */
function failureTimeline(lines) {
  return lines
    .filter(({ level }) => level === "warn" || level === "error")
    .slice(-40)
    .map((line) => {
      const fields = FAILURE_FIELDS.map((name) => [name, line[name] ?? line.extra?.[name]]).filter(
        ([, value]) => typeof value === "string" && CLOSED_WORD.test(value),
      );
      const frames = [line.frames ?? line.extra?.frames ?? []].flat().filter((f) => FRAME.test(f));
      return JSON.stringify({ op: line.op, ...Object.fromEntries(fields), frames });
    });
}

export function reportTimeline(stateDir) {
  try {
    process.stderr.write(`${failureTimeline(activityLogLines(stateDir)).join("\n")}\n`);
  } catch {
    process.stderr.write("the installed app left no readable Activity Log\n");
  }
}
