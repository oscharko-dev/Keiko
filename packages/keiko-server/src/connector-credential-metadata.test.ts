import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createKeyedConnectorMetadataFile } from "./connector-credential-metadata.js";

interface Row {
  readonly name: string;
  readonly secretRef: string;
}
interface File {
  readonly rows: Row[];
}

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture(): {
  readonly path: string;
  readonly validate: ReturnType<typeof vi.fn<(candidate: unknown) => File>>;
  readonly file: ReturnType<typeof createKeyedConnectorMetadataFile<File, Row>>;
} {
  const dir = mkdtempSync(join(tmpdir(), "keiko-connector-metadata-"));
  dirs.push(dir);
  const path = join(dir, "rows.json");
  const validate = vi.fn((candidate: unknown): File => {
    const rows = (candidate as File).rows;
    if (!rows.every((row) => typeof row.name === "string")) throw new Error("invalid rows");
    return { rows };
  });
  const file = createKeyedConnectorMetadataFile<File, Row>({
    path,
    empty: () => ({ rows: [] }),
    validate,
    entries: (stored) => stored.rows.map((row) => [row.name, row] as const),
    secretReference: (row) => row.secretRef,
    storage: (_phase, operation) => operation(),
  });
  return { path, validate, file };
}

const stored = (name: string): string => JSON.stringify({ rows: [{ name, secretRef: "ref" }] });

describe("keyed connector metadata file", () => {
  it("validates unchanged bytes once and hands every reader its own copy", () => {
    const { path, validate, file } = fixture();
    writeFileSync(path, stored("first"));

    const one = file.read();
    one.rows.push({ name: "changed by a reader", secretRef: "other" });
    const two = file.read();

    expect(validate).toHaveBeenCalledOnce();
    expect(two.rows).toEqual([{ name: "first", secretRef: "ref" }]);
  });

  it("reads the file every time and validates what another writer changed", () => {
    const { path, validate, file } = fixture();
    writeFileSync(path, stored("first"));
    expect(file.get("first")).toBeDefined();

    writeFileSync(path, stored("second"));
    expect(file.get("first")).toBeUndefined();
    expect(file.get("second")).toBeDefined();
    expect(validate).toHaveBeenCalledTimes(2);

    writeFileSync(path, JSON.stringify({ rows: [{ name: 7 }] }));
    expect(() => file.read()).toThrow("invalid rows");
    expect(() => file.read()).toThrow("invalid rows");

    rmSync(path);
    expect(file.snapshot()).toBeUndefined();
  });
});
