import { expect, it } from "vitest";
import { pair } from "../../../../scripts/testing/release-lab/qualification/desktop-pair.mjs";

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
