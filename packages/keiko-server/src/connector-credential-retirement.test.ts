import { mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, type TestContext } from "vitest";
import { isGitHubSecretRef } from "@oscharko-dev/keiko-connectors";
import { createConnectorCredentialRetirementJournal } from "./connector-credential-retirement.js";

const JOURNAL = "github-connection-retirements.json";
const id = (index: number): string =>
  `github-pat:bd2c53ed-1244-4444-8444-${index.toString(16).padStart(12, "0")}`;

function fixture({ onTestFinished }: TestContext): {
  readonly path: string;
  readonly open: () => ReturnType<typeof createConnectorCredentialRetirementJournal>;
} {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "keiko-connector-retirement-journal-"));
  onTestFinished(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    path: join(dir, "credentials", JOURNAL),
    open: () =>
      createConnectorCredentialRetirementJournal(
        join(dir, "keiko.config.json"),
        JOURNAL,
        isGitHubSecretRef,
      ),
  };
}

it("keeps only deduplicated retirement references across opens and removes them idempotently", (context) => {
  const { open, path } = fixture(context);
  expect(open().list()).toEqual([]);
  expect(open().add(id(1))).toBe(true);
  expect(open().add(id(1))).toBe(false);
  expect(open().add(id(2))).toBe(true);
  expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({
    version: 1,
    references: [id(1), id(2)],
  });
  if (process.platform !== "win32") expect(statSync(path).mode & 0o777).toBe(0o600);
  open().remove(id(1));
  open().remove(id(1));
  expect(open().list()).toEqual([id(2)]);
});

it.for([
  [
    "full",
    JSON.stringify({
      version: 1,
      references: Array.from({ length: 128 }, (_, index) => id(index)),
    }),
  ],
  ["oversized", " ".repeat(16_385)],
  ["malformed", "{"],
  [
    "foreign",
    JSON.stringify({ version: 1, references: ["atlassian-cred:aaaaaaaaaaaaaaaaaaaaaa"] }),
  ],
] as const)(
  "keeps a %s journal intact when it cannot append a retirement",
  ([_label, payload], context) => {
    const { open, path } = fixture(context);
    expect(open().add(id(0))).toBe(true);
    writeFileSync(path, payload, { mode: 0o600 });
    expect(() => open().add(id(128))).toThrow(
      expect.objectContaining({ code: "validation-failed" }),
    );
    expect(readFileSync(path, "utf8")).toBe(payload);
  },
);
