import { describe, expect, it } from "vitest";
import { checkProperty } from "../../../tests/support/property-testing.js";
import {
  INSTALL_INVENTORY_REASONS,
  INSTALL_INVENTORY_REASON_STATUS,
  type InstallInventory,
  type InstallInventoryEntry,
  type InstallInventoryReason,
} from "./install-inventory.js";
import { displayLocation, renderInstallInventory, statusText } from "./install-inventory-render.js";
import {
  CURRENT_MEANING,
  installEntryLabel,
  installRecommendation,
  printableText,
} from "./install-inventory-text.js";

function entry(overrides: Partial<InstallInventoryEntry>): InstallInventoryEntry {
  const base = {
    kind: "path-shim",
    sources: ["path-shim"],
    version: "1.7.2",
    location: undefined,
    status: "current",
    reason: "newest-found",
    pathRole: undefined,
    ...overrides,
  } as const;
  return {
    label: installEntryLabel(base.kind, base.pathRole),
    recommendation: installRecommendation(base.kind, base.reason),
    ...base,
  };
}

function inventory(
  entries: readonly InstallInventoryEntry[],
  skipped: InstallInventory["skipped"] = [],
): InstallInventory {
  return {
    schemaVersion: 1,
    newestVersion: "1.7.2",
    newestReleaseVersion: "1.7.2",
    entries,
    skipped,
    readFailures: [],
  };
}

describe("displayLocation", () => {
  it("shortens a Windows home folder regardless of case", () => {
    expect(
      displayLocation("c:\\users\\DEV\\AppData\\Roaming\\npm", "C:\\Users\\dev", "win32"),
    ).toBe("~\\AppData\\Roaming\\npm");
    expect(displayLocation("C:\\Users\\dev", "C:\\Users\\dev\\", "win32")).toBe("~");
  });

  it("shortens a POSIX home folder only on a separator boundary and keeps case on Linux", () => {
    expect(displayLocation("/home/dev/.npm-global/bin", "/home/dev", "linux")).toBe(
      "~/.npm-global/bin",
    );
    expect(displayLocation("/home/developer/bin", "/home/dev", "linux")).toBe(
      "/home/developer/bin",
    );
    expect(displayLocation("/home/DEV/bin", "/home/dev", "linux")).toBe("/home/DEV/bin");
    expect(displayLocation("/Users/Dev/bin", "/Users/dev", "darwin")).toBe("~/bin");
  });

  it("leaves a location outside the home folder and an empty home alone", () => {
    expect(displayLocation("D:\\tools\\keiko", "C:\\Users\\dev", "win32")).toBe("D:\\tools\\keiko");
    expect(displayLocation("/opt/keiko", "", "linux")).toBe("/opt/keiko");
  });
});

