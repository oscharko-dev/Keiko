import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import semver from "semver";
import { check, mustReject } from "../desktop/proof.mjs";
import { cases, upgrades } from "./dispatch.mjs";
import { header, selectionReportIdentity } from "./installed.mjs";

export function product(subject) {
  check(subject && ["npm", "tarball", "checkout"].includes(subject.from), "missing-product");
  check(/^[0-9a-f]{64}$/u.test(subject.sha256), "missing-installation");
  check(/^sha512-[A-Za-z0-9+/]{86}==$/u.test(subject.integrity), "missing-package");
  check(/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/u.test(subject.version), "missing-version");
  check(/^[0-9a-f]{64}$/u.test(subject.payloadSha256), "missing-package-bytes");
  check(/^[0-9a-f]{64}$/u.test(subject.sha256), "missing-installation");
  return [subject.from, subject.version, subject.integrity, subject.payloadSha256];
}

function bindings(receipt, bindingsFor, platform, version, { kind, instrumentId }) {
  check(
    receipt.platform === platform && receipt.schemaVersion === 1 && receipt.kind === kind,
    "invalid-platform",
  );
  check(receipt.passed === true && receipt.labVersion === version, "failed-or-stale");
  check(
    (platform === "win32" ? receipt.arch === "x64" : ["arm64", "x64"].includes(receipt.arch)) &&
      /^v\d+\.\d+\.\d+$/u.test(receipt.node) &&
      receipt.instrumentId === instrumentId,
    "wrong-desktop-runtime",
  );
  check(receipt.rows.length === 2 * bindingsFor.length, "missing-desktop-result");
  const rows = [];
  for (const entry of bindingsFor) {
    for (const theme of ["light", "dark"]) {
      const match = receipt.rows.filter((row) => row.id === entry.id && row.theme === theme);
      check(match.length === 1, "missing-desktop-theme");
      rows.push(verify(entry, match[0]));
    }
  }
  return rows;
}

function verify(entry, row) {
  check(row.status === "passed" && row.negativeControl === "passed", "failed-desktop-control");
  check(
    row.driver === entry.driver && row.model === entry.model && row.ui === true,
    "wrong-driver",
  );
  check(row.negativeModel === entry.negativeModel, "wrong-negative-driver");
  if (entry.model === "local-profile")
    check(/^[0-9a-f]{64}$/u.test(row.modelSha256), "unidentified-deployment");
  return [entry.id, row.theme, entry.model, row.modelSha256];
}

function sameProduct(mac, windows, key) {
  const identity = product(mac[key]);
  check(JSON.stringify(identity) === JSON.stringify(product(windows[key])), "different-artifacts");
  return identity;
}

// Compare trusted output from the two hosts. The installation digest can differ because
// platform-specific optional dependencies differ. The exact source tarball must match.
export function pair(mac, windows, ids, version) {
  check(ids.length > 0 && new Set(ids).size === ids.length, "invalid-matrix");
  const plans = ids.map((id) => cases().find((entry) => entry.ui && entry.id === id));
  check(plans.every(Boolean), "unknown-desktop-case");
  const identity = selectionReportIdentity(ids);
  const macRows = bindings(mac, plans, "darwin", version, identity);
  const winRows = bindings(windows, plans, "win32", version, identity);
  check(JSON.stringify(macRows) === JSON.stringify(winRows), "different-models");
  const candidate = sameProduct(mac, windows, "candidate");
  const upgrade = ids.some((id) => upgrades.includes(id));
  if (upgrade || mac.previous || windows.previous) {
    const previous = sameProduct(mac, windows, "previous");
    check(previous[2] !== candidate[2] && previous[3] !== candidate[3], "same-upgrade-target");
    check(semver.lt(previous[1], candidate[1]), "upgrade-order");
  }
  return macRows;
}

export async function desktopPair(values) {
  const version = header("paired-installed-chromium");
  const macSource = readFileSync(values.mac);
  const windowsSource = readFileSync(values.windows);
  const mac = JSON.parse(macSource.toString("utf8"));
  const windows = JSON.parse(windowsSource.toString("utf8"));
  const ids = values.case;
  const rows = pair(mac, windows, ids, version.labVersion);
  const damaged = { ...windows, rows: windows.rows.slice(1) };
  await mustReject("missing-desktop-result", () => pair(mac, damaged, ids, version.labVersion));
  return {
    ...version,
    passed: true,
    negativeControl: "passed",
    cases: rows.length / 2,
    candidate: product(mac.candidate),
    ids,
    ...(mac.previous ? { previous: product(mac.previous) } : {}),
    hosts: [pairedHost(mac, macSource), pairedHost(windows, windowsSource)],
  };
}

function pairedHost(receipt, source) {
  return {
    platform: receipt.platform,
    arch: receipt.arch,
    node: receipt.node,
    receiptSha256: createHash("sha256").update(source).digest("hex"),
    candidateInstallSha256: receipt.candidate.sha256,
    ...(receipt.previous ? { previousInstallSha256: receipt.previous.sha256 } : {}),
  };
}
