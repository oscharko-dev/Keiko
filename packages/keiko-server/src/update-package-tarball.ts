import { createReadStream } from "node:fs";
import { createGunzip } from "node:zlib";

/**
 * Reads a few small files out of a published npm package without unpacking it. npm packages are
 * gzip-compressed ustar archives; only regular files with a short name are looked at, everything
 * else is skipped by its declared size. The archive is untrusted input: every size is bounded, and
 * an archive that is cut off or malformed yields an error, never a partial file.
 */

const BLOCK = 512;
const MAX_UNPACKED_BYTES = 4 * 1024 * 1024 * 1024;

export class PackageTarballError extends Error {
  public constructor(public readonly reason: "malformed" | "oversized" | "truncated") {
    super(`package tarball ${reason}`);
    this.name = "PackageTarballError";
  }
}

function headerText(block: Buffer, offset: number, length: number): string {
  const end = block.indexOf(0, offset);
  const stop = end === -1 || end > offset + length ? offset + length : end;
  return block.toString("utf8", offset, stop);
}

function headerNumber(block: Buffer, offset: number, length: number): number {
  const text = headerText(block, offset, length).trim();
  if (!/^[0-7]+$/u.test(text)) throw new PackageTarballError("malformed");
  return Number.parseInt(text, 8);
}

function checksumMatches(block: Buffer): boolean {
  let sum = 0;
  for (let index = 0; index < BLOCK; index += 1)
    sum += index >= 148 && index < 156 ? 32 : (block[index] ?? 0);
  return sum === headerNumber(block, 148, 8);
}

interface Entry {
  readonly wanted: string | undefined;
  readonly size: number;
}

class TarballReader {
  private pending: Buffer = Buffer.alloc(0);
  private entry: Entry | undefined;
  private remaining = 0;
  private unpacked = 0;
  private parts: Buffer[] = [];
  private ended = false;
  public readonly found = new Map<string, string>();

  public constructor(
    private readonly wanted: ReadonlySet<string>,
    private readonly maxFileBytes: number,
    private readonly maxUnpackedBytes: number,
  ) {}

  public done(): boolean {
    return this.ended || this.found.size === this.wanted.size;
  }

  public push(chunk: Buffer): void {
    this.unpacked += chunk.length;
    if (this.unpacked > this.maxUnpackedBytes) throw new PackageTarballError("oversized");
    this.pending = this.pending.length === 0 ? chunk : Buffer.concat([this.pending, chunk]);
    while (!this.done() && this.step());
  }

  private step(): boolean {
    return this.entry === undefined ? this.readHeader() : this.readBody(this.entry);
  }

  private readHeader(): boolean {
    if (this.pending.length < BLOCK) return false;
    const block = this.pending.subarray(0, BLOCK);
    this.pending = this.pending.subarray(BLOCK);
    if (block.every((byte) => byte === 0)) {
      this.ended = true;
      return false;
    }
    if (!checksumMatches(block)) throw new PackageTarballError("malformed");
    const size = headerNumber(block, 124, 12);
    const type = headerText(block, 156, 1);
    const name = headerText(block, 0, 100);
    const wanted = (type === "" || type === "0") && this.wanted.has(name) ? name : undefined;
    if (wanted !== undefined && size > this.maxFileBytes)
      throw new PackageTarballError("oversized");
    this.entry = { wanted, size };
    this.remaining = Math.ceil(size / BLOCK) * BLOCK;
    this.parts = [];
    return true;
  }

  private readBody(entry: Entry): boolean {
    const take = Math.min(this.remaining, this.pending.length);
    if (entry.wanted !== undefined && take > 0)
      this.parts.push(Buffer.from(this.pending.subarray(0, take)));
    this.pending = this.pending.subarray(take);
    this.remaining -= take;
    if (this.remaining > 0) return false;
    if (entry.wanted !== undefined)
      this.found.set(entry.wanted, Buffer.concat(this.parts).toString("utf8", 0, entry.size));
    this.entry = undefined;
    return true;
  }
}

/** The wanted files' text by archive name; a file the archive does not hold is absent. */
export async function readPackageTarball(
  path: string,
  wanted: readonly string[],
  maxFileBytes: number,
  maxUnpackedBytes: number = MAX_UNPACKED_BYTES,
): Promise<ReadonlyMap<string, string>> {
  const reader = new TarballReader(new Set(wanted), maxFileBytes, maxUnpackedBytes);
  const source = createReadStream(path);
  const archive = source.pipe(createGunzip());
  source.once("error", (error) => archive.destroy(error));
  try {
    for await (const chunk of archive) {
      reader.push(chunk as Buffer);
      if (reader.done()) return reader.found;
    }
  } catch (error) {
    if (error instanceof PackageTarballError) throw error;
    throw new PackageTarballError("malformed");
  } finally {
    source.destroy();
    archive.destroy();
  }
  // A complete archive ends with an empty block; without it something is missing.
  throw new PackageTarballError("truncated");
}
