import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  desktopPair,
  pair,
} from "../../../../scripts/testing/release-lab/qualification/desktop-pair.mjs";
import { evidenceVersion } from "../../../../scripts/testing/release-lab/qualification/version.mjs";

const version = "sample";
const ids = ["LAB-0148"];
const mac = {
  schemaVersion: 1,
  kind: "selected-controls",
  instrumentId: "release-lab-selected-controls",
  node: "v26.13.1",
  arch: "arm64",
  labVersion: version,
  passed: true,
  platform: "darwin",
  candidate: {
    from: "npm",
    version: "1.6.0",
    sha256: "a".repeat(64),
    payloadSha256: "e".repeat(64),
    integrity: "sha512-" + "A".repeat(86) + "==",
  },
  rows: ["light", "dark"].map((theme) => ({
    theme,
    id: "LAB-0148",
    driver: "desktop",
    ui: true,
    model: "mock-loopback",
    status: "passed",
    negativeControl: "passed",
  })),
};
const windows = {
  ...mac,
  platform: "win32",
  arch: "x64",
  candidate: { ...mac.candidate, sha256: "b".repeat(64) },
};
it("LAB-0138 pairs two installed Chromium receipts for one identical package and both themes", () => {
  expect(pair(mac, windows, ids, version)).toHaveLength(2);
  expect(() => pair(mac, { ...windows, rows: windows.rows.slice(1) }, ids, version)).toThrow(
    /missing-desktop/u,
  );
  expect(() => pair(mac, { ...windows, platform: "linux" }, ids, version)).toThrow(/platform/u);
  expect(() => pair(mac, { ...windows, arch: "arm64" }, ids, version)).toThrow(/runtime/u);
  expect(() => pair(mac, windows, ids, "changed")).toThrow(/stale/u);
  expect(() => pair(mac, windows, [], version)).toThrow(/matrix/u);
  expect(() => pair(mac, windows, ["LAB-0001"], version)).toThrow(/unknown/u);
});

it.each([
  [
    "LAB-0434",
    "files-folder-selection",
    "files-folder-selection-controls",
    "release-lab-files-controls",
  ],
  [
    "LAB-0431",
    "files-bind-admission",
    "files-bind-admission-controls",
    "release-lab-files-controls",
  ],
  [
    "LAB-0004",
    "workbench-approval-reconnect",
    "workbench-approval-reconnect-controls",
    "release-lab-workbench-controls",
  ],
])(
  "pairs the selected %s fixture only with its exact report identity",
  (id, driver, kind, instrumentId) => {
    const rows = mac.rows.map((row) => ({ ...row, id, driver }));
    const selectedMac = { ...mac, rows, kind, instrumentId };
    const selectedWindows = { ...windows, rows, kind, instrumentId };
    expect(pair(selectedMac, selectedWindows, [id], version)).toHaveLength(2);
    expect(() =>
      pair(selectedMac, { ...selectedWindows, kind: windows.kind }, [id], version),
    ).toThrow("invalid-platform");
    expect(() =>
      pair({ ...selectedMac, instrumentId: mac.instrumentId }, selectedWindows, [id], version),
    ).toThrow("wrong-desktop-runtime");
  },
);

it("keeps the generic report identity for a fixture with several selected cases", () => {
  const extraId = "LAB-0434";
  const rows = [
    ...mac.rows,
    ...mac.rows.map((row) => ({ ...row, id: extraId, driver: "files-folder-selection" })),
  ];
  const selection = [...ids, extraId];
  expect(pair({ ...mac, rows }, { ...windows, rows }, selection, version)).toHaveLength(4);
  expect(() =>
    pair(
      { ...mac, rows },
      { ...windows, rows, instrumentId: "release-lab-files-controls" },
      selection,
      version,
    ),
  ).toThrow("wrong-desktop-runtime");
});

it("withholds paired credit for altered bytes, duplicated themes, substitutions or skipped controls", () => {
  const altered = { ...windows.candidate, integrity: "sha512-" + "B".repeat(86) + "==" };
  expect(() => pair(mac, { ...windows, candidate: altered }, ids, version)).toThrow(/artifacts/u);
  for (const fault of [
    { theme: "dark" },
    { negativeControl: "skipped" },
    { model: "local-profile" },
    { status: "failed" },
  ]) {
    const rows = windows.rows.map((row) => ({ ...row, ...fault }));
    expect(() => pair(mac, { ...windows, rows }, ids, version)).toThrow();
  }
});

