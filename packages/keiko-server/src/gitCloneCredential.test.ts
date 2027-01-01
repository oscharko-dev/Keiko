import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rootCertificates } from "node:tls";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { UiHandlerDeps } from "./deps.js";
import type { ServerDiagnosticRecord } from "./diagnostics-log.js";

const keikoGit = vi.hoisted(() => ({ cloneRunner: vi.fn() }));
vi.mock("@oscharko-dev/keiko-git", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@oscharko-dev/keiko-git")>();
  return {
    ...actual,
    createGitConnectorCloneRunner: (
      ...args: Parameters<typeof actual.createGitConnectorCloneRunner>
    ): ReturnType<typeof actual.createGitConnectorCloneRunner> => {
      keikoGit.cloneRunner(...args);
      return actual.createGitConnectorCloneRunner(...args);
    },
  };
});

// The authorities `NODE_EXTRA_CA_CERTS` adds are read once at process start, so a test stands in for
// them here; everything else is the gateway's own code.
const addedCa = vi.hoisted(() => ({ pem: undefined as string | undefined }));
vi.mock("@oscharko-dev/keiko-model-gateway/internal/http", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@oscharko-dev/keiko-model-gateway/internal/http")>();
  return {
    ...actual,
    gatewayTrustsAddedCaCertificates: (path?: string): boolean =>
      addedCa.pem !== undefined || actual.gatewayTrustsAddedCaCertificates(path),
    gatewayTrustedCaCertificates: (path?: string): readonly string[] => [
      ...actual.gatewayTrustedCaCertificates(path),
      ...(addedCa.pem === undefined ? [] : [addedCa.pem]),
    ],
  };
});

const inspection = vi.hoisted(() => ({ inspect: vi.fn() }));
vi.mock("./github/workspaceBinding.js", () => ({
  inspectGitHubWorkspaceRemote: inspection.inspect,
}));

const { gitConnectorTransport, planCloneCredential } = await import("./gitCloneCredential.js");

const SCOPE = { signal: new AbortController().signal, correlationId: "corr-clone-cred-1" };

function depsWith(
  connections: Partial<NonNullable<UiHandlerDeps["githubConnections"]>>,
): UiHandlerDeps {
  return { githubConnections: connections } as unknown as UiHandlerDeps;
}

describe("clone credential plan", () => {
  it("keeps the machine's Git credentials for a host that is not GitHub", () => {
    inspection.inspect.mockReturnValue({ kind: "unbound", reason: "no-pod" });
    expect(planCloneCredential(depsWith({}), "https://git.corp.test/team/app.git", SCOPE)).toEqual({
      kind: "machine",
      githubCredentialWebUrls: [],
      connectionHost: false,
    });
  });

  it("never lets a connection's own host fall back to the machine's helpers", () => {
    inspection.inspect.mockReturnValue({ kind: "unbound", reason: "not-in-scope" });
    const plan = planCloneCredential(
      depsWith({ listNativeSyncWebUrls: () => ["https://ghe.corp.test"] }),
      "https://ghe.corp.test/team/app.git",
      SCOPE,
    );
    expect(plan).toEqual({
      kind: "machine",
      githubCredentialWebUrls: ["https://ghe.corp.test"],
      connectionHost: true,
    });
  });

  it("fails closed when the connection metadata cannot be read", () => {
    inspection.inspect.mockReturnValue({ kind: "unbound", reason: "no-pod" });
    const plan = planCloneCredential(
      depsWith({ listNativeSyncWebUrls: () => undefined }),
      "https://github.com/acme/app.git",
      SCOPE,
    );
    expect(plan).toMatchObject({ kind: "machine", githubCredentialWebUrls: null });
  });

  it("binds a Pod repository to the connection's one-use channel and its exact address", () => {
    const wrapSpawn = vi.fn();
    const prepareFetchCredential = vi.fn(() => ({
      configArgs: ["-c", "credential.helper="],
      wrapSpawn,
    }));
    inspection.inspect.mockReturnValue({
      kind: "bound",
      binding: {
        repository: { owner: "acme", name: "app" },
        endpoints: { webUrl: "https://github.com" },
        current: () => true,
      },
    });
    const plan = planCloneCredential(
      depsWith({ prepareFetchCredential }),
      "git@github.com:acme/app",
      SCOPE,
    );
    expect(plan).toMatchObject({
      kind: "connection",
      repositoryUrl: "https://github.com/acme/app.git",
    });
    expect(prepareFetchCredential).toHaveBeenCalledOnce();
    // The files are checked out by a second runner that never holds the credential channel.
    const aFunction: unknown = expect.any(Function);
    expect(plan).toMatchObject({ checkoutRunner: aFunction });
    // The credential never appears in the plan: only the channel's wrapper holds it.
    expect(JSON.stringify(plan)).not.toMatch(/token|password/iu);
  });

  it("refuses when the connection's credential channel is unavailable", () => {
    inspection.inspect.mockReturnValue({
      kind: "bound",
      binding: {
        repository: { owner: "acme", name: "app" },
        endpoints: { webUrl: "https://github.com" },
        current: () => true,
      },
    });
    expect(planCloneCredential(depsWith({}), "https://github.com/acme/app.git", SCOPE)).toEqual({
      kind: "unavailable",
    });
  });
});

