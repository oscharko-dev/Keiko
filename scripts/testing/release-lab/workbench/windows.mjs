import { requireProof } from "./evidence.mjs";

const IDS = ["project", "seven", "timeout", "child"];

function checked(step, exit) {
  return step.exit === exit && step.signal === null && step.error === undefined;
}

function timedOut(step) {
  return step.error === "ETIMEDOUT" && step.exit === null;
}

function supervised(report) {
  requireProof(
    report.confined === true && report.supervisorExit === 0 && report.failure === undefined,
    "supervisor",
  );
  requireProof(report.arch === "x64" && /^10\./u.test(report.osRelease), "Windows target");
  requireProof(
    report.steps.length === IDS.length &&
      report.steps.every((step, index) => step.id === IDS[index]),
    "plan",
  );
  const [project, seven, timeout, child] = report.steps;
  requireProof(checked(seven, 7), "exit seven");
  requireProof(timedOut(timeout), "timeout control");
  requireProof(child.ok === true && Number.isInteger(child.pid) && child.pid > 0, "child");
  const { beforeEnd, afterEnd } = report;
  requireProof(
    beforeEnd.marked === 1 &&
      beforeEnd.detachedAlive.length === 1 &&
      beforeEnd.detachedAlive[0] === child.pid,
    "census",
  );
  requireProof(afterEnd.marked === 0 && afterEnd.detachedAlive.length === 0, "cleanup");
  return project;
}

export function windows(report) {
  const project = supervised(report);
  requireProof(checked(project, 0) && project.stdout === "checked", "project");
}