it("detects changed payloads with the same package-lock and refuses a downgrade", () => {
  const changed = { ...windows.candidate, payloadSha256: "f".repeat(64) };
  expect(() => pair(mac, { ...windows, candidate: changed }, ids, version)).toThrow(
    "different-artifacts",
  );
  const upgrade = (prior: string): unknown => {
    const previous = { ...changed, version: prior, integrity: "sha512-" + "B".repeat(86) + "==" };
    return pair({ ...mac, previous }, { ...windows, previous }, ids, version);
  };
  expect(upgrade("1.5.18")).toHaveLength(2);
  expect(upgrade("1.6.0-rc.1")).toHaveLength(2);
  for (const previous of ["1.6.0", "1.6.1", "1.10.0"])
    expect(() => upgrade(previous)).toThrow("upgrade-order");
});

const previous = {
  ...mac.candidate,
  version: "1.5.18",
  payloadSha256: "f".repeat(64),
  integrity: "sha512-" + "B".repeat(86) + "==",
};

it("requires a distinct previous package from both hosts for an upgrade case", () => {
  const rows = mac.rows.map((row) => ({ ...row, id: "LAB-0029" }));
  const paired = (prior?: object): unknown =>
    pair(
      { ...mac, rows, previous: prior },
      { ...windows, rows, previous: prior },
      ["LAB-0029"],
      version,
    );
  expect(paired(previous)).toHaveLength(2);
  expect(() => paired()).toThrow("missing-product");
  for (const shared of ["integrity", "payloadSha256"] as const)
    expect(() => paired({ ...previous, [shared]: mac.candidate[shared] })).toThrow(
      "same-upgrade-target",
    );
});

// LAB-0112 runs a local model profile with a mock negative control.
const profileRows = mac.rows.map((row) => ({
  ...row,
  id: "LAB-0112",
  driver: "model-unverified",
  model: "local-profile",
  negativeModel: "mock-loopback",
  modelSha256: "c".repeat(64),
}));

function pairProfile(change: object, both = false): unknown {
  const changed = profileRows.map((row) => ({ ...row, ...change }));
  return pair(
    { ...mac, rows: both ? changed : profileRows },
    { ...windows, rows: changed },
    ["LAB-0112"],
    version,
  );
}

it("pairs a local profile only for one identified deployment and its negative driver", () => {
  expect(pairProfile({})).toHaveLength(2);
  expect(() => pairProfile({ modelSha256: "d".repeat(64) })).toThrow("different-models");
  expect(() => pairProfile({ modelSha256: undefined }, true)).toThrow("unidentified-deployment");
  expect(() => pairProfile({ negativeModel: undefined }, true)).toThrow("wrong-negative-driver");
});

it.each([
  [{ schemaVersion: 2 }, "invalid-platform"],
  [{ passed: false }, "failed-or-stale"],
  [{ node: "v26" }, "wrong-desktop-runtime"],
  [{ rows: [...windows.rows, ...windows.rows] }, "missing-desktop-result"],
  [{ rows: windows.rows.map((row) => ({ ...row, theme: "light" })) }, "missing-desktop-theme"],
  [{ rows: windows.rows.map((row) => ({ ...row, driver: "other" })) }, "wrong-driver"],
  [{ rows: windows.rows.map((row) => ({ ...row, ui: false })) }, "wrong-driver"],
])("refuses a host receipt altered by %j", (change, code) => {
  expect(() => pair(mac, { ...windows, ...change }, ids, version)).toThrow(code);
});

it("refuses a repeated case id", () => {
  expect(() => pair(mac, windows, [...ids, ...ids], version)).toThrow("invalid-matrix");
});

it("binds the paired receipt to the bytes of both host receipts", async () => {
  const root = mkdtempSync(join(tmpdir(), "keiko-desktop-pair-"));
  try {
    const labVersion = evidenceVersion(process.cwd());
    const write = (name: string, receipt: object): { path: string; sha256: string } => {
      const path = join(root, name);
      const source = JSON.stringify({ ...receipt, labVersion });
      writeFileSync(path, source);
      return { path, sha256: createHash("sha256").update(source).digest("hex") };
    };
    const first = write("mac.json", mac);
    const second = write("windows.json", windows);
    const paired = await desktopPair({ mac: first.path, windows: second.path, case: ids });
    expect(paired).toMatchObject({
      passed: true,
      cases: 1,
      ids,
      hosts: [
        { platform: "darwin", receiptSha256: first.sha256 },
        { platform: "win32", receiptSha256: second.sha256 },
      ],
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
