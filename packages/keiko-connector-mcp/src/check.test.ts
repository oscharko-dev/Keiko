import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { checkLocalFiles } from "./check.js";
import { InputError } from "./config.js";

const CERTIFICATE = "-----BEGIN CERTIFICATE-----\nMIIBsynthetic\n-----END CERTIFICATE-----\n";

function inDirectory(test: (path: string) => void): void {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), "keiko-mcp-check-"));
  try {
    test(directory);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

it("accepts a CA bundle with a certificate and a template directory", () => {
  inDirectory((path) => {
    const caBundle = join(path, "ca.pem");
    const templateDirectory = join(path, "templates");
    writeFileSync(caBundle, CERTIFICATE);
    mkdirSync(templateDirectory);
    expect(() => {
      checkLocalFiles({ caBundle, templateDirectory }, vi.fn());
    }).not.toThrow();
    expect(() => {
      checkLocalFiles({}, vi.fn());
    }).not.toThrow();
  });
});

it.each([
  ["a missing file", (path: string): string => join(path, "absent.pem")],
  [
    "a file with no certificate",
    (path: string): string => {
      const file = join(path, "empty.pem");
      writeFileSync(file, "not a certificate");
      return file;
    },
  ],
  ["a directory", (path: string): string => path],
])("refuses a CA bundle that is %s", (_label, make) => {
  inDirectory((path) => {
    expect(() => {
      checkLocalFiles({ caBundle: make(path) }, vi.fn());
    }).toThrow(InputError);
  });
});

it.each([
  ["a missing directory", (path: string): string => join(path, "absent")],
  [
    "a file",
    (path: string): string => {
      const file = join(path, "file.md");
      writeFileSync(file, "x");
      return file;
    },
  ],
])("refuses a template directory that is %s", (_label, make) => {
  inDirectory((path) => {
    expect(() => {
      checkLocalFiles({ templateDirectory: make(path) }, vi.fn());
    }).toThrow(/template directory/u);
  });
});

it("refuses a template the connector would refuse, and accepts a directory of clean ones", () => {
  inDirectory((path) => {
    writeFileSync(join(path, "clean.md"), "A clean template.");
    const protect = (text: string): void => {
      if (text.includes("synthetic-credential")) throw new Error("credential-shaped text");
    };
    expect(() => {
      checkLocalFiles({ templateDirectory: path }, protect);
    }).not.toThrow();
    writeFileSync(join(path, "leaky.md"), "synthetic-credential");
    expect(() => {
      checkLocalFiles({ templateDirectory: path }, protect);
    }).toThrow(/templates the connector would refuse/u);
  });
});
