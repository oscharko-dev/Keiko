import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { checkProperty } from "../../../tests/support/property-testing.js";
import { tarball } from "./test-support/npm-registry.js";
import { PackageTarballError, readPackageTarball } from "./update-package-tarball.js";

const CATALOG = "package/release-impact.catalog.json";
const MANIFEST = "package/package.json";
const LIMIT = 4_096;

let folder = "";
let archive = "";

beforeAll(() => {
  folder = mkdtempSync(join(tmpdir(), "keiko-tarball-"));
  archive = join(folder, "package.tgz");
});

afterAll(() => {
  rmSync(folder, { recursive: true, force: true });
});

function read(bytes: Buffer): Promise<ReadonlyMap<string, string>> {
  writeFileSync(archive, bytes);
  return readPackageTarball(archive, [MANIFEST, CATALOG], LIMIT);
}

async function reasonOf(bytes: Buffer): Promise<string> {
  const error: unknown = await read(bytes).then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  return error instanceof PackageTarballError ? error.reason : `unexpected ${String(error)}`;
}

describe("readPackageTarball", () => {
  it("reads the wanted files wherever they lie and ignores every other one", async () => {
    const files = {
      "README.md": "x".repeat(3 * LIMIT),
      "package.json": "{}",
      "dist/package.json": "not this one",
      "release-impact.catalog.json": "ü".repeat(700),
    };
    expect(await read(tarball(files))).toEqual(
      new Map([
        [MANIFEST, "{}"],
        [CATALOG, "ü".repeat(700)],
      ]),
    );
  });

  it("names a file the archive does not hold by leaving it out", async () => {
    expect(await read(tarball({ "package.json": "{}" }))).toEqual(new Map([[MANIFEST, "{}"]]));
  });

  it("refuses a wanted file above the limit before reading it", async () => {
    expect(await reasonOf(tarball({ "package.json": "x".repeat(LIMIT + 1) }))).toBe("oversized");
  });

  it("refuses an archive that ends early, also between two entries", async () => {
    const whole = gunzipSync(tarball({ "package.json": "{}" }));
    // One header and one body block; the empty end blocks are missing.
    expect(await reasonOf(gzipSync(whole.subarray(0, 1_024)))).toBe("truncated");
    expect(await reasonOf(tarball({ "package.json": "{}" }).subarray(0, 40))).toBe("malformed");
    expect(await reasonOf(Buffer.alloc(0))).toBe("malformed");
  });

  it("refuses what is no archive and a header whose checksum does not match", async () => {
    expect(await reasonOf(Buffer.from("<html>sign in</html>"))).toBe("malformed");
    const damaged = gunzipSync(tarball({ "package.json": "{}" }));
    damaged[10] = 0x41;
    expect(await reasonOf(gzipSync(damaged))).toBe("malformed");
  });

  it("answers any damaged archive with the original text or a refusal, never a part of it", async () => {
    const text = JSON.stringify({ version: "1.7.3", notes: "n".repeat(900) });
    const whole = gunzipSync(tarball({ "other.txt": "o".repeat(600), "package.json": text }));
    await checkProperty({
      name: "damaged package archive",
      runs: 150,
      generate: (random) => ({
        end: random.chance(0.5) ? whole.length : random.integer(0, whole.length),
        // Header bytes only: the content itself is covered by npm's integrity value.
        flip: random.integer(0, 511) + random.pick([0, 1_536]),
        value: random.integer(0, 255),
      }),
      property: async ({ end, flip, value }) => {
        const bytes = Buffer.from(whole);
        bytes[flip] = value;
        const outcome = await read(gzipSync(bytes.subarray(0, end))).catch((error: unknown) => {
          if (error instanceof PackageTarballError) return new Map<string, string>();
          throw error;
        });
        const found = outcome.get(MANIFEST);
        if (found !== undefined) expect(found).toBe(text);
      },
    });
  });
});