const EXTRA_CERTIFICATE = `-----BEGIN CERTIFICATE-----
MIIDJTCCAg2gAwIBAgIUQnB9dVzMdmk9GN7vzKBh+XoKWmAwDQYJKoZIhvcNAQEL
BQAwFDESMBAGA1UEAwwJbG9jYWxob3N0MB4XDTI2MDYxMDA3MDcyOFoXDTM2MDYw
NzA3MDcyOFowFDESMBAGA1UEAwwJbG9jYWxob3N0MIIBIjANBgkqhkiG9w0BAQEF
AAOCAQ8AMIIBCgKCAQEAwE91GF/iBaYWjkRqbE/gTtSl0juf264CjXM/gdN8UnQ3
Rg3VtoEuT7CBGlmlH1ehTdqVtKsRt6aZupq9/CjLi3DOuVVrxNMAAUbRIhHibV8J
9sIwWB4fgbs4v4LTwPUtba1poa/Wp4zUE+6uaBl8rCAQoCVyEEzF/oYRGaUEphCR
+oA3zKbcfkoG8Lzvmp8dZX1qEEe1hhFSI3g1+xFiTEQrQbN3mAwTWM2oimSEfR8e
iyAr5FM0CsjF63YLC0YJUhc/LIdS0jNdMXGTSCdpuczOaXiALGVDAGbSPKMzR4JM
MRb+IglEpZ7D1lmf4Ar51xPu3+JBEhrqnDVhs/n0DQIDAQABo28wbTAdBgNVHQ4E
FgQUDt8KAqo9QmIwDk0IQLIGvlKb6VQwHwYDVR0jBBgwFoAUDt8KAqo9QmIwDk0I
QLIGvlKb6VQwDwYDVR0TAQH/BAUwAwEB/zAaBgNVHREEEzARgglsb2NhbGhvc3SH
BH8AAAEwDQYJKoZIhvcNAQELBQADggEBAG1fWollkC0ODYylqMgMShV+Qsbj9U17
p42V/zYN+L2VNCo7PKtrMGDct5kaNsWI12RNr8smRR3VqIu/m86JIRMhxEcF4f3W
C7p7AxSxggt5CZSbmX+5HvHiHx2Pzb9ScjTSHTGA+usfKeYbDRPNRusj2LF/Y9bc
u1410r8a2yaMCxpWtWSvJ5jglXQa+A2E3XfFIkwTSGWdaeHXsfQ1Z6X33IKX0DX4
zd4z7t+If2ThZ1V2mP4iHOUXyxhrjO8jck5v4ibwDkhpZqHZxXJnOlqR+p4Y/x0J
7HO5cknmZC8MPbbwJajgLRm6+jUqvTjvOP9ZUhmet11ff/YHNctzZkE=
-----END CERTIFICATE-----`;

