import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  assertFrequencyFloor,
  checkProperty,
  propertySettings,
} from "../../../tests/support/property-testing.js";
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

/** Makes the checksum of the header at `offset` fit its bytes again. */
function seal(bytes: Buffer, offset: number): void {
  bytes.write("        ", offset + 148);
  const sum = bytes.subarray(offset, offset + 512).reduce((total, byte) => total + byte, 0);
  bytes.write(`${sum.toString(8).padStart(6, "0")}\0 `, offset + 148);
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

  it("stops at the bound for the whole archive, whatever its entries claim", async () => {
    // Compresses to almost nothing, so the archive's own size says nothing about it.
    writeFileSync(archive, tarball({ "big.txt": "x".repeat(200_000), "package.json": "{}" }));
    await expect(readPackageTarball(archive, [MANIFEST], LIMIT, 100_000)).rejects.toMatchObject({
      reason: "oversized",
    });
    expect((await readPackageTarball(archive, [MANIFEST], LIMIT, 300_000)).size).toBe(1);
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

  it("looks at regular files only", async () => {
    for (const type of ["1", "2", "5"]) {
      const archived = gunzipSync(tarball({ "package.json": "{}" }));
      archived.write(type, 156);
      seal(archived, 0);
      expect(await read(gzipSync(archived))).toEqual(new Map());
    }
  });

  it("reports an archive that is not there as unreadable", async () => {
    await expect(
      readPackageTarball(join(folder, "missing.tgz"), [MANIFEST], LIMIT),
    ).rejects.toMatchObject({ reason: "malformed" });
  });

  it("answers any damaged archive with the original text or a refusal, never a part of it", async () => {
    const text = JSON.stringify({ version: "1.7.3", notes: "n".repeat(900) });
    const original = gunzipSync(tarball({ "other.txt": "o".repeat(600), "package.json": text }));
    const name = "damaged package archive";
    let whole = 0;
    let refused = 0;
    await checkProperty({
      name,
      runs: 300,
      generate: (random) => ({
        end: random.chance(0.5) ? original.length : random.integer(0, original.length),
        // Header bytes only: the content itself is covered by npm's integrity value.
        header: random.pick([0, 1_536]),
        flip: random.pick([random.integer(0, 511), random.integer(100, 160)]),
        value: random.pick([0, 0x20, 0x30 + random.integer(0, 9), random.integer(0, 255)]),
        // A header whose checksum fits again is what gets past the first guard.
        sealed: random.chance(0.7),
      }),
      property: async ({ end, header, flip, value, sealed }) => {
        const bytes = Buffer.from(original);
        bytes[header + flip] = value;
        if (sealed) seal(bytes, header);
        const outcome = await read(gzipSync(bytes.subarray(0, end))).catch((error: unknown) => {
          if (error instanceof PackageTarballError) return error;
          throw error;
        });
        const found = outcome instanceof PackageTarballError ? undefined : outcome.get(MANIFEST);
        if (outcome instanceof PackageTarballError) refused += 1;
        if (found === text) whole += 1;
        // A changed size field may name less of the content; that part is never valid JSON.
        if (found !== undefined && found !== text)
          expect(() => JSON.parse(found) as unknown).toThrow();
      },
    });
    // The property says nothing if no archive gets as far as the content.
    const { runs } = propertySettings({ name, runs: 300 });
    for (const [what, count] of [
      ["whole", whole],
      ["refused", refused],
    ] as const)
      assertFrequencyFloor({ what, count, runs, share: 0.1, validatedRuns: 300 });
  });
});
