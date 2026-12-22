import { describe, expect, it } from "vitest";
import {
  INSTALL_INVENTORY_REASONS,
  INSTALL_INVENTORY_REASON_STATUS,
  type InstallInventory,
  type InstallInventoryEntry,
} from "./install-inventory.js";
import { displayLocation, renderInstallInventory, statusText } from "./install-inventory-render.js";
import {
  CURRENT_MEANING,
  installEntryLabel,
  installRecommendation,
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
  return { schemaVersion: 1, newestVersion: "1.7.2", entries, skipped, readFailures: [] };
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
    expect(statusText(stale, "1.7.2")).toBe(`stale, older than 1.7.2, the ${CURRENT_MEANING}`);
    expect(stale.recommendation).toContain("npm install @oscharko-dev/keiko@latest");
    expect(installRecommendation("path-shim", "older-than-newest")).toBe(
      "Update it, or remove it if you no longer use it.",
    );
  });

  it("labels PATH roles", () => {
    expect(installEntryLabel("path-shim", "shadowed")).toBe(
      "Keiko on PATH, hidden by an earlier PATH folder",
    );
    expect(installEntryLabel("path-shim", "winner")).toBe("Keiko on PATH, the first one found");
    expect(installEntryLabel("running-entry", "winner")).toBe(
      "Running Keiko, also the first Keiko on PATH",
    );
  });

  it("has a status text for every status and a next step for every finding", () => {
    for (const reason of INSTALL_INVENTORY_REASONS) {
      const item = entry({ reason, status: INSTALL_INVENTORY_REASON_STATUS[reason] });
      expect(statusText(item, "1.7.2").length).toBeGreaterThan(0);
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
    expect(text).toContain("PATH (~\\bin): the folder does not exist");
    expect(text).toContain(
      "Portable registration and launcher records (C:\\w\\.keiko): there is no runtime state folder yet",
    );
  });

  it("shows an unreadable version and leaves out an unknown location", () => {
    const text = renderInstallInventory(
      inventory([entry({ version: undefined, status: "ambiguous", reason: "version-unreadable" })]),
      { home: "/home/dev", platform: "linux" },
    );
    expect(text).toContain("version: (not readable)");
    expect(text).not.toContain("location:");
  });

  it("says how many places could not be read, by step and kind, and nothing when all were read", () => {
    const base = inventory([entry({})]);
    expect(renderInstallInventory(base, { home: "/home/dev", platform: "linux" })).not.toContain(
      "Could not read",
    );
    const one = renderInstallInventory(
      { ...base, readFailures: [{ step: "folder-stat", errorKind: "permission-denied" }] },
      { home: "/home/dev", platform: "linux" },
    );
    expect(one).toContain("Could not read 1 place (folder-stat: permission-denied).");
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
    expect(two).toContain("Could not read 2 places (package-manifest: validation-failed).");
  });
});
