import { once } from "node:events";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
} from "node:fs";
import { request as httpRequest } from "node:http";
import { connect, createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  registryEgressEnv,
  startRegistryEgressProxy,
  type RegistryEgressProxy,
} from "./registryEgress.js";
import { writeRegistryEgressUserconfig } from "./registryEgressUserconfig.js";
import type { inspectWindowsOwnerPrivateFiles } from "@oscharko-dev/keiko-security/windows-owner-private";

// Keiko's descriptor inspection, faked over the real objects: their identity comes from the file
// system, their descriptor from `descriptorFor` (a self-relative descriptor, as Windows returns it).
const USER_SID = "S-1-5-21-1-2-3-1001";
const FULL_CONTROL = 0x001f01ff;
const READ_EXECUTE = 0x001200a9;

function sidBytes(sid: string): Buffer {
  const [, , authority, ...subAuthorities] = sid.split("-").map(Number);
  const bytes = Buffer.alloc(8 + 4 * subAuthorities.length);
  bytes.set([1, subAuthorities.length, 0, 0, 0, 0, 0, authority ?? 0]);
  subAuthorities.forEach((value, index) => bytes.writeUInt32LE(value, 8 + 4 * index));
  return bytes;
}

function descriptor(grants: readonly (readonly [string, number])[]): Uint8Array {
  const aces = grants.map(([sid, mask]) => {
    const body = sidBytes(sid);
    const ace = Buffer.alloc(8 + body.length);
    ace.writeUInt16LE(ace.length, 2);
    ace.writeUInt32LE(mask, 4);
    body.copy(ace, 8);
    return ace;
  });
  const aceBytes = Buffer.concat(aces);
  const acl = Buffer.alloc(8);
  acl.writeUInt8(2, 0);
  acl.writeUInt16LE(8 + aceBytes.length, 2);
  acl.writeUInt16LE(aces.length, 4);
  const owner = sidBytes(USER_SID);
  const header = Buffer.alloc(20);
  header.writeUInt8(1, 0);
  header.writeUInt16LE(0x8004, 2);
  header.writeUInt32LE(20, 4);
  header.writeUInt32LE(20 + owner.length, 16);
  return new Uint8Array(Buffer.concat([header, owner, acl, aceBytes]));
}

const OWNER_PRIVATE = descriptor([
  [USER_SID, FULL_CONTROL],
  ["S-1-5-18", FULL_CONTROL],
  ["S-1-5-32-544", FULL_CONTROL],
]);
const READABLE_BY_OTHERS = descriptor([
  [USER_SID, FULL_CONTROL],
  ["S-1-5-11", READ_EXECUTE],
]);

function fakeInspection(
  descriptorFor: (path: string) => Uint8Array = () => OWNER_PRIVATE,
): typeof inspectWindowsOwnerPrivateFiles {
  return (paths) => ({
    principal: { userSid: USER_SID, tokenOwnerSid: USER_SID },
    files: paths.map((path) => {
      const stat = lstatSync(path, { bigint: true });
      return {
        kind: "facts",
        attributes: stat.isDirectory() ? 0x10 : 0x20,
        volumeSerial: stat.dev,
        fileIndex: stat.ino,
        links: 1,
        descriptor: descriptorFor(path),
      };
    }),
  });
}

const REGISTRY = "https://registry.npmjs.org/";
const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => {
      resolve();
    });
  });
}

async function listenLoopback(server: Server): Promise<number> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no TCP address");
  cleanups.push(() => closeServer(server));
  return address.port;
}

// Stands for any destination the install must never reach; it counts every connection that arrives.
async function recordingListener(): Promise<{ port: number; connections: () => number }> {
  let connections = 0;
  const server = createServer((socket) => {
    connections += 1;
    socket.destroy();
  });
  return { port: await listenLoopback(server), connections: () => connections };
}

// Stands for the registry, so an approved tunnel is proven end to end without leaving the machine.
async function echoUpstream(): Promise<number> {
  const server = createServer((socket) => {
    socket.pipe(socket);
  });
  return listenLoopback(server);
}

async function proxyWith(
  connectUpstream?: (host: string, port: number) => Socket,
): Promise<RegistryEgressProxy> {
  const proxy = await startRegistryEgressProxy({ registry: REGISTRY, connectUpstream });
  cleanups.push(() => proxy.close());
  return proxy;
}

