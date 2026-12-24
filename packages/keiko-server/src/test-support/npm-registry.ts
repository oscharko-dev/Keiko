import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { gzipSync } from "node:zlib";
import type { ReleaseImpactCatalog, ReleaseImpactEntry } from "@oscharko-dev/keiko-contracts";

/** A small npm registry on the loopback interface, for tests that run the real npm. */

const BLOCK = 512;

function tarHeader(name: string, size: number, type = "0"): Buffer {
  const header = Buffer.alloc(BLOCK);
  header.write(name, 0, 100, "utf8");
  header.write("0000644\0", 100);
  header.write("0000000\0", 108);
  header.write("0000000\0", 116);
  header.write(`${size.toString(8).padStart(11, "0")}\0`, 124);
  header.write("00000000000\0", 136);
  header.write("        ", 148);
  header.write(type, 156);
  header.write("ustar\u000000", 257);
  const sum = header.reduce((total, byte) => total + byte, 0);
  header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
  return header;
}

export function tarball(files: Readonly<Record<string, string>>): Buffer {
  const parts: Buffer[] = [];
  for (const [name, text] of Object.entries(files)) {
    const body = Buffer.from(text, "utf8");
    parts.push(tarHeader(`package/${name}`, body.length), body);
    parts.push(Buffer.alloc((BLOCK - (body.length % BLOCK)) % BLOCK));
  }
  parts.push(Buffer.alloc(BLOCK * 2));
  return gzipSync(Buffer.concat(parts));
}

export function impactEntry(
  version: string,
  supportedFrom: string,
  patch: Partial<ReleaseImpactEntry> = {},
): ReleaseImpactEntry {
  return {
    id: `release-${version}`,
    packageName: "@oscharko-dev/keiko",
    packageVersion: version,
    distTag: "latest",
    registry: "https://registry.npmjs.org/",
    releaseTag: `v${version}`,
    releaseNoteCategory: "update-notes",
    releaseNotePriority: "normal",
    userVisibleChange: "observable",
    userVisibleSummary: `Release ${version}.`,
    affectedStateStores: [],
    stateImpact: [],
    userActionRequired: false,
    remediation: "no-action-required",
    supportedFrom: [supportedFrom],
    releaseNoteBullets: [`Improves ${version}.`],
    internalOnly: false,
    observableImpact: true,
    defaultPatchNotes: true,
    oneClickEligible: true,
    publishGates: [
      "version-consistency",
      "publish-manifests",
      "release-impact",
      "package-surface",
      "qi-supply-chain",
    ],
    review: {
      status: "reviewed",
      reviewer: "release-owner",
      reviewedAt: "2026-12-01",
      humanApproved: true,
      approvalReference: "github-pr-review:oscharko-dev/keiko#1#1",
      rationale: "Reviewed for the test.",
    },
    ...patch,
  };
}

export function impactCatalog(...entries: readonly ReleaseImpactEntry[]): ReleaseImpactCatalog {
  return { schemaVersion: 1, entries };
}

export interface PublishedPackage {
  readonly name: string;
  readonly version: string;
  readonly manifest?: Readonly<Record<string, unknown>> | undefined;
  readonly files: Readonly<Record<string, string>>;
}

interface Stored {
  readonly manifest: Readonly<Record<string, unknown>>;
  readonly integrity: string;
  bytes: Buffer;
}

function send(response: ServerResponse, status: number, body: string | Buffer): void {
  response.writeHead(status, {
    "content-length": Buffer.byteLength(body),
    "content-type": typeof body === "string" ? "application/json" : "application/octet-stream",
  });
  response.end(body);
}

/** The package and version an archive path names, `<name>/-/<version>.tgz`. */
function archiveOf(path: string): { name: string; version: string } | undefined {
  const at = path.lastIndexOf("/-/");
  if (at < 1 || !path.endsWith(".tgz")) return undefined;
  const version = path.slice(at + 3, -".tgz".length);
  return version === "" ? undefined : { name: path.slice(0, at), version };
}