describe("text for people", () => {
  it("scopes Windows npm compatibility to the process running doctor", () => {
    const report = inventory([entry({})]);
    const note = "Doctor checks npm installs against the Node.js running doctor.";
    expect(renderInstallInventory(report, { home: "", platform: "win32" })).toContain(note);
    expect(renderInstallInventory(report, { home: "", platform: "linux" })).not.toContain(note);
  });

  it("says what current means, also for a single old install", () => {
    const text = renderInstallInventory(
      inventory([entry({ version: "0.9.0", location: "/home/dev/keiko" })]),
      { home: "/home/dev", platform: "linux" },
    );
    expect(text).toContain(`status: current, the ${CURRENT_MEANING}`);
    expect(text).toContain(`"current" means the ${CURRENT_MEANING}`);
    expect(text).toContain("location: ~/keiko");
    expect(text).toContain("reason code: newest-found");
    expect(text).not.toContain("next step");
  });

  it("names the newest version for a stale install and how to update it", () => {
    const stale = entry({
      kind: "project-package",
      version: "1.6.0",
      status: "stale",
      reason: "older-than-newest",
    });
    expect(statusText(stale, { newestVersion: "1.7.2", newestReleaseVersion: "1.7.2" })).toBe(
      `stale, older than 1.7.2, the ${CURRENT_MEANING}`,
    );
    expect(stale.recommendation).toContain("the newer version shown by Keiko");
    expect(installRecommendation("path-shim", "older-than-newest")).toContain(
      "npm uninstall -g --prefix <folder> @oscharko-dev/keiko",
    );
    expect(installRecommendation("portable-registration", "older-than-newest")).toBe(
      "Update it, or remove it if you no longer use it.",
    );
  });

  it("sends a stale keiko from a project's node_modules/.bin to that project, not to npm -g", () => {
    expect(installRecommendation("path-shim", "older-than-newest", "project-bin", "1.7.2")).toBe(
      "Update it in the project it belongs to: `npm install @oscharko-dev/keiko@1.7.2`. If that version is unavailable from your npm registry, start the newer install instead.",
    );
    expect(installRecommendation("path-shim", "older-than-newest")).toContain("--prefix");
    expect(
      installRecommendation("project-package", "older-than-newest", "project-bin", "1.7.2"),
    ).toBe(
      "Update it in this project: `npm install @oscharko-dev/keiko@1.7.2`. If that version is unavailable from your npm registry, start the newer install instead.",
    );
  });

  it("reinstalls a damaged npm install where it lives", () => {
    for (const reason of ["package-json-damaged", "install-incomplete"] as const) {
      expect(installRecommendation("path-shim", reason)).toContain(
        "npm install -g --prefix <folder> @oscharko-dev/keiko",
      );
      expect(installRecommendation("path-shim", reason, "project-bin")).toBe(
        "Reinstall it in the project it belongs to: `npm install @oscharko-dev/keiko`.",
      );
      expect(installRecommendation("project-package", reason)).toBe(
        "Reinstall it in this project: `npm install @oscharko-dev/keiko`.",
      );
      // Where Keiko does not know how the install was made, both ways are named.
      expect(installRecommendation("running-entry", reason)).toContain("in a project, or");
    }
  });

  it("gives a portable root portable steps, never npm", () => {
    expect(installRecommendation("path-shim", "older-than-newest", "portable-root")).toBe(
      "Update this portable Keiko with the newest portable package, or take the folder containing its launcher off PATH if you no longer use it.",
    );
    expect(
      installRecommendation("portable-registration", "older-than-newest", "portable-root"),
    ).toBe(
      "Update this portable Keiko with the newest portable package, or remove it if you no longer use it.",
    );
    for (const reason of ["package-json-damaged", "install-incomplete"] as const) {
      expect(installRecommendation("path-shim", reason, "portable-root")).toBe(
        "Get a fresh portable package. If the damaged folder occupies the setup destination, move it aside and keep its runtime state. Run setup from the fresh package.",
      );
    }
    // Where a portable root has no own step, the inventory's step applies.
    expect(installRecommendation("path-shim", "package-name-mismatch", "portable-root")).toBe(
      installRecommendation("path-shim", "package-name-mismatch"),
    );
    expect(installRecommendation("path-shim", "newest-found", "portable-root")).toBeUndefined();
  });

  it.each([
    [
      "portable-registration",
      "portable-setup-failed",
      "The last portable setup failed. Run the portable setup again.",
    ],
    [
      "portable-registration",
      "portable-attestation-unavailable",
      "Keiko could not check this portable install. Check access to its files and run doctor again.",
    ],
    [
      "portable-registration",
      "platform-mismatch",
      "This portable registration is for a different operating system or processor and cannot run here.",
    ],
    [
      "launcher-record",
      "launcher-target-missing",
      "The shortcut is gone. Run `keiko repair` to remove its record. Resolve any problem reported for launcher-state.json first.",
    ],
    [
      "launcher-record",
      "launcher-state-damaged",
      "Run `keiko repair --dry-run` to see what needs repair.",
    ],
    [
      "launcher-record",
      "launcher-target-modified",
      "Run `keiko repair --dry-run` to see what needs repair.",
    ],
    [
      "running-entry",
      "version-unreadable",
      "Keiko could not determine the version of this install or read all of its files. Check the install and your access to it before you rely on it.",
    ],
    [
      "path-shim",
      "layout-unrecognized",
      "This `keiko` was not installed in a way Keiko recognizes, for example by another package manager. Check which program it starts.",
    ],
    ["project-build", "older-than-newest", "Update this checkout and run `npm run build`."],
  ] as const)("shows the next step for %s with %s", (kind, reason, step) => {
    expect(installRecommendation(kind, reason)).toBe(step);
  });

  it("suggests a compatible Node release even when the running Node is too new", () => {
    expect(installRecommendation("project-package", "node-engine-mismatch")).toBe(
      "Use a Node.js version this install supports, or update the install.",
    );
  });

  it("tells another program on PATH from another program in a folder", () => {
    expect(installRecommendation("path-shim", "package-name-mismatch")).toContain(
      "Remove it from PATH",
    );
    expect(installRecommendation("project-package", "package-name-mismatch")).toBe(
      "This folder holds a different program, not Keiko.",
    );
  });

  it("compares a release with releases only and says so beside a newer prerelease", () => {
    const found = { newestVersion: "1.8.0-rc.1", newestReleaseVersion: "1.7.2" };
    expect(statusText(entry({ version: "1.7.2" }), found)).toBe(
      "current, the newest release found on this computer (a newer prerelease is installed too)",
    );
    expect(statusText(entry({ version: "1.8.0-rc.1" }), found)).toBe(
      `current, the ${CURRENT_MEANING}`,
    );
    const stale = entry({ version: "1.6.0", status: "stale", reason: "older-than-newest" });
    expect(statusText(stale, found)).toBe(
      "stale, older than 1.7.2, the newest release found on this computer",
    );
    const olderPrerelease = entry({
      version: "1.8.0-rc.0",
      status: "stale",
      reason: "older-than-newest",
    });
    expect(statusText(olderPrerelease, found)).toBe(
      `stale, older than 1.8.0-rc.1, the ${CURRENT_MEANING}`,
    );
  });

  it("says a record cannot be read instead of asking whether it is current", () => {
    const found = { newestVersion: "1.7.2", newestReleaseVersion: "1.7.2" };
    const record = (reason: InstallInventoryReason): string =>
      statusText(
        entry({ kind: "launcher-record", version: undefined, reason, status: "ambiguous" }),
        found,
      );
    expect(record("launcher-state-unreadable")).toBe("ambiguous, Keiko cannot read this record");
    expect(record("portable-registration-unreadable")).toBe(
      "ambiguous, Keiko cannot read this record",
    );
    expect(record("version-unreadable")).toBe("ambiguous, Keiko cannot tell whether it is current");
  });

  it("names no version for a stale entry that carries none", () => {
    const found = { newestVersion: "1.7.2", newestReleaseVersion: "1.7.2" };
    expect(
      statusText(
        entry({ version: undefined, status: "stale", reason: "older-than-newest" }),
        found,
      ),
    ).toBe(`stale, older than another install, the ${CURRENT_MEANING}`);
  });

  it("replaces every character that could steer the terminal", () => {
    expect(printableText("a\u001b[2J\u001b]0;x\u0007\nb\u009bc\u202ed\u2066e\u007f")).toBe(
      "a?[2J?]0;x??b?c?d?e?",
    );
    expect(printableText("a\u2028b\u2029c\u061cd\u200ee\u200ff\u202ag")).toBe("a?b?c?d?e?f?g");
    expect(printableText("C:\\Users\\dev\\Kéiko 日本")).toBe("C:\\Users\\dev\\Kéiko 日本");
    const text = renderInstallInventory(
      inventory(
        [entry({ location: "/home/dev/a\nstatus: current\u001b[31m" })],
        [{ source: "path", reason: "path-entry-missing", location: "/x\u001b]0;t\u0007" }],
      ),
      { home: "/home/dev", platform: "linux" },
    );
    // Apart from the line breaks the report itself writes, nothing would be replaced.
    const lines = text.split("\n");
    expect(lines.map((line) => printableText(line))).toEqual(lines);
    expect(text).toContain("location: ~/a?status: current?[31m");
    expect(text).toContain("(/x?]0;t?)");
  });

  // The characters a terminal acts on: C0, DEL and C1, then the direction and separator controls.
  const STEERING = [
    [0x00, 0x1f],
    [0x7f, 0x9f],
    [0x061c, 0x061c],
    [0x200e, 0x200f],
    [0x2028, 0x202e],
    [0x2066, 0x2069],
  ] as const;
  const steers = (codePoint: number): boolean =>
    STEERING.some(([first, last]) => codePoint >= first && codePoint <= last);
  const shown = (codePoint: number): string =>
    steers(codePoint) ? "?" : String.fromCodePoint(codePoint);

  it.each(STEERING)("replaces the range %i to %i and keeps its neighbours", (first, last) => {
    for (const codePoint of [first - 1, first, last, last + 1].filter((point) => point >= 0)) {
      expect(printableText(String.fromCodePoint(codePoint))).toBe(shown(codePoint));
    }
  });

  it("replaces exactly the steering characters, wherever they stand", async () => {
    await checkProperty({
      name: "printableText replaces steering characters one for one",
      generate: (random) =>
        Array.from({ length: random.integer(0, 24) }, () => {
          const [first, last] = random.pick(STEERING);
          return random.chance(0.5)
            ? random.integer(Math.max(0, first - 2), last + 2)
            : random.integer(0, 0x10ffff);
        }),
      property: (codePoints) => {
        const value = codePoints.map((point) => String.fromCodePoint(point)).join("");
        expect(printableText(value)).toBe(codePoints.map(shown).join(""));
      },
    });
  });

  it("names the status of an unsupported and of a broken install", () => {
    const found = { newestVersion: "1.7.2", newestReleaseVersion: "1.7.2" };
    expect(statusText(entry({ status: "unsupported" }), found)).toBe("unsupported");
    expect(statusText(entry({ status: "repair-required" }), found)).toBe("needs repair");
  });

  it("keeps skips apart that differ in reason or place, or repeat a source", () => {
    const text = renderInstallInventory(
      inventory(
        [],
        [
          { source: "running-entry", reason: "running-entry-unavailable", location: undefined },
          { source: "path", reason: "path-unset", location: undefined },
          { source: "portable-registration", reason: "state-dir-absent", location: "/a" },
          { source: "launcher-records", reason: "state-dir-absent", location: "/b" },
          { source: "path", reason: "path-entry-missing", location: "/c" },
          { source: "path", reason: "path-entry-missing", location: "/c" },
        ],
      ),
      { home: "/home/dev", platform: "linux" },
    );
    const missing = "  PATH (/c): the folder does not exist or Keiko cannot open it";
    expect(text).toContain(
      [
        "Not checked:",
        "  Running entry: the running entry is not known",
        "  PATH: PATH is empty",
        "  Portable registration (/a): there is no runtime state folder yet",
        "  Launcher records (/b): there is no runtime state folder yet",
        missing,
        missing,
        "",
      ].join("\n"),
    );
  });

  it("labels PATH roles", () => {
    expect(installEntryLabel("path-shim", "shadowed")).toBe(
      "Keiko on PATH, hidden by an earlier PATH folder",
    );
    expect(installEntryLabel("path-shim", "winner")).toBe("Keiko on PATH, the first one found");
    expect(installEntryLabel("path-shim", "winner", "portable-root")).toBe(
      "Portable Keiko on PATH, the first one found",
    );
    expect(installEntryLabel("running-entry", "winner", "portable-root")).toBe(
      "Running Keiko, also the first Keiko on PATH",
    );
    expect(installEntryLabel("running-entry", "winner")).toBe(
      "Running Keiko, also the first Keiko on PATH",
    );
  });

  it("has a status text for every status and a next step for every finding", () => {
    for (const reason of INSTALL_INVENTORY_REASONS) {
      const item = entry({ reason, status: INSTALL_INVENTORY_REASON_STATUS[reason] });
      expect(statusText(item, inventory([])).length).toBeGreaterThan(0);
      if (reason !== "newest-found") expect(item.recommendation).toBeDefined();
    }
  });

  it("says when nothing was found and lists what was not checked, once per place", () => {
    const text = renderInstallInventory(
      inventory(
        [],
        [
          { source: "path", reason: "path-entry-missing", location: "C:\\Users\\dev\\bin" },
          {
            source: "portable-registration",
            reason: "state-dir-absent",
            location: "C:\\w\\.keiko",
          },
          { source: "launcher-records", reason: "state-dir-absent", location: "C:\\w\\.keiko" },
        ],
      ),
      { home: "C:\\Users\\dev", platform: "win32" },
    );
    expect(text).toContain("No Keiko install found in the places checked.");
    expect(text).toContain("PATH (~\\bin): the folder does not exist or Keiko cannot open it");
    expect(text).toContain(
      "Portable registration and launcher records (C:\\w\\.keiko): there is no runtime state folder yet",
    );
  });

  it("prints no version line for a record without a version", () => {
    for (const kind of ["launcher-record", "portable-registration"] as const) {
      const text = renderInstallInventory(
        inventory([
          entry({
            kind,
            version: undefined,
            status: "ambiguous",
            reason: "launcher-state-unreadable",
          }),
        ]),
        { home: "/home/dev", platform: "linux" },
      );
      expect(text).not.toContain("version:");
    }
  });

  it("shows an unreadable version and leaves out an unknown location", () => {
    const text = renderInstallInventory(
      inventory([entry({ version: undefined, status: "ambiguous", reason: "version-unreadable" })]),
      { home: "/home/dev", platform: "linux" },
    );
    expect(text).toContain("version: (not readable)");
    expect(text).not.toContain("location:");
  });

  it("says how many reads failed, by step and kind, and nothing when all were read", () => {
    const base = inventory([entry({})]);
    expect(renderInstallInventory(base, { home: "/home/dev", platform: "linux" })).not.toContain(
      "failed (",
    );
    const one = renderInstallInventory(
      { ...base, readFailures: [{ step: "folder-stat", errorKind: "permission-denied" }] },
      { home: "/home/dev", platform: "linux" },
    );
    expect(one).toContain(
      "1 read failed (folder-stat: permission-denied). An install may be missing from the list or shown with less detail.",
    );
    const two = renderInstallInventory(
      {
        ...base,
        readFailures: [
          { step: "package-manifest", errorKind: "validation-failed" },
          { step: "package-manifest", errorKind: "validation-failed" },
        ],
      },
      { home: "/home/dev", platform: "linux" },
    );
    expect(two).toContain("2 reads failed (package-manifest: validation-failed).");
  });
});