// Sends a raw CONNECT and resolves with the status line the proxy answered and the open socket.
function basicCredential(proxy: RegistryEgressProxy): string {
  return `Basic ${Buffer.from(`keiko:${proxy.credential}`).toString("base64")}`;
}

function proxyAuthorization(proxy: RegistryEgressProxy): string {
  return `Proxy-Authorization: ${basicCredential(proxy)}\r\n`;
}

async function connectThrough(
  proxy: RegistryEgressProxy,
  authority: string,
  authorization: string = proxyAuthorization(proxy),
): Promise<{ status: string; socket: Socket }> {
  const socket = connect({ host: "127.0.0.1", port: Number(new URL(proxy.url).port) });
  cleanups.push(() => {
    socket.destroy();
    return Promise.resolve();
  });
  await once(socket, "connect");
  socket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n${authorization}\r\n`);
  const [chunk] = (await once(socket, "data")) as [Buffer];
  return { status: chunk.toString("latin1").split("\r\n")[0] ?? "", socket };
}

describe("startRegistryEgressProxy", () => {
  it("tunnels a CONNECT to the approved registry and relays both directions", async () => {
    const upstreamPort = await echoUpstream();
    const dialled: string[] = [];
    const proxy = await proxyWith((host, port) => {
      dialled.push(`${host}:${String(port)}`);
      return connect({ host: "127.0.0.1", port: upstreamPort });
    });

    const { status, socket } = await connectThrough(proxy, "registry.npmjs.org:443");
    expect(status).toBe("HTTP/1.1 200 Connection Established");
    socket.write("ping");
    const [echoed] = (await once(socket, "data")) as [Buffer];

    expect(echoed.toString()).toBe("ping");
    expect(dialled).toEqual(["registry.npmjs.org:443"]);
    expect(proxy.counts()).toEqual({ allowed: 1, refused: 0 });
  });

  it("forwards bytes a client pipelined behind its CONNECT", async () => {
    const upstreamPort = await echoUpstream();
    const proxy = await proxyWith(() => connect({ host: "127.0.0.1", port: upstreamPort }));
    const socket = connect({ host: "127.0.0.1", port: Number(new URL(proxy.url).port) });
    cleanups.push(() => {
      socket.destroy();
      return Promise.resolve();
    });
    await once(socket, "connect");
    let received = "";
    socket.on("data", (chunk: Buffer) => {
      received += chunk.toString("latin1");
    });

    // The first bytes of the tunnel travel in the same write as the request, as a client that
    // does not wait for the 200 sends its TLS ClientHello.
    socket.write(
      `CONNECT registry.npmjs.org:443 HTTP/1.1\r\nHost: registry.npmjs.org:443\r\n${proxyAuthorization(proxy)}\r\nping`,
    );

    await vi.waitFor(() => {
      expect(received).toBe("HTTP/1.1 200 Connection Established\r\n\r\nping");
    });
  });

  it("refuses a loopback destination without ever connecting to it", async () => {
    const listener = await recordingListener();
    const dialled: string[] = [];
    const proxy = await proxyWith((host, port) => {
      dialled.push(`${host}:${String(port)}`);
      return connect({ host, port });
    });

    const { status } = await connectThrough(proxy, `127.0.0.1:${String(listener.port)}`);

    expect(status).toBe("HTTP/1.1 403 Forbidden");
    expect(listener.connections()).toBe(0);
    expect(dialled).toEqual([]);
    expect(proxy.counts()).toEqual({ allowed: 0, refused: 1 });
  });

  it("refuses every other host, port and spelling of an address", async () => {
    const dialled: string[] = [];
    const proxy = await proxyWith((host, port) => {
      dialled.push(`${host}:${String(port)}`);
      return connect({ host, port });
    });
    const others = [
      "example.com:443",
      "registry.npmjs.org:80",
      "registry.npmjs.org.:443",
      "registry.npmjs.org",
      "104.16.0.35:443",
      "[::1]:443",
    ];

    for (const authority of others) {
      const { status } = await connectThrough(proxy, authority);
      expect(status, authority).toBe("HTTP/1.1 403 Forbidden");
    }

    expect(dialled).toEqual([]);
    expect(proxy.counts()).toEqual({ allowed: 0, refused: others.length });
  });

  it("accepts the registry host in any letter case, as DNS does", async () => {
    const upstreamPort = await echoUpstream();
    const proxy = await proxyWith(() => connect({ host: "127.0.0.1", port: upstreamPort }));

    const { status } = await connectThrough(proxy, "Registry.NPMJS.org:443");

    expect(status).toBe("HTTP/1.1 200 Connection Established");
  });

  it.each([
    { name: "the install's", authenticated: true },
    { name: "another process's", authenticated: false },
  ])("refuses $name plain-HTTP request without forwarding it", async ({ authenticated }) => {
    const listener = await recordingListener();
    const proxy = await proxyWith();

    const status = await new Promise<number | undefined>((resolve, reject) => {
      const request = httpRequest({
        host: "127.0.0.1",
        port: Number(new URL(proxy.url).port),
        method: "GET",
        path: `http://127.0.0.1:${String(listener.port)}/dependency.tgz`,
        headers: authenticated ? { "proxy-authorization": basicCredential(proxy) } : {},
      });
      request.once("response", (response) => {
        response.resume();
        resolve(response.statusCode);
      });
      request.once("error", reject);
      request.end();
    });

    expect(status).toBe(403);
    expect(listener.connections()).toBe(0);
    // Only the install's own request is the install's refused egress.
    expect(proxy.counts()).toEqual({ allowed: 0, refused: authenticated ? 1 : 0 });
    expect(proxy.unauthenticated()).toBe(authenticated ? 0 : 1);
  });

  it("answers 502 when the registry cannot be reached", async () => {
    // A port that was just released: nothing listens on it any more.
    const released = createServer();
    released.listen(0, "127.0.0.1");
    await once(released, "listening");
    const address = released.address();
    if (address === null || typeof address === "string") throw new Error("no TCP address");
    await closeServer(released);
    const proxy = await proxyWith(() => connect({ host: "127.0.0.1", port: address.port }));

    const { status } = await connectThrough(proxy, "registry.npmjs.org:443");

    expect(status).toBe("HTTP/1.1 502 Bad Gateway");
    expect(proxy.counts()).toEqual({ allowed: 1, refused: 0 });
  });

  // #4673 M-5: another process on loopback, a native run's shell among them, holds no credential.
  it("refuses a CONNECT without this install's credential, even to the approved registry", async () => {
    const dialled: string[] = [];
    const proxy = await proxyWith((host, port) => {
      dialled.push(`${host}:${String(port)}`);
      return connect({ host: "127.0.0.1", port: 9 });
    });
    const other = await proxyWith();
    for (const authorization of [
      "",
      "Proxy-Authorization: Basic \r\n",
      proxyAuthorization(other),
      proxyAuthorization(proxy).replace("Basic", "Bearer"),
    ]) {
      const { status } = await connectThrough(proxy, "registry.npmjs.org:443", authorization);
      expect(status).toBe("HTTP/1.1 403 Forbidden");
    }
    expect(dialled).toEqual([]);
    // Another process's request is refused but is not the install's egress (#4673).
    expect(proxy.counts()).toEqual({ allowed: 0, refused: 0 });
    expect(proxy.unauthenticated()).toBe(4);
  });

  it("keeps the install's tunnel and counts while another process is refused", async () => {
    const proxy = await proxyWith(() => connect({ host: "127.0.0.1", port: 9 }));
    await connectThrough(proxy, "registry.npmjs.org:443");
    const stranger = await connectThrough(proxy, "registry.npmjs.org:443", "");
    expect(stranger.status).toBe("HTTP/1.1 403 Forbidden");
    expect(proxy.counts()).toEqual({ allowed: 1, refused: 0 });
    expect(proxy.unauthenticated()).toBe(1);
  });

  it("hands npm its credential in an owner-only user configuration, never its environment", () => {
    const parent = mkdtempSync(join(tmpdir(), "keiko-egress-userconfig-"));
    cleanups.push(() => {
      rmSync(parent, { recursive: true, force: true });
      return Promise.resolve();
    });
    const proxy = { url: "http://127.0.0.1:4873", credential: "c".repeat(64) };
    const userconfig = writeRegistryEgressUserconfig(parent, proxy).path;
    expect(userconfig.startsWith(join(parent, ".keiko-npm-"))).toBe(true);
    expect(readFileSync(userconfig, "utf8")).toBe(
      `; keiko-owner-pid=${String(process.pid)}\n` +
        `proxy=http://keiko:${"c".repeat(64)}@127.0.0.1:4873/\n` +
        `https-proxy=http://keiko:${"c".repeat(64)}@127.0.0.1:4873/\n` +
        "noproxy=\ncafile=null\nca=null\nstrict-ssl=true\n",
    );
    if (process.platform !== "win32") {
      expect(statSync(userconfig).mode & 0o777).toBe(0o600);
      expect(statSync(dirname(userconfig)).mode & 0o777).toBe(0o700);
    }
    expect(JSON.stringify(registryEgressEnv(userconfig, REGISTRY))).not.toContain(proxy.credential);
  });

  // Windows ignores POSIX modes: the folder gets Keiko's owner-private DACL, inherited by the file,
  // before the credential exists, and a folder that cannot be protected is removed with no file.
  function userconfigParent(): string {
    const parent = mkdtempSync(join(tmpdir(), "keiko-egress-userconfig-win-"));
    cleanups.push(() => {
      rmSync(parent, { recursive: true, force: true });
      return Promise.resolve();
    });
    return parent;
  }

  it("protects the Windows user configuration folder before the credential is written", () => {
    const parent = userconfigParent();
    const proxy = { url: "http://127.0.0.1:4873", credential: "d".repeat(64) };
    const protectedDirectories: { directory: string; fileExisted: boolean }[] = [];
    const protectDirectory = vi.fn(
      (directory: string, options: { inheritToChildren?: boolean | undefined }) => {
        expect(options.inheritToChildren).toBe(true);
        protectedDirectories.push({
          directory,
          fileExisted: existsSync(join(directory, ".npmrc")),
        });
      },
    );
    const userconfig = writeRegistryEgressUserconfig(parent, proxy, {
      platform: "win32",
      protectDirectory,
      inspect: fakeInspection(),
    }).path;
    expect(protectedDirectories).toEqual([{ directory: dirname(userconfig), fileExisted: false }]);
    expect(readFileSync(userconfig, "utf8")).toContain(proxy.credential);
  });

  it("removes a Windows user configuration folder whose protection fails", () => {
    const parent = userconfigParent();
    const proxy = { url: "http://127.0.0.1:4873", credential: "e".repeat(64) };
    const refusal = new Error("icacls refused");
    expect(() =>
      writeRegistryEgressUserconfig(parent, proxy, {
        platform: "win32",
        protectDirectory: () => {
          throw refusal;
        },
      }),
    ).toThrow(refusal);
    expect(readdirSync(parent)).toEqual([]);
  });

  it("refuses to write the credential into a folder replaced by a link, and leaves it", () => {
    const parent = userconfigParent();
    const elsewhere = join(parent, "elsewhere");
    mkdirSync(elsewhere);
    let thrown: unknown;
    try {
      writeRegistryEgressUserconfig(
        parent,
        { url: "http://127.0.0.1:4873", credential: "a".repeat(64) },
        {
          platform: "win32",
          protectDirectory: (directory) => {
            rmSync(directory, { recursive: true });
            symlinkSync(elsewhere, directory, "dir");
          },
        },
      );
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(AggregateError);
    const [failure, cleanup] = (thrown as AggregateError).errors as [Error, Error];
    expect(failure.message).toBe("registry-egress-userconfig-folder-replaced");
    expect(cleanup.message).toBe("registry-egress-userconfig-folder-replaced");
    expect(readdirSync(elsewhere)).toEqual([]);
    const [link] = readdirSync(parent).filter((name) => name !== "elsewhere");
    expect(link).toMatch(/^\.keiko-npm-/u);
    expect(lstatSync(join(parent, link ?? "")).isSymbolicLink()).toBe(true);
  });

  it("refuses a folder replaced by another directory before the credential is written", () => {
    const parent = userconfigParent();
    expect(() =>
      writeRegistryEgressUserconfig(
        parent,
        { url: "http://127.0.0.1:4873", credential: "a".repeat(64) },
        {
          platform: "win32",
          protectDirectory: (directory) => {
            const other = `${directory}-other`;
            mkdirSync(other);
            rmSync(directory, { recursive: true });
            renameSync(other, directory);
          },
          inspect: fakeInspection(),
        },
      ),
    ).toThrow(AggregateError);
    const [folder] = readdirSync(parent);
    expect(folder).toBeDefined();
    expect(readdirSync(join(parent, folder ?? ""))).toEqual([]);
  });

  it("keeps the protection failure beside a removal that fails too", () => {
    const parent = userconfigParent();
    const refusal = new Error("icacls refused");
    const removal = new Error("folder locked");
    let thrown: unknown;
    try {
      writeRegistryEgressUserconfig(
        parent,
        { url: "http://127.0.0.1:4873", credential: "b".repeat(64) },
        {
          platform: "win32",
          protectDirectory: () => {
            throw refusal;
          },
          removeDirectory: () => {
            throw removal;
          },
        },
      );
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(AggregateError);
    expect((thrown as AggregateError).errors).toEqual([refusal, removal]);
  });

  it("refuses a Windows user configuration whose descriptor lets other accounts read it", () => {
    const parent = userconfigParent();
    expect(() =>
      writeRegistryEgressUserconfig(
        parent,
        { url: "http://127.0.0.1:4873", credential: "c".repeat(64) },
        {
          platform: "win32",
          protectDirectory: () => undefined,
          inspect: fakeInspection((path) =>
            path.endsWith(".npmrc") ? READABLE_BY_OTHERS : OWNER_PRIVATE,
          ),
        },
      ),
    ).toThrow("registry-egress-userconfig-custody-refused");
    expect(readdirSync(parent)).toEqual([]);
  });

  it("refuses a Windows user configuration whose inspected file is not the one written", () => {
    const parent = userconfigParent();
    const inspect = fakeInspection();
    expect(() =>
      writeRegistryEgressUserconfig(
        parent,
        { url: "http://127.0.0.1:4873", credential: "c".repeat(64) },
        {
          platform: "win32",
          protectDirectory: () => undefined,
          inspect: (paths, options) => {
            const inspection = inspect(paths, options);
            const [folder, file] = inspection.files;
            if (file?.kind !== "facts" || folder === undefined) return inspection;
            return { ...inspection, files: [folder, { ...file, fileIndex: file.fileIndex + 1n }] };
          },
        },
      ),
    ).toThrow("registry-egress-userconfig-custody-refused");
    expect(readdirSync(parent)).toEqual([]);
  });

  it("removes the user configuration after the install only while it is still that folder", () => {
    const parent = userconfigParent();
    const proxy = { url: "http://127.0.0.1:4873", credential: "a".repeat(64) };
    const kept = writeRegistryEgressUserconfig(parent, proxy, { platform: "linux" });
    kept.remove();
    expect(readdirSync(parent)).toEqual([]);

    const swapped = writeRegistryEgressUserconfig(parent, proxy, { platform: "linux" });
    const folder = dirname(swapped.path);
    const other = `${folder}-other`;
    mkdirSync(other);
    rmSync(folder, { recursive: true });
    renameSync(other, folder);
    expect(() => {
      swapped.remove();
    }).toThrow("registry-egress-userconfig-folder-replaced");
    expect(existsSync(folder)).toBe(true);
  });

  it("leaves a fresh folder whose identity cannot be read, holding no credential", () => {
    const parent = userconfigParent();
    const unreadable = new Error("identity unavailable");
    const removeDirectory = vi.fn();
    expect(() =>
      writeRegistryEgressUserconfig(
        parent,
        { url: "http://127.0.0.1:4873", credential: "a".repeat(64) },
        {
          platform: "linux",
          removeDirectory,
          identifyFolder: () => {
            throw unreadable;
          },
        },
      ),
    ).toThrow(unreadable);
    expect(removeDirectory).not.toHaveBeenCalled();
    const [folder] = readdirSync(parent);
    expect(readdirSync(join(parent, folder ?? ""))).toEqual([]);
  });

  it("leaves a POSIX user configuration to its owner-only modes", () => {
    const parent = userconfigParent();
    const protectDirectory = vi.fn();
    writeRegistryEgressUserconfig(
      parent,
      { url: "http://127.0.0.1:4873", credential: "f".repeat(64) },
      { platform: "linux", protectDirectory },
    );
    expect(protectDirectory).not.toHaveBeenCalled();
  });

  it("survives a client that resets while it is being refused", async () => {
    const proxy = await proxyWith();
    const port = Number(new URL(proxy.url).port);
    const socket = connect({ host: "127.0.0.1", port });
    await once(socket, "connect");
    socket.write("CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\n\r\n");
    socket.resetAndDestroy();
    await once(socket, "close");

    const { status } = await connectThrough(proxy, "example.com:443");

    expect(status).toBe("HTTP/1.1 403 Forbidden");
  });

  // A malformed request never reaches a CONNECT or request handler: the parser's clientError path
  // destroys that one socket and the proxy keeps serving (PR #3452 review).
  it("drops a malformed request and keeps serving", async () => {
    const proxy = await proxyWith();
    const socket = connect({ host: "127.0.0.1", port: Number(new URL(proxy.url).port) });
    cleanups.push(() => {
      socket.destroy();
      return Promise.resolve();
    });
    await once(socket, "connect");
    const closed = once(socket, "close");
    socket.write("\u0000\u0001 not an HTTP request\r\n\r\n");

    await expect(closed).resolves.toBeDefined();
    const { status } = await connectThrough(proxy, "example.com:443");
    expect(status).toBe("HTTP/1.1 403 Forbidden");
    expect(proxy.counts()).toEqual({ allowed: 0, refused: 1 });
  });

  // A server-level fault (a failed accept, EMFILE) must close this proxy and name the fault, never
  // surface as an uncaught exception in the process hosting it (PR #3452 review).
  it("closes itself and names a server-level fault instead of throwing", async () => {
    let server: import("node:http").Server | undefined;
    const proxy = await startRegistryEgressProxy({
      registry: REGISTRY,
      inspectServer: (listening) => {
        server = listening;
      },
    });
    cleanups.push(() => proxy.close());

    server?.emit("error", Object.assign(new Error("accept failed"), { code: "EMFILE" }));

    expect(proxy.fault()).toBe("EMFILE");
    await vi.waitFor(() => {
      expect(server?.listening).toBe(false);
    });
  });

  it("closes a live tunnel when the proxy closes", async () => {
    const upstreamPort = await echoUpstream();
    const proxy = await startRegistryEgressProxy({
      registry: REGISTRY,
      connectUpstream: () => connect({ host: "127.0.0.1", port: upstreamPort }),
    });
    const { socket } = await connectThrough(proxy, "registry.npmjs.org:443");
    const closed = once(socket, "close");

    await proxy.close();

    await expect(closed).resolves.toBeDefined();
  });

  it("refuses to start for a registry that is not a credential-free http or https URL", async () => {
    for (const registry of [
      "https://user:secret@registry.npmjs.org/",
      "http://user:secret@nexus.example.test/npm/",
      "ftp://registry.npmjs.org/",
      "file:///srv/registry/",
    ]) {
      await expect(startRegistryEgressProxy({ registry }), registry).rejects.toThrow(TypeError);
    }
  });
});

describe("registryEgressEnv", () => {
  it("routes every npm fetch through the proxy, bypasses nothing and refuses what it cannot see", () => {
    expect(registryEgressEnv("/work/.keiko-npm-x/.npmrc", REGISTRY, "/corp/ca.pem")).toEqual({
      NODE_USE_SYSTEM_CA: "1",
      npm_config_update_notifier: "false",
      NODE_EXTRA_CA_CERTS: "/corp/ca.pem",
      npm_config_userconfig: "/work/.keiko-npm-x/.npmrc",
      npm_config_noproxy: "",
      npm_config_allow_git: "none",
      npm_config_allow_remote: "none",
      npm_config_allow_file: "none",
      npm_config_allow_directory: "root",
      npm_config_registry: REGISTRY,
    });
  });

  it("keeps public addresses where a scope reads from the public registry", () => {
    expect(registryEgressEnv("/work/.npmrc", REGISTRY, undefined, true)).toMatchObject({
      npm_config_replace_registry_host: "never",
    });
  });
});
