import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { openConnectorState } from "./state.js";

function inDirectory(test: (directory: string) => void): void {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), "keiko-connector-state-"));
  try {
    test(directory);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

it.each(["jira", "github"] as const)(
  "gives a %s state directory one connector and one writer",
  (connector) => {
    inDirectory((directory) => {
      const first = openConnectorState(directory, connector);
      try {
        expect(existsSync(join(directory, `${connector}.sqlite`))).toBe(true);
        expect(() => openConnectorState(directory, connector)).toThrow(/already in use/u);
      } finally {
        first.close();
      }
      const other = connector === "jira" ? "github" : "jira";
      expect(() => openConnectorState(directory, other)).toThrow(/separate state directory/u);
      expect(existsSync(join(directory, `${other}.sqlite`))).toBe(false);
      const reopened = openConnectorState(directory, connector);
      reopened.close();
      reopened.close();
    });
  },
);

it("preserves an earlier unpublished shared database while refusing the directory", () => {
  inDirectory((directory) => {
    const path = join(directory, "standalone-connector.sqlite");
    writeFileSync(path, "synthetic earlier journal", { mode: 0o600 });
    expect(() => openConnectorState(directory, "jira")).toThrow(/unsupported version/u);
    expect(() => openConnectorState(directory, "github")).toThrow(/unsupported version/u);
    expect(readFileSync(path, "utf8")).toBe("synthetic earlier journal");
  });
});

it.skipIf(process.platform === "win32")(
  "refuses shared directory permissions before opening a database",
  () => {
    inDirectory((directory) => {
      chmodSync(directory, 0o755);
      expect(() => openConnectorState(directory, "jira")).toThrow(/owner-private/u);
      expect(existsSync(join(directory, "state-writer.sqlite"))).toBe(false);
    });
  },
);
