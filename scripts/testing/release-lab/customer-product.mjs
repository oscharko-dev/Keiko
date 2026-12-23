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

const CODING_PROFILES = new Set([
  "windows-application-control",
  "macos-seatbelt",
  "windows-replaced-programs",
]);

/** One installed product with its own state, project, gateway settings and port. */
export async function setupProduct(root, profile, artifact, twin) {
  const config = join(root, "gateway.json");
  const repository = join(root, "project");
  const port = await reservePort();
  const pairingSecret = randomBytes(32).toString("hex");
  writeCustomerShapeGatewayConfig(config, twin.baseUrl, {
    pod: profile === "pod-turns",
    recovery: profile === "workbench-recovery",
  });
  createRepository(repository, "https://code.example.invalid/team/synthetic.git");
  if (CODING_PROFILES.has(profile)) addCodingProject(repository);
  return installedProduct({ root, profile, port, pairingSecret }, artifact, twin);
}

/** An installed Keiko with the state, address and secret it was set up with, also in a later process. */
export function installedProduct({ root, profile, port, pairingSecret }, artifact, twin) {
  const stateDir = join(root, "state");
  const config = join(root, "gateway.json");
  const repository = join(root, "project");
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
    start(heard, more) {
      running = true;
      return cli("start", false, heard, more);
    },
    stop(heard) {
      if (!running) return "";
      const said = cli("stop", false, heard);
      running = false;
      return said;
    },
  };
}

const CLOSED_WORD = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/u;
const FRAME = /^[A-Za-z0-9_@./:-]{1,200}$/u;
const ENVELOPE = new Set(["op", "level", "component", "category", "msg", "event"]);

function closedFields(line) {
  return Object.entries({ ...line, ...line.extra }).filter(
    ([name, value]) =>
      typeof value === "string" &&
      CLOSED_WORD.test(value) &&
      !ENVELOPE.has(name) &&
      !/(?:Id|Digest|Sha256)$/u.test(name),
  );
}

const FILE_READ = "coding-runtime.workspace-read";
const READ_DONE = /_READ$/u;
const PROGRAM_CHECK = "coding-runtime.windows-program-probe";
const PROGRAM_TOUCHED = "SAME_PROGRAM_NEW_TIME";

/**
 * A file that was not read. Without the reader program the cause stands on a routine line, and so
 * does a program file that Windows touched while it decided about a start.
 */
function refusedRead({ op, extra = {}, ...line }) {
  const { diagnosticOperation, code } = { ...line, ...extra };
  if (diagnosticOperation === PROGRAM_CHECK) return code === PROGRAM_TOUCHED;
  if (op === FILE_READ) return (line.state ?? extra.state) === "failed";
  return diagnosticOperation === FILE_READ && code !== undefined && !READ_DONE.test(code);
}

/**
 * The body-free warnings, errors and refused reads of the case's own server; the job deletes its
 * state. A line that repeats is counted, so that a long case keeps its first failures.
 */
export function failureTimeline(lines) {
  const counted = new Map();
  for (const line of failureRecords(lines)) counted.set(line, (counted.get(line) ?? 0) + 1);
  return [...counted].slice(-200).map(([line, times]) => (times > 1 ? `${times}x ${line}` : line));
}

function failureRecords(lines) {
  return lines
    .filter((line) => line.level === "warn" || line.level === "error" || refusedRead(line))
    .map((line) => {
      const list = (name) => [line[name] ?? line.extra?.[name] ?? []].flat();
      const frames = list("frames").filter((frame) => FRAME.test(frame));
      const causes = list("causeChain").filter((cause) => CLOSED_WORD.test(cause));
      const fields = Object.fromEntries(closedFields(line));
      return JSON.stringify({ op: line.op, ...fields, causes, frames });
    });
}

const PROTECTED_STEP = /^(?:editor\.verification|coding-runtime\.verification|runtime\.)/u;
const COUNTED_ENVELOPE = new Set(["pid", "seq", "schemaVersion", "registryVersion", "ts"]);
const STEP_REASON = /^[a-z-]{1,32}:[a-z-]{1,64}$/u;

/** How the project's checks were isolated, from every level: also a success explains a refusal. */
export function protectionRecords(lines) {
  return lines
    .filter(({ op }) => PROTECTED_STEP.test(op ?? ""))
    .slice(-120)
    .map((line) => {
      const fields = Object.entries({ ...line, ...line.extra }).filter(
        ([name, value]) =>
          !COUNTED_ENVELOPE.has(name) && (typeof value === "number" || typeof value === "boolean"),
      );
      const steps = [line.steps ?? line.extra?.steps ?? []].flat();
      return JSON.stringify({
        op: line.op,
        ...Object.fromEntries([...closedFields(line), ...fields]),
        ...(steps.length > 0 ? { steps: steps.filter((step) => STEP_REASON.test(step)) } : {}),
      });
    });
}

export function reportTimeline(stateDir) {
  try {
    const lines = activityLogLines(stateDir);
    process.stderr.write(`${failureTimeline(lines).join("\n")}\n`);
    process.stderr.write(`how checks were isolated:\n${protectionRecords(lines).join("\n")}\n`);
  } catch {
    process.stderr.write("the installed app left no readable Activity Log\n");
  }
}
