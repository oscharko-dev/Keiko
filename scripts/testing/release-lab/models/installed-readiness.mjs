import { check, failureCode, mustReject } from "../desktop/proof.mjs";
import { caseReport } from "../qualification/dispatch.mjs";
import { installed, requireUnchangedInstallations } from "../qualification/installed.mjs";

// Run the actual LAB-0415 driver, including its provider barrier and mutated controls.
// A missing theme, a skipped control or a run of a different case cannot qualify the installation.
function verifyPair({ candidate, rows, passed }, subject) {
  check(candidate?.payloadSha256 === subject.payloadSha256, "model-artifact-mismatch");
  check(passed === true && rows.length === 2, "model-theme-pair");
  for (const theme of ["light", "dark"]) {
    const row = rows.find((item) => item.theme === theme);
    check(row?.id === "LAB-0415" && row.driver === "workbench-model-state", "model-driver");
    check(row.status === "passed" && row.negativeControl === "passed", "model-controls");
  }
}

async function prove(record) {
  const installation = installed(record);
  const { subject } = installation;
  check(subject.from === "npm", "npm-artifact-required");
  const report = await caseReport(
    { case: ["LAB-0415"], artifact: record },
    { modelCredentials: {} },
  );
  requireUnchangedInstallations(installation);
  verifyPair(report, subject);
  const [first, second] = report.rows;
  await mustReject("model-driver", () => verifyPair({ ...report, rows: [first, first] }, subject));
  const missing = { ...second, negativeControl: "unproven" };
  await mustReject("model-controls", () =>
    verifyPair({ ...report, rows: [first, missing] }, subject),
  );
  return {
    candidate: subject.payloadSha256,
    results: report.rows.map(({ theme, status, negativeControl }) => ({
      theme,
      status,
      negativeControl,
    })),
  };
}

try {
  check(process.platform === "darwin" && process.arch === "arm64", "mac-arm64-required");
  check(process.argv.length === 3, "expected-candidate");
  const report = await prove(process.argv[2]);
  process.stdout.write(JSON.stringify({ ...report, status: "passed" }) + "\n");
} catch (error) {
  process.stderr.write("FAIL FU-1221-02.1 " + failureCode(error) + "\n");
  process.exitCode = 1;
}