describe("governed transport for the connected clone", () => {
  const folders: string[] = [];
  afterEach(() => {
    for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
  });

  function scratch(): string {
    const folder = mkdtempSync(join(tmpdir(), "keiko-git-transport-"));
    folders.push(folder);
    return folder;
  }

  function egressDeps(egress: object | undefined, stateDir: string): UiHandlerDeps {
    return {
      egress,
      env: { KEIKO_STATE_DIR: stateDir },
    } as unknown as UiHandlerDeps;
  }

  const TARGET = "https://git.corp.example";

  it("returns nothing without a governed proxy or CA", () => {
    expect(gitConnectorTransport(egressDeps(undefined, scratch()), TARGET)).toBeUndefined();
    expect(gitConnectorTransport(egressDeps({}, scratch()), TARGET)).toBeUndefined();
  });

  // Git leaves exactly as Keiko's own requests to that host do. curl reads a rule list differently
  // (no port, no `*.domain`, trailing dots ignored, `[*]` stripped to "every host"), so Git is told
  // the outcome for its one target and never the rules.
  it.each([
    ["internal.test", TARGET, "proxy"],
    ["corp.example", TARGET, "direct"],
    ["*.corp.example", TARGET, "direct"],
    [".CORP.example:0443", TARGET, "direct"],
    [".corp.example:8443", TARGET, "proxy"],
    ["corp.example:443", TARGET, "proxy"],
    ["git.corp.example:443", `${TARGET}/github`, "direct"],
    ["*", TARGET, "direct"],
    ["*:443", TARGET, "proxy"],
    ["[*]", TARGET, "proxy"],
    ["*.corp.example.", TARGET, "proxy"],
    ["[*.corp.example]:443", TARGET, "proxy"],
    ["*.:443", "https://git.corp.example.", "proxy"],
    ["10.0.0.0/8:443", "https://10.0.0.1", "direct"],
    ["[.1]:443", "https://10.0.0.1", "proxy"],
    ["[0:0:0:0:0:0:0:1]:8443", "https://[::1]:8443", "direct"],
    ["fd00::/8", "https://[fd00::5]", "direct"],
  ] as const)("with the rule %s Git reaches %s by the way: %s", (rule, target, way) => {
    const httpsProxy = "http://proxy.corp.test:3128";
    const transport = gitConnectorTransport(
      egressDeps({ httpsProxy, noProxy: [rule] }, scratch()),
      target,
    );
    expect(transport).toEqual(way === "direct" ? { direct: true } : { httpsProxy });
  });

  // #4659 review: the gateway sends an HTTPS target through the HTTP proxy when only that one is
  // configured; Git went direct, past the corporate proxy.
  it("sends Git through the HTTP proxy when no HTTPS proxy is configured, as the gateway does", () => {
    const transport = gitConnectorTransport(
      egressDeps({ httpProxy: "http://proxy.corp.test:3128" }, scratch()),
      TARGET,
    );
    expect(transport).toEqual({ httpsProxy: "http://proxy.corp.test:3128" });
    expect(
      gitConnectorTransport(
        egressDeps(
          { httpProxy: "http://plain.corp.test:3128", httpsProxy: "http://tls.corp.test:3129" },
          scratch(),
        ),
        TARGET,
      ),
    ).toEqual({ httpsProxy: "http://tls.corp.test:3129" });
  });

  // #4659 review: a company CA only in NODE_EXTRA_CA_CERTS was trusted by the API and not by Git.
  it("hands Git the authorities NODE_EXTRA_CA_CERTS added when no bundle is configured", () => {
    addedCa.pem = EXTRA_CERTIFICATE.trim();
    try {
      const state = scratch();
      const transport = gitConnectorTransport(egressDeps({}, state), TARGET);
      const written = transport?.caBundlePath;
      if (written === undefined) throw new Error("no CA file was written");
      expect(written.startsWith(state)).toBe(true);
      expect(readFileSync(written, "utf8")).toContain(EXTRA_CERTIFICATE.trim());
    } finally {
      addedCa.pem = undefined;
    }
  });

  it("hands Git ONE combined file of Node's roots plus the extra CA, private and reused", () => {
    const state = scratch();
    const bundle = join(scratch(), "corp.pem");
    writeFileSync(bundle, EXTRA_CERTIFICATE, "utf8");
    const deps = egressDeps({ caBundlePath: bundle }, state);
    const first = gitConnectorTransport(deps, TARGET);
    const second = gitConnectorTransport(deps, TARGET);
    const written = first?.caBundlePath;
    if (written === undefined) throw new Error("no CA file was written");
    expect(written).not.toBe(bundle);
    expect(written.startsWith(state)).toBe(true);
    expect(second?.caBundlePath).toBe(written);
    const content = readFileSync(written, "utf8");
    expect(content).toContain(EXTRA_CERTIFICATE.trim());
    expect(content).toContain((rootCertificates[0] ?? "missing").trim());
    expect(readdirSync(join(state, "git-trust"))).toEqual([written.split(/[\\/]/u).pop()]);
    if (process.platform !== "win32") expect(statSync(written).mode & 0o777).toBe(0o600);
  });

  it("fails closed with an unusable path when the combined file cannot be written, and says why", () => {
    const state = scratch();
    const bundle = join(scratch(), "corp.pem");
    writeFileSync(bundle, EXTRA_CERTIFICATE, "utf8");
    writeFileSync(join(state, "git-trust"), "occupied", "utf8");
    const records: ServerDiagnosticRecord[] = [];
    const deps = {
      ...egressDeps({ caBundlePath: bundle }, state),
      diagnostics: { record: (record: ServerDiagnosticRecord): number => records.push(record) },
    };
    expect(gitConnectorTransport(deps, TARGET, "clone-correlation")).toEqual({ caBundlePath: "" });
    expect(records).toEqual([
      expect.objectContaining({
        correlationId: "clone-correlation",
        operation: "git.transport.ca-bundle",
        source: "git-clone-credential",
      }),
    ]);
    // Body-free: neither the state folder nor the bundle's path reaches the record.
    expect(JSON.stringify(records)).not.toContain(state);
    expect(JSON.stringify(records)).not.toContain(bundle);
  });

  it.each([
    ["the proxy", "other.example", { httpsProxy: "http://proxy.corp.test:3128" }],
    ["the direct way to a host it exempts", "github.com:443", { direct: true }],
  ] as const)("gives the Pod clone runner %s", (_, rule, expected) => {
    inspection.inspect.mockReturnValue({
      kind: "bound",
      binding: {
        repository: { owner: "acme", name: "app" },
        endpoints: { webUrl: "https://github.com" },
        current: () => true,
      },
    });
    keikoGit.cloneRunner.mockClear();
    const deps = {
      egress: { httpsProxy: "http://proxy.corp.test:3128", noProxy: [rule] },
      env: { KEIKO_STATE_DIR: scratch() },
      githubConnections: {
        prepareFetchCredential: () => ({ configArgs: [], wrapSpawn: vi.fn() }),
      },
    } as unknown as UiHandlerDeps;
    const plan = planCloneCredential(deps, "https://github.com/acme/app.git", SCOPE);
    if (plan.kind !== "connection") throw new Error("expected a connection plan");
    plan.runner((runner) => runner);
    expect(keikoGit.cloneRunner).toHaveBeenCalledOnce();
    expect(keikoGit.cloneRunner.mock.calls[0]?.[2]).toEqual(expected);
  });
});