export class TestRegistry {
  public readonly requests: { readonly path: string; readonly authorized: boolean }[] = [];
  private readonly packages = new Map<string, Map<string, Stored>>();
  private readonly server: Server = createServer((request, response) => {
    this.handle(request, response);
  });
  private token: string | undefined;
  private onStall: (() => void) | undefined;

  public get url(): string {
    return `http://127.0.0.1:${String((this.server.address() as AddressInfo).port)}/`;
  }

  public async start(): Promise<this> {
    await new Promise<void>((resolveListen) => {
      this.server.listen(0, "127.0.0.1", resolveListen);
    });
    return this;
  }

  public close(): Promise<void> {
    return new Promise((resolveClose) => {
      this.server.closeAllConnections();
      this.server.close(() => {
        resolveClose();
      });
    });
  }

  public publish({ name, version, manifest, files }: PublishedPackage): void {
    const full = { name, version, ...manifest };
    const bytes = tarball({ "package.json": JSON.stringify(full), ...files });
    const versions = this.packages.get(name) ?? new Map<string, Stored>();
    versions.set(version, {
      manifest: full,
      bytes,
      integrity: `sha512-${createHash("sha512").update(bytes).digest("base64")}`,
    });
    this.packages.set(name, versions);
  }

  /** Serves other bytes than the published checksum names. */
  public corrupt(name: string, version: string): void {
    const stored = this.packages.get(name)?.get(version);
    if (stored !== undefined) stored.bytes = tarball({ "package.json": "{}" });
  }

  public requireToken(token: string): void {
    this.token = token;
  }

  /**
   * Begins every archive and never finishes it, like a stalled gateway. Resolves with the first one.
   */
  public stallArchives(): Promise<void> {
    return new Promise((resolveStall) => {
      this.onStall = resolveStall;
    });
  }

  public resumeArchives(): void {
    this.onStall = undefined;
  }

  private handle(request: IncomingMessage, response: ServerResponse): void {
    const path = decodeURIComponent(request.url ?? "/").slice(1);
    const authorized =
      this.token === undefined || request.headers.authorization === `Bearer ${this.token}`;
    this.requests.push({ path, authorized });
    const archive = archiveOf(path);
    if (!authorized) send(response, 401, "{}");
    else if (archive === undefined) this.sendMetadata(response, path);
    else this.sendArchive(response, this.packages.get(archive.name)?.get(archive.version));
  }

  private sendArchive(response: ServerResponse, stored: Stored | undefined): void {
    if (stored === undefined) {
      send(response, 404, "{}");
    } else if (this.onStall === undefined) {
      send(response, 200, stored.bytes);
    } else {
      response.writeHead(200, { "content-length": stored.bytes.length });
      response.write(stored.bytes.subarray(0, 64), this.onStall);
    }
  }

  private sendMetadata(response: ServerResponse, path: string): void {
    const name = path.replace(/\/latest$/u, "");
    const versions = this.packages.get(name);
    if (versions === undefined) send(response, 404, "{}");
    else if (path.endsWith("/latest"))
      send(response, 200, JSON.stringify([...versions.values()].at(-1)?.manifest));
    else send(response, 200, this.packument(name, versions));
  }

  private packument(name: string, versions: ReadonlyMap<string, Stored>): string {
    const dist = (version: string, integrity: string): object => ({
      integrity,
      tarball: `${this.url}${name}/-/${version}.tgz`,
    });
    return JSON.stringify({
      name,
      "dist-tags": { latest: [...versions.keys()].at(-1) },
      versions: Object.fromEntries(
        [...versions].map(([version, stored]) => [
          version,
          { ...stored.manifest, dist: dist(version, stored.integrity) },
        ]),
      ),
    });
  }
}

export function startTestRegistry(): Promise<TestRegistry> {
  return new TestRegistry().start();
}
