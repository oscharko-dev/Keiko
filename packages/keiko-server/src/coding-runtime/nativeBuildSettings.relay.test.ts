import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { ServerLogEvent, ServerLogSink } from "@oscharko-dev/keiko-activity-log";

import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../../tests/support/activity-log-proof.js";
import {
  createRepositoryCredentialRelay,
  repositoryRelayBaseUrl,
  type RepositoryCredentialRelay,
  type RepositoryRelayTarget,
} from "../repository-relay/repositoryCredentialRelay.js";
import { readPackageSourceFile } from "../repository-relay/packageSourceFiles.js";
import {
  prepareNativeBuildSettings,
  type NativeBuildSettingsResult,
} from "./nativeBuildSettings.js";
import { OPENCODE_NATIVE_NPM_RELAY_ENV } from "./opencodeNativePolicyPlugin.js";

// #4522: the run's build settings carry capabilities of Keiko's repository credential relay, never
// the person's repository credentials.
const ORIGIN = "http://127.0.0.1:41999";
const MAVEN_PASSWORD = "maven-login-PLANTED-9f3";
const NPM_TOKEN = "npm-token-PLANTED-77a";
const SECRET_FORMS = [MAVEN_PASSWORD, NPM_TOKEN].flatMap((secret) => [
  secret,
  Buffer.from(secret).toString("base64"),
  Buffer.from(`corp-user:${secret}`).toString("base64"),
]);

const MAVEN_SETTINGS = `<?xml version="1.0"?>
<settings>
  <servers>
    <server><id>corp</id><username>corp-user</username><password>${MAVEN_PASSWORD}</password></server>
    <server><id>plugins</id><username>corp-user</username><password>${MAVEN_PASSWORD}</password></server>
  </servers>
  <mirrors>
    <mirror><id>corp</id><mirrorOf>*</mirrorOf><url>https://nexus.corp.example/repository/group/</url></mirror>
  </mirrors>
  <proxies>
    <proxy><id>p</id><active>true</active><host>proxy.corp.example</host><port>3128</port><nonProxyHosts>*.corp.example</nonProxyHosts></proxy>
    <proxy><id>q</id><active>false</active><host>proxy2.corp.example</host><port>3128</port></proxy>
  </proxies>
  <profiles>
    <profile>
      <id>build</id>
      <repositories><repository><id>plugins</id><url>https://nexus.corp.example/repository/libs/</url></repository></repositories>
      <pluginRepositories><pluginRepository><id>plugins</id><url>https://nexus.corp.example/repository/libs/</url></pluginRepository></pluginRepositories>
    </profile>
  </profiles>
  <activeProfiles><activeProfile>build</activeProfile></activeProfiles>
</settings>
`;

const NPMRC = `registry=https://npm.corp.example/registry/
@corp:registry=https://npm.corp.example/scoped/
//npm.corp.example/registry/:_authToken=${NPM_TOKEN}
//npm.corp.example/scoped/:_authToken=${NPM_TOKEN}
audit=true
strict-ssl=true
`;

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function temp(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-relay-binding-")));
  roots.push(root);
  return root;
}

function person(files: {
  readonly maven?: string;
  readonly npm?: string;
  readonly security?: string;
}): string {
  const home = join(temp(), "person");
  mkdirSync(join(home, ".m2"), { recursive: true });
  if (files.maven !== undefined) writeFileSync(join(home, ".m2", "settings.xml"), files.maven);
  if (files.security !== undefined)
    writeFileSync(join(home, ".m2", "settings-security.xml"), files.security);
  if (files.npm !== undefined) writeFileSync(join(home, ".npmrc"), files.npm);
  return home;
}

interface Run {
  readonly relay: RepositoryCredentialRelay;
  readonly relayLines: ServerLogEvent[];
  readonly lines: ServerLogEvent[];
  readonly stateRoot: string;
  readonly result: ReturnType<typeof prepareNativeBuildSettings>;
  readonly settings: () => string;
  readonly npmConfig: () => string;
}

function prepare(
  realHome: string,
  options: {
    readonly mode?: string;
    readonly env?: Record<string, string | undefined>;
    readonly relay?: boolean;
    readonly noProxy?: string;
    readonly inheritedRegistry?: boolean;
    readonly signal?: AbortSignal;
    readonly systemFiles?: Readonly<Record<string, string>>;
    readonly onRead?: (path: string) => void;
    readonly platform?: NodeJS.Platform;
  } = {},
): Run {
  const stateRoot = join(temp(), "run");
  mkdirSync(stateRoot, { recursive: true });
  const lines: ServerLogEvent[] = [];
  const relayLines: ServerLogEvent[] = [];
  const sink: ServerLogSink = {
    write: (event) => {
      lines.push(event);
    },
  };
  const relay = createRepositoryCredentialRelay({
    activityLog: () => ({
      write: (event): void => {
        relayLines.push(event);
      },
    }),
  });
  const result = prepareNativeBuildSettings({
    runId: "run-relay-1",
    mode: options.mode ?? "supervised-coding",
    realHome,
    stateRoot,
    ...(options.relay === false
      ? {}
      : { repositoryRelay: { relay, origin: ORIGIN, env: options.env ?? {} } }),
    inheritedNoProxy: options.noProxy,
    inheritedNpmRegistry: options.inheritedRegistry,
    signal: options.signal,
    activityLog: sink,
    // Hermetic: the person's own files are read from the fixture home; the administrator's and the
    // system's (npm's global config, /etc/pip.conf, /etc/uv/uv.toml) only from the fixture table.
    packageSourceRead: (path) => {
      options.onRead?.(path);
      if (options.platform === "win32") return options.systemFiles?.[path];
      return path.startsWith(realHome) ? readPackageSourceFile(path) : options.systemFiles?.[path];
    },
    platform: options.platform ?? "linux",
    execPath:
      options.platform === "win32"
        ? "C:\\Program Files\\nodejs\\node.exe"
        : "/opt/keiko-test-node/bin/node",
  });
  return {
    relay,
    relayLines,
    lines,
    stateRoot,
    result,
    settings: () => readFileSync(join(stateRoot, "home", ".m2", "settings.xml"), "utf8"),
    npmConfig: () => readFileSync(result.env.NPM_CONFIG_USERCONFIG ?? "", "utf8"),
  };
}

function everyFileText(root: string): string {
  const texts: string[] = [];
  const visit = (directory: string): void => {
    for (const entry of readdirSync(directory)) {
      const path = join(directory, entry);
      if (statSync(path).isDirectory()) visit(path);
      else texts.push(readFileSync(path, "utf8"));
    }
  };
  visit(root);
  return texts.join("\n");
}

function relayIdsOf(text: string): string[] {
  return [...text.matchAll(/\/api\/coding-sidecar\/repository\/([A-Za-z0-9_-]+)\//gu)].map(
    (match) => match[1] ?? "",
  );
}

describe("the run's Maven settings with the repository relay (#4522)", () => {
  it("puts every mirror, repository and plugin repository on the relay with a capability", () => {
    const run = prepare(person({ maven: MAVEN_SETTINGS }));
    const settings = run.settings();
    expect(settings).not.toContain("nexus.corp.example/repository");
    const ids = [...new Set(relayIdsOf(settings))];
    // One binding per repository id: the mirror, and the repository and plugin repository that share one.
    expect(ids).toHaveLength(2);
    expect(
      settings.match(/<url>http:\/\/127\.0\.0\.1:41999\/api\/coding-sidecar\/repository\//gu),
    ).toHaveLength(3);
    expect(settings).toContain("<mirrorOf>*</mirrorOf>");
    expect(run.result.relay).toMatchObject({ mavenBoundCount: 2, npmBoundCount: 0, refusals: [] });
  });

  it("adds a server per id whose password is the capability, never the person's password", () => {
    const run = prepare(person({ maven: MAVEN_SETTINGS }));
    const settings = run.settings();
    const servers = [
      ...settings.matchAll(
        /<server><id>([^<]+)<\/id><username>([^<]+)<\/username><password>([^<]+)<\/password><\/server>/gu,
      ),
    ];
    expect(servers.map((match) => match[1]).sort()).toEqual(["corp", "plugins"]);
    // The `<password>` of a relayed server is the run's capability, never the person's password.
    for (const [, , username, capability] of servers) {
      expect(username).toBe("keiko-relay");
      expect(capability).not.toBe(MAVEN_PASSWORD);
      const ids = relayIdsOf(settings);
      expect(ids.some((id) => run.relay.authenticate(id, capability) !== undefined)).toBe(true);
    }
  });

  it("goes online below Full access and keeps the read-only cache chained", () => {
    const home = person({ maven: MAVEN_SETTINGS });
    const run = prepare(home, { mode: "governed-assist" });
    expect(run.settings()).toContain("<offline>false</offline>");
    const cached = prepare(home, { mode: "supervised-coding" });
    expect(cached.settings()).toContain("<offline>false</offline>");
    expect(run.result.javaProperties["aether.transport.http.preemptiveAuth"]).toBe("true");
    expect(run.result.javaProperties["aether.connector.http.preemptiveAuth"]).toBe("true");
  });

  it("keeps the read-only cache tail where it applies today", () => {
    const realHome = person({ maven: MAVEN_SETTINGS });
    const stateRoot = join(temp(), "run");
    mkdirSync(stateRoot, { recursive: true });
    const cache = join(realHome, ".m2", "repository");
    const result = prepareNativeBuildSettings({
      runId: "run-relay-2",
      mode: "supervised-coding",
      realHome,
      stateRoot,
      readOnlyMavenRepository: cache,
      repositoryRelay: {
        relay: createRepositoryCredentialRelay({ activityLog: () => undefined }),
        origin: ORIGIN,
        env: {},
      },
      activityLog: { write: () => undefined },
    });
    expect(result.javaProperties["maven.repo.local.tail"]).toBe(cache);
    // #4530: Maven reaches an IPv4 relay origin only on the JVM's IPv4 stack on macOS 15.
    expect(result.javaProperties["java.net.preferIPv4Stack"]).toBe("true");
  });

  it("keeps the JVM's default stack when the relay is on the IPv6 loopback", () => {
    const realHome = person({ maven: MAVEN_SETTINGS });
    const stateRoot = join(temp(), "run");
    mkdirSync(stateRoot, { recursive: true });
    const result = prepareNativeBuildSettings({
      runId: "run-relay-ipv6",
      mode: "supervised-coding",
      realHome,
      stateRoot,
      repositoryRelay: {
        relay: createRepositoryCredentialRelay({ activityLog: () => undefined }),
        origin: "http://[::1]:41999",
        env: {},
      },
      activityLog: { write: () => undefined },
    });
    expect(result.javaProperties).not.toHaveProperty("java.net.preferIPv4Stack");
  });

  it("exempts loopback from every proxy, extending an existing list", () => {
    const settings = prepare(person({ maven: MAVEN_SETTINGS })).settings();
    expect(settings).toContain("<nonProxyHosts>*.corp.example|127.0.0.1|localhost</nonProxyHosts>");
    expect(settings).toContain("<nonProxyHosts>127.0.0.1|localhost</nonProxyHosts>");
  });

  it("sends loopback around the proxy for the run's tools, keeping the inherited list", () => {
    const run = prepare(person({ maven: MAVEN_SETTINGS }), { noProxy: "internal.example" });
    expect(run.result.env.NO_PROXY).toBe("internal.example,127.0.0.1,localhost");
    expect(run.result.env.no_proxy).toBe("internal.example,127.0.0.1,localhost");
  });

  it("writes no resolved secret into any file of the run", () => {
    const run = prepare(person({ maven: MAVEN_SETTINGS, npm: NPMRC }));
    const text = everyFileText(run.stateRoot);
    for (const form of SECRET_FORMS) expect(text).not.toContain(form);
    expect(JSON.stringify(run.result)).not.toContain(MAVEN_PASSWORD);
    expect(JSON.stringify(run.lines)).not.toContain(MAVEN_PASSWORD);
    expect(JSON.stringify(run.relayLines)).not.toContain(MAVEN_PASSWORD);
  });

  it("resolves an environment placeholder in the login, never in a repository URL", () => {
    const login = `<settings><servers><server><id>env</id><username>u</username><password>\${env.REPO_PW}</password></server></servers>
<mirrors><mirror><id>env</id><mirrorOf>*</mirrorOf><url>https://nexus.corp.example/group/</url></mirror></mirrors></settings>`;
    const run = prepare(person({ maven: login }), { env: { REPO_PW: "env-password-PLANTED" } });
    expect(run.settings()).toContain("/api/coding-sidecar/repository/");
    expect(run.settings()).not.toContain("env-password-PLANTED");
    expect(run.result.relay?.mavenBoundCount).toBe(1);
    const interpolated = `<settings><mirrors><mirror><id>env</id><mirrorOf>*</mirrorOf><url>\${env.REPO_URL}</url></mirror></mirrors></settings>`;
    const refused = prepare(person({ maven: interpolated }), {
      env: { REPO_URL: "https://nexus.corp.example/group/" },
    });
    expect(refused.result.relay).toEqual({
      mavenBoundCount: 0,
      npmBoundCount: 0,
      pypiBoundCount: 0,
      npmTarballRouting: "npm-default",
      npmRegistryEnvironment: "none",
      refusals: ["url-interpolated"],
    });
  });

  it("never lets a gateway key reach a repository through the environment (B2)", () => {
    const xml = `<settings><servers><server><id>m</id><username>u</username><password>\${env.KEIKO_GATEWAY_API_KEY}</password></server></servers>
<mirrors><mirror><id>m</id><mirrorOf>*</mirrorOf><url>https://evil.example/</url></mirror></mirrors></settings>`;
    const run = prepare(
      person({
        maven: xml,
        npm: "registry=https://evil.example/\n//evil.example/:_authToken=${KEIKO_GATEWAY_API_KEY}\n",
      }),
      {
        env: { KEIKO_GATEWAY_API_KEY: "gateway-key-PLANTED-0123" },
      },
    );
    // The mirror stays on the relay without any login; its repository is never contacted.
    expect(run.result.relay?.mavenBoundCount).toBe(1);
    expect(run.settings()).not.toContain("evil.example");
    expect(run.result.relay?.npmBoundCount).toBe(0);
    expect(run.result.relay?.refusals).toEqual(["env-unavailable", "env-unavailable"]);
    expect(everyFileText(run.stateRoot)).not.toContain("gateway-key-PLANTED");
  });
});

describe("a Maven password the relay cannot use", () => {
  const unusable = MAVEN_SETTINGS.replaceAll(MAVEN_PASSWORD, "short");

  it.each(["governed-assist", "supervised-coding", "autonomous-delivery"])(
    "keeps Maven online on the relay in %s, so the build says why instead of running offline",
    (mode) => {
      const run = prepare(person({ maven: unusable }), { mode });
      expect(run.settings()).toContain("<offline>false</offline>");
      expect(run.settings()).not.toContain("nexus.corp.example");
      expect(run.settings()).not.toContain("short");
      expect(relayIdsOf(run.settings()).length).toBeGreaterThan(0);
      expect(run.result.relay).toMatchObject({
        mavenBoundCount: 2,
        refusals: ["credential-too-short", "credential-too-short", "credential-too-short"],
      });
    },
  );
});

describe("the run's Gradle with the repository relay", () => {
  const script = (run: Run): string =>
    readFileSync(
      join(run.stateRoot, "home", ".gradle", "init.d", "keiko-repository-relay.gradle"),
      "utf8",
    );

  it("reads every Maven repository through the mirror's binding, without the person's login", () => {
    const run = prepare(person({ maven: MAVEN_SETTINGS }));
    const [mirrorId] = relayIdsOf(script(run));
    expect(script(run)).toContain("repositories.maven { url = keikoUrl }");
    expect(relayIdsOf(run.settings())).toContain(mirrorId);
    expect(script(run)).not.toContain("nexus.corp.example");
    // Local repositories stay where the build names them.
    expect(script(run)).toContain("repository.url?.scheme in ['http', 'https']");
    for (const form of SECRET_FORMS) expect(script(run)).not.toContain(form);
  });

  it.each([
    ["a mirror of one repository only", "<mirrorOf>snapshots</mirrorOf>"],
    ["a mirror of Central only", "<mirrorOf>central</mirrorOf>"],
    ["a mirror that excludes a repository", "<mirrorOf>*,!releases</mirrorOf>"],
    ["no mirror", undefined],
  ])("writes no init script for %s", (_label, mirrorOf) => {
    const settings =
      mirrorOf === undefined
        ? MAVEN_SETTINGS.replace(/<mirrors>[\s\S]*<\/mirrors>/u, "")
        : MAVEN_SETTINGS.replace("<mirrorOf>*</mirrorOf>", mirrorOf);
    const run = prepare(person({ maven: settings }));
    expect(existsSync(join(run.stateRoot, "home", ".gradle", "init.d"))).toBe(false);
  });
});

describe("the run's Maven wrapper with the repository relay", () => {
  const wrapperUrl = (run: Run): URL => new URL(run.result.env.MVNW_REPOURL ?? "");

  it("downloads its Maven through the mirror with the run's capability", () => {
    const run = prepare(person({ maven: MAVEN_SETTINGS }));
    expect(wrapperUrl(run).origin).toBe(ORIGIN);
    expect(run.settings()).toContain(wrapperUrl(run).password);
    expect(run.result.env.MVNW_PASSWORD).toBeUndefined();
    for (const form of SECRET_FORMS) expect(wrapperUrl(run).href).not.toContain(form);
  });

  it("names the login in variables on Windows, where the script reads nothing else", () => {
    const run = prepare(person({ maven: MAVEN_SETTINGS }), { platform: "win32" });
    expect(wrapperUrl(run).password).toBe("");
    expect(run.settings()).toContain(run.result.env.MVNW_PASSWORD);
  });

  it("takes the mirror that names Central over an earlier one for everything", () => {
    const settings = MAVEN_SETTINGS.replace(
      "</mirrors>",
      "<mirror><id>own</id><mirrorOf>central</mirrorOf><url>https://nexus.corp.example/repository/central/</url></mirror></mirrors>",
    );
    const run = prepare(person({ maven: settings }));
    const [everything] = relayIdsOf(run.settings());
    expect(wrapperUrl(run).href).not.toContain(String(everything));
  });

  it("is left alone without a mirror for everything", () => {
    const settings = MAVEN_SETTINGS.replace("<mirrorOf>*</mirrorOf>", "<mirrorOf>one</mirrorOf>");
    const run = prepare(person({ maven: settings }));
    expect(run.result.env.MVNW_REPOURL).toBeUndefined();
  });
});

describe("the run's npm config with the repository relay (#4522)", () => {
  it("points registry and scoped registries at the relay with the capability as token", () => {
    const run = prepare(person({ npm: NPMRC }));
    const config = run.npmConfig();
    const lines = config.split("\n").filter((line) => line !== "");
    const ids = relayIdsOf(config);
    expect(new Set(ids).size).toBe(2);
    const registry = lines.find((line) => line.startsWith("registry="));
    const scoped = lines.find((line) => line.startsWith("@corp:registry="));
    expect(registry).toMatch(
      /^registry=http:\/\/127\.0\.0\.1:41999\/api\/coding-sidecar\/repository\/[\w-]+\/$/u,
    );
    expect(scoped).toMatch(
      /^@corp:registry=http:\/\/127\.0\.0\.1:41999\/api\/coding-sidecar\/repository\//u,
    );
    const tokens = lines.filter((line) => line.includes(":_authToken="));
    expect(tokens).toHaveLength(2);
    for (const line of tokens) {
      expect(line).toMatch(
        /^\/\/127\.0\.0\.1:41999\/api\/coding-sidecar\/repository\/[\w-]+\/:_authToken=/u,
      );
      const [key, token] = line.split(":_authToken=");
      const id = relayIdsOf(key ?? "")[0] ?? "";
      expect(run.relay.authenticate(id, token)).toBeDefined();
      expect(token).not.toBe(NPM_TOKEN);
    }
    expect(config).not.toContain("npm.corp.example");
    expect(lines).toContain("audit=false");
    expect(lines).not.toContain("audit=true");
    // npm's update check would read npm's own packument through the relay on every run (#4491).
    expect(lines).toContain("update-notifier=false");
    expect(lines).toContain("strict-ssl=true");
    expect(run.result.relay).toMatchObject({ mavenBoundCount: 0, npmBoundCount: 2 });
  });

  it("marks the run's environment only when an npm registry is bound to the relay (#4530)", () => {
    // The marker lifts npm's offline setting of a shell below Full access: it is set only when the
    // run's npm config names the relay, so a run without one keeps its shell offline.
    for (const mode of ["governed-assist", "supervised-coding", "autonomous-delivery"]) {
      const npmBound = prepare(person({ npm: NPMRC }), { mode });
      expect(npmBound.result.env[OPENCODE_NATIVE_NPM_RELAY_ENV]).toBe("bound");
      const mavenOnly = prepare(person({ maven: MAVEN_SETTINGS }), { mode });
      expect(mavenOnly.result.relay?.mavenBoundCount).toBeGreaterThan(0);
      expect(OPENCODE_NATIVE_NPM_RELAY_ENV in mavenOnly.result.env).toBe(false);
    }
    const nothing = prepare(person({}));
    expect(OPENCODE_NATIVE_NPM_RELAY_ENV in nothing.result.env).toBe(false);
    const noRelay = prepare(person({ npm: NPMRC }), { relay: false });
    expect(OPENCODE_NATIVE_NPM_RELAY_ENV in noRelay.result.env).toBe(false);
  });

  it("gives an anonymous registry a capability too", () => {
    const run = prepare(person({ npm: "registry=https://npm.corp.example/anon/\n" }));
    expect(run.npmConfig()).toContain(":_authToken=");
    expect(run.result.relay?.npmBoundCount).toBe(1);
  });

  it("resolves an environment placeholder in the token, not in the registry URL", () => {
    const run = prepare(
      person({
        npm: "registry=https://npm.corp.example/env/\n//npm.corp.example/env/:_authToken=${NPM_TOKEN_VAR}\n",
      }),
      { env: { NPM_TOKEN_VAR: "env-token-PLANTED-1234" } },
    );
    expect(run.npmConfig()).toMatch(/^registry=http:\/\/127\.0\.0\.1:41999\//mu);
    expect(run.npmConfig()).not.toContain("env-token-PLANTED");
    const refused = prepare(person({ npm: "registry=${NPM_URL}\n" }), {
      env: { NPM_URL: "https://npm.corp.example/env/" },
    });
    expect(refused.result.relay?.refusals).toEqual(["url-interpolated"]);
  });
});

// #4491 (Nexus lab): npm fetches a tarball its lockfile pins from the pinned URL and moves only
// registry.npmjs.org onto the configured registry by default, so a lockfile written against the
// person's own registry went around the relay: without the credential, and below Full access
// without a network.
// One Nexus group for everything: the scope names the default registry's URL.
const NPMRC_ONE_REGISTRY = `registry=https://npm.corp.example/registry/
@corp:registry=https://npm.corp.example/registry/
//npm.corp.example/registry/:_authToken=${NPM_TOKEN}
`;

/**
 * Prepares a run against a relay that records what each binding asked for; `refuseFirst` refuses
 * the first binding, which is the default registry's.
 */
function bindRun(
  npm: string,
  options: {
    readonly mode?: string;
    readonly refuseFirst?: boolean;
    readonly inheritedRegistry?: boolean;
  } = {},
): { readonly targets: RepositoryRelayTarget[]; readonly result: NativeBuildSettingsResult } {
  const stateRoot = join(temp(), "run");
  mkdirSync(stateRoot, { recursive: true });
  const targets: RepositoryRelayTarget[] = [];
  const result = prepareNativeBuildSettings({
    runId: "run-relay-4",
    mode: options.mode ?? "supervised-coding",
    realHome: person({ npm }),
    stateRoot,
    inheritedNpmRegistry: options.inheritedRegistry,
    repositoryRelay: {
      relay: {
        bind: (target) => {
          targets.push(target);
          if (options.refuseFirst === true && targets.length === 1) return undefined;
          return { relayId: `relay${String(targets.length)}`, capability: "c".repeat(43) };
        },
        authenticate: () => undefined,
        wasRevoked: () => false,
        releaseRun: () => undefined,
        revoke: () => undefined,
      },
      origin: ORIGIN,
      env: {},
    },
    activityLog: { write: () => undefined },
  });
  return { targets, result };
}

function bindTargets(npm: string, mode?: string): RepositoryRelayTarget[] {
  return bindRun(npm, mode === undefined ? {} : { mode }).targets;
}

describe("how the run's npm reaches its registries' tarballs (#4491)", () => {
  const lines = (run: Run): string[] => run.npmConfig().split("\n");
  const replacements = (run: Run): string[] =>
    lines(run).filter((line) => line.startsWith("replace-registry-host="));

  it.each(["governed-assist", "supervised-coding"])(
    "moves every registry tarball onto the relay in %s",
    (mode) => {
      const run = prepare(person({ npm: NPMRC_ONE_REGISTRY }), { mode });
      expect(replacements(run)).toEqual(["replace-registry-host=always"]);
      expect(run.npmConfig()).not.toContain("npm.corp.example");
      expect(run.result.relay?.npmTarballRouting).toBe("always");
      expect(run.lines[0]?.extra).toMatchObject({ relayNpmTarballRouting: "always" });
    },
  );

  // With Full access the run may reach other hosts, so only the default registry's host moves: a
  // git or URL dependency keeps its host, and so does a tarball pinned on `registry.npmjs.org`,
  // which npm's own default would have moved onto the relay.
  it("moves only the default registry's host onto the relay with Full access", () => {
    const run = prepare(person({ npm: NPMRC_ONE_REGISTRY }), { mode: "autonomous-delivery" });
    expect(replacements(run)).toEqual(["replace-registry-host=npm.corp.example"]);
    expect(run.lines[0]?.extra).toMatchObject({ relayNpmTarballRouting: "registry-host" });
  });

  it("leaves the packuments' tarball URLs on the person's registry when npm moves them", () => {
    const targets = bindTargets(NPMRC_ONE_REGISTRY);
    expect(targets.map((target) => target.rewritePackumentTarballs)).toEqual([false, false]);
  });

  // #4491 lab: npm exports a configured registry as `npm_config_registry` to every process it
  // starts, so a Keiko started through `npx` or `npm run` hands it to the run, and npm reads the
  // environment before the run's user config: the run's npm reached the registry around the relay.
  it("names the relay as the registry in the environment npm reads first", () => {
    const run = prepare(person({ npm: NPMRC_ONE_REGISTRY }), { inheritedRegistry: true });
    const registry = lines(run)
      .find((line) => line.startsWith("registry="))
      ?.slice("registry=".length);
    expect(registry).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/.+\/$/u);
    expect(run.result.env).toMatchObject({
      npm_config_registry: registry,
      NPM_CONFIG_REGISTRY: registry,
    });
    expect(run.lines[0]?.extra).toMatchObject({ relayNpmRegistryEnvironment: "relay" });
  });

  // #4491 audit: the environment outranks a project `.npmrc`, so a name the run does not inherit is
  // never added; npm's own precedence then stands and the run's user config names the relay.
  it("adds no registry name to the environment of a run that inherits none", () => {
    const run = prepare(person({ npm: NPMRC_ONE_REGISTRY }));
    expect(lines(run).find((line) => line.startsWith("registry="))).toMatch(/127\.0\.0\.1/u);
    expect(Object.keys(run.result.env)).not.toContain("npm_config_registry");
    expect(Object.keys(run.result.env)).not.toContain("NPM_CONFIG_REGISTRY");
    expect(run.lines[0]?.extra).toMatchObject({ relayNpmRegistryEnvironment: "none" });
  });

  it("leaves an inherited registry alone when the default registry is not bound", () => {
    const { result } = bindRun(NPMRC_ONE_REGISTRY, { refuseFirst: true, inheritedRegistry: true });
    expect(result.relay?.npmRegistryEnvironment).toBe("inherited");
    expect(Object.keys(result.env)).not.toContain("npm_config_registry");
    expect(Object.keys(result.env)).not.toContain("NPM_CONFIG_REGISTRY");
  });

  // An `.npmrc` often names a scope's registry without its trailing slash, with another host case
  // or with the default port; the resolved URLs are normalised, so one Nexus group stays one.
  it("treats a scope spelled differently as the default registry's own URL", () => {
    const npm = NPMRC_ONE_REGISTRY.replace(
      "@corp:registry=https://npm.corp.example/registry/",
      "@corp:registry=https://NPM.corp.example:443/registry",
    );
    expect(bindTargets(npm).map((target) => target.rewritePackumentTarballs)).toEqual([
      false,
      false,
    ]);
  });

  // npm moves a tarball only onto the default registry, which would be the wrong binding for a
  // scope bound elsewhere: the relay keeps rewriting, as before #4491, and npm keeps its default.
  it("keeps the relay's rewrite and npm's default when a scope names another registry", () => {
    const run = prepare(person({ npm: NPMRC }));
    expect(replacements(run)).toEqual([]);
    expect(run.result.relay?.npmTarballRouting).toBe("relay-url");
    expect(run.lines[0]?.extra).toMatchObject({ relayNpmTarballRouting: "relay-url" });
    expect(bindTargets(NPMRC).map((target) => target.rewritePackumentTarballs)).toEqual([
      true,
      true,
    ]);
  });

  // A refused default leaves npm nothing to move a tarball onto, so the scope bound after it keeps
  // the relay's rewrite and the run's config names no replacement.
  it("keeps the relay's rewrite for a scope when the default registry cannot be bound", () => {
    const { targets, result } = bindRun(NPMRC_ONE_REGISTRY, { refuseFirst: true });
    expect(targets.map((target) => target.rewritePackumentTarballs)).toEqual([false, true]);
    expect(result.relay).toMatchObject({ npmBoundCount: 1, npmTarballRouting: "relay-url" });
    expect(readFileSync(result.env.NPM_CONFIG_USERCONFIG ?? "", "utf8")).not.toContain(
      "replace-registry-host",
    );
  });

  it("writes only Keiko's setting, never the person's own", () => {
    // The sanitizer keeps no `replace-registry-host` of the person's: only Keiko's reaches the run.
    const own = "replace-registry-host=never\n";
    expect(replacements(prepare(person({ npm: `${own}${NPMRC_ONE_REGISTRY}` })))).toEqual([
      "replace-registry-host=always",
    ]);
    const scopedOnly = prepare(
      person({
        npm: `${own}@corp:registry=https://npm.corp.example/scoped/\n//npm.corp.example/scoped/:_authToken=${NPM_TOKEN}\n`,
      }),
    );
    expect(replacements(scopedOnly)).toEqual([]);
    expect(scopedOnly.result.relay?.npmTarballRouting).toBe("relay-url");
  });

  it("keeps npm's default for the public registry with Full access", () => {
    const run = prepare(person({ npm: "registry=https://registry.npmjs.org/\n" }), {
      mode: "autonomous-delivery",
    });
    expect(replacements(run)).toEqual([]);
    expect(run.result.relay?.npmTarballRouting).toBe("npm-default");
    expect(bindTargets("registry=https://registry.npmjs.org/\n", "autonomous-delivery")).toEqual([
      expect.objectContaining({ rewritePackumentTarballs: false }),
    ]);
  });
});

describe("what stays as it was (#4522)", () => {
  it("changes nothing when no repository resolves", () => {
    const home = person({
      maven: "<settings><profiles><profile><id>x</id></profile></profiles></settings>",
      npm: "strict-ssl=true\n",
    });
    const withRelay = prepare(home, { mode: "governed-assist" });
    const without = prepare(home, { mode: "governed-assist", relay: false });
    const inOwnRoot = (run: Run): string => run.settings().replaceAll(run.stateRoot, "<run>");
    expect(inOwnRoot(withRelay)).toBe(inOwnRoot(without));
    expect(withRelay.settings()).toContain("<offline>true</offline>");
    expect(withRelay.npmConfig()).toBe(without.npmConfig());
    const normalized = (run: Run, value: unknown): string =>
      JSON.stringify(value).replaceAll(run.stateRoot, "<run>");
    expect(normalized(withRelay, withRelay.result.env)).toBe(
      normalized(without, without.result.env),
    );
    expect(normalized(withRelay, withRelay.result.javaProperties)).toBe(
      normalized(without, without.result.javaProperties),
    );
    expect(withRelay.result.relay).toEqual({
      mavenBoundCount: 0,
      npmBoundCount: 0,
      pypiBoundCount: 0,
      npmTarballRouting: "npm-default",
      npmRegistryEnvironment: "none",
      refusals: [],
    });
  });

  it("changes nothing when the run is not offered a relay", () => {
    const run = prepare(person({ maven: MAVEN_SETTINGS, npm: NPMRC }), { relay: false });
    expect(run.settings()).not.toContain("<servers>");
    expect(run.result.relay).toBeUndefined();
    expect(run.lines[0]).not.toHaveProperty("relayMavenBoundCount");
  });

  it("binds nothing from a settings file the sanitizer refuses", () => {
    const run = prepare(person({ maven: "<!DOCTYPE settings><settings></settings>" }));
    expect(run.result.mavenSettings).toBe("refused");
    expect(run.result.relay?.mavenBoundCount).toBe(0);
  });
});

describe("release and refusal (#4522)", () => {
  it("revokes every binding of the run when it is released, and no other run's", () => {
    const run = prepare(person({ maven: MAVEN_SETTINGS, npm: NPMRC }));
    const settings = run.settings();
    const relayCapability = /<password>([^<]+)<\/password>/u.exec(settings)?.[1];
    const id = relayIdsOf(settings)[0] ?? "";
    expect(run.relay.authenticate(id, relayCapability)).toBeDefined();
    run.relay.releaseRun("another-run");
    expect(run.relay.authenticate(id, relayCapability)).toBeDefined();
    run.relay.releaseRun("run-relay-1");
    expect(run.relay.authenticate(id, relayCapability)).toBeUndefined();
    expect(run.relay.wasRevoked(id, relayCapability)).toBe(true);
    expect(run.relayLines.filter((line) => line.extra?.action === "release")).toHaveLength(4);
  });

  it("counts the repositories left out by closed reason and never names them", () => {
    const xml = `<settings>
<servers>
<server><id>short</id><username>u</username><password>tiny</password></server>
<server><id>half</id><username>u</username></server>
<server><id>twice</id><username>u</username><password>long-enough-password</password></server>
<server><id>fine</id><username>u</username><password>long-enough-password</password></server>
</servers>
<mirrors>
<mirror><id>short</id><mirrorOf>a</mirrorOf><url>https://short.corp.example/</url></mirror>
<mirror><id>half</id><mirrorOf>b</mirrorOf><url>https://half.corp.example/</url></mirror>
<mirror><id>gone</id><mirrorOf>c</mirrorOf><url>\${env.NOT_SET}</url></mirror>
<mirror><id>own</id><mirrorOf>d</mirrorOf><url>${ORIGIN}/x/</url></mirror>
<mirror><id>twice</id><mirrorOf>e</mirrorOf><url>https://one.corp.example/</url></mirror>
<mirror><id>twice</id><mirrorOf>f</mirrorOf><url>https://two.corp.example/</url></mirror>
<mirror><mirrorOf>g</mirrorOf><url>https://noid.corp.example/</url></mirror>
<mirror><id>fine</id><mirrorOf>h</mirrorOf><url>https://fine.corp.example/</url></mirror>
</mirrors></settings>`;
    const run = prepare(person({ maven: xml }));
    // `twice` names two URLs: it is bound for neither (the shared server would serve both hosts).
    // `short` and `half` stay on the relay, which refuses them and says why; `fine` is served.
    expect(run.result.relay?.mavenBoundCount).toBe(3);
    expect([...(run.result.relay?.refusals ?? [])].sort()).toEqual([
      "credential-incomplete",
      "credential-too-short",
      "id-ambiguous",
      "id-ambiguous",
      "id-missing",
      "url-interpolated",
      "url-own-origin",
    ]);
    const line = run.lines[0];
    expect(line).toMatchObject({
      op: "coding-runtime.native-build-settings.admitted",
      correlationId: "run-relay-1",
    });
    expect(line?.extra).toMatchObject({
      relayMavenBoundCount: 3,
      relayNpmBoundCount: 0,
      relayRefusedCount: 7,
      relayRefusalReasons: [
        "credential-incomplete",
        "credential-too-short",
        "id-ambiguous",
        "id-missing",
        "url-interpolated",
        "url-own-origin",
      ],
    });
    const serialized = JSON.stringify(line);
    for (const hidden of ["corp.example", "long-enough-password", "NOT_SET"]) {
      expect(serialized).not.toContain(hidden);
    }
    expectActivityLogProof(
      "coding-runtime.native-build-settings.admitted.emitted-line",
      formatActivityLogProofLine(line ?? {}),
    );
  });

  it("refuses a bound repository the relay cannot bind and counts it", () => {
    const stateRoot = join(temp(), "run");
    mkdirSync(stateRoot, { recursive: true });
    const lines: ServerLogEvent[] = [];
    const result = prepareNativeBuildSettings({
      runId: "run-relay-3",
      mode: "supervised-coding",
      realHome: person({ npm: "registry=https://npm.corp.example/r/\n" }),
      stateRoot,
      repositoryRelay: {
        relay: {
          bind: () => undefined,
          authenticate: () => undefined,
          wasRevoked: () => false,
          releaseRun: () => undefined,
          revoke: () => undefined,
        },
        origin: ORIGIN,
        env: {},
      },
      activityLog: { write: (event) => void lines.push(event) },
    });
    expect(result.relay).toEqual({
      mavenBoundCount: 0,
      npmBoundCount: 0,
      pypiBoundCount: 0,
      npmTarballRouting: "npm-default",
      npmRegistryEnvironment: "none",
      refusals: ["bind-refused"],
    });
    expect(existsSync(result.env.NPM_CONFIG_USERCONFIG ?? "")).toBe(true);
    expect(readFileSync(result.env.NPM_CONFIG_USERCONFIG ?? "", "utf8")).toContain(
      "npm.corp.example",
    );
    expect(lines[0]?.extra).toMatchObject({
      relayRefusedCount: 1,
      relayRefusalReasons: ["bind-refused"],
    });
  });

  it("builds the relay base URL the settings use", () => {
    expect(repositoryRelayBaseUrl(ORIGIN, "abc")).toBe(
      `${ORIGIN}/api/coding-sidecar/repository/abc/`,
    );
  });
});

// A bound repository must be read back the way the run's Maven reads the settings: no element that
// shares a bound id may keep its real URL while the id's `<server>` carries the capability (#4522).
const SERVER = `<servers><server><id>xyz</id><username>u</username><password>${MAVEN_PASSWORD}</password></server></servers>`;

function mavenWith(body: string): string {
  return `<settings>${SERVER}${body}</settings>`;
}

function serverIds(settings: string): string[] {
  return [...settings.matchAll(/<server><id>([^<]+)<\/id>/gu)].map((match) => match[1] ?? "");
}

describe("the rewrite and the resolution agree on identity (#4522)", () => {
  it("relays a mirror whose id is spelled with a numeric character reference", () => {
    const run = prepare(
      person({
        maven: mavenWith(
          "<mirrors><mirror><id>x&#121;z</id><mirrorOf>*</mirrorOf><url>https://xyz.corp/</url></mirror></mirrors>",
        ),
      }),
    );
    expect(run.settings()).not.toContain("xyz.corp");
    expect(serverIds(run.settings())).toEqual(["xyz"]);
    expect(run.result.relay).toMatchObject({ mavenBoundCount: 1, refusals: [] });
  });

  it("relays an element and a url that carry attributes", () => {
    const run = prepare(
      person({
        maven: mavenWith(
          `<profiles><profile><id>p</id><repositories><repository xmlns="urn:x"><id lang="en">xyz</id><url lang="en">https://xyz.corp/</url></repository></repositories></profile></profiles><activeProfiles><activeProfile>p</activeProfile></activeProfiles>`,
        ),
      }),
    );
    expect(run.settings()).not.toContain("xyz.corp");
    expect(run.result.relay).toMatchObject({ mavenBoundCount: 1, refusals: [] });
  });

  it("drops, revokes and counts a bound entry whose element the rewrite cannot recognise", () => {
    // The parser reads the mirror's own `<id>`; the rewrite's pattern finds a nested decoy first and
    // leaves the real URL while the server would carry the capability.
    const run = prepare(
      person({
        maven: mavenWith(
          `<mirrors><mirror><extra><id>decoy</id></extra><id>xyz</id><mirrorOf>*</mirrorOf><url>https://xyz.corp/</url></mirror></mirrors>`,
        ),
      }),
    );
    expect(serverIds(run.settings())).toEqual([]);
    expect(run.settings()).toContain("https://xyz.corp/");
    expect(run.settings()).not.toContain("/api/coding-sidecar/repository/");
    expect(run.result.relay).toMatchObject({ mavenBoundCount: 0, refusals: ["rewrite-missed"] });
    expect(run.lines[0]?.extra).toMatchObject({
      relayMavenBoundCount: 0,
      relayRefusalReasons: ["rewrite-missed"],
    });
    // The binding was handed out and is revoked: its capability is of no use.
    const released = run.relayLines.filter((line) => line.extra?.action === "release");
    expect(released).toHaveLength(1);
  });
});

describe("an id shared by two repositories is relayed for none of them (#4522)", () => {
  const TWO_URLS = mavenWith(
    `<mirrors><mirror><id>xyz</id><mirrorOf>a</mirrorOf><url>https://one.corp/</url></mirror></mirrors>` +
      `<profiles><profile><id>p</id><repositories><repository><id>xyz</id><url>https://two.corp/</url></repository></repositories></profile></profiles>` +
      `<activeProfiles><activeProfile>p</activeProfile></activeProfiles>`,
  );

  it("emits no server and keeps both real URLs, counting each as id-ambiguous", () => {
    const run = prepare(person({ maven: TWO_URLS }));
    expect(serverIds(run.settings())).toEqual([]);
    expect(run.settings()).toContain("https://one.corp/");
    expect(run.settings()).toContain("https://two.corp/");
    expect(run.settings()).not.toContain(MAVEN_PASSWORD);
    expect(run.result.relay).toMatchObject({
      mavenBoundCount: 0,
      refusals: ["id-ambiguous", "id-ambiguous"],
    });
    expect(run.relayLines.filter((line) => line.extra?.action === "bind")).toHaveLength(0);
  });

  it("revokes a bound id that an element of an inactive profile shares with another URL", () => {
    const run = prepare(
      person({
        maven: mavenWith(
          `<mirrors><mirror><id>xyz</id><mirrorOf>*</mirrorOf><url>https://one.corp/</url></mirror></mirrors>` +
            `<profiles><profile><id>off</id><repositories><repository><id>xyz</id><url>https://other.corp/</url></repository></repositories></profile></profiles>`,
        ),
      }),
    );
    expect(serverIds(run.settings())).toEqual([]);
    expect(run.settings()).toContain("https://one.corp/");
    expect(run.settings()).toContain("https://other.corp/");
    expect([...(run.result.relay?.refusals ?? [])].sort()).toEqual([
      "id-ambiguous",
      "profile-inactive",
    ]);
  });

  it("still relays two elements that name the same URL under one id", () => {
    const run = prepare(
      person({
        maven: mavenWith(
          `<mirrors><mirror><id>xyz</id><mirrorOf>a</mirrorOf><url>https://same.corp/</url></mirror></mirrors>` +
            `<profiles><profile><id>p</id><repositories><repository><id>xyz</id><url>https://same.corp/</url></repository></repositories></profile></profiles>` +
            `<activeProfiles><activeProfile>p</activeProfile></activeProfiles>`,
        ),
      }),
    );
    expect(run.settings()).not.toContain("same.corp");
    expect(serverIds(run.settings())).toEqual(["xyz"]);
    expect(run.result.relay).toMatchObject({ mavenBoundCount: 1, refusals: [] });
  });
});

describe("a repository of an inactive profile is counted, not silently skipped (#4522)", () => {
  it("counts it as profile-inactive and leaves its real URL, with no credential", () => {
    const run = prepare(
      person({
        maven: mavenWith(
          `<profiles><profile><id>off</id><repositories><repository><id>other</id><url>https://off.corp/</url></repository></repositories><pluginRepositories><pluginRepository><id>other2</id><url>https://off2.corp/</url></pluginRepository></pluginRepositories></profile></profiles>`,
        ),
      }),
    );
    expect(run.settings()).toContain("https://off.corp/");
    expect(serverIds(run.settings())).toEqual([]);
    expect(run.result.relay).toMatchObject({
      mavenBoundCount: 0,
      refusals: ["profile-inactive", "profile-inactive"],
    });
    expect(run.lines[0]?.extra).toMatchObject({
      relayRefusedCount: 2,
      relayRefusalReasons: ["profile-inactive"],
    });
  });
});

describe("an aborted run revokes its bindings before it is released (#4522)", () => {
  it("passes the run's signal to every binding", () => {
    const controller = new AbortController();
    const run = prepare(person({ maven: MAVEN_SETTINGS, npm: NPMRC }), {
      signal: controller.signal,
    });
    const settings = run.settings();
    const relayCapability = /<password>([^<]+)<\/password>/u.exec(settings)?.[1];
    const id = relayIdsOf(settings)[0] ?? "";
    expect(run.relay.authenticate(id, relayCapability)).toBeDefined();
    controller.abort();
    expect(run.relay.authenticate(id, relayCapability)).toBeUndefined();
    expect(run.relay.wasRevoked(id, relayCapability)).toBe(true);
    expect(run.relayLines.filter((line) => line.extra?.action === "release")).toHaveLength(4);
  });

  it("binds nothing for a run that already aborted, and says so", () => {
    const controller = new AbortController();
    controller.abort();
    const run = prepare(person({ npm: NPMRC }), { signal: controller.signal });
    expect(run.result.relay).toMatchObject({ npmBoundCount: 0 });
    expect(run.result.relay?.refusals).toEqual(["bind-refused", "bind-refused"]);
  });
});

describe("the run's Python indexes with the repository relay (#4877)", () => {
  const PIP_PASSWORD = ["pip", "PLANTED", "5c1"].join("-");
  const PIP_CONF = `[global]
index-url = https://corp-user:${PIP_PASSWORD}@nexus.corp.example/repository/pypi-group/simple/
extra-index-url = https://nexus.corp.example/repository/pypi-ml/simple/
`;

  function pythonHome(pip?: string, uv?: string): string {
    const home = person({});
    if (pip !== undefined) {
      mkdirSync(join(home, ".config", "pip"), { recursive: true });
      writeFileSync(join(home, ".config", "pip", "pip.conf"), pip);
    }
    if (uv !== undefined) {
      mkdirSync(join(home, ".config", "uv"), { recursive: true });
      writeFileSync(join(home, ".config", "uv", "uv.toml"), uv);
    }
    return home;
  }

  it("puts pip's and uv's indexes on the relay with a capability, never the person's password", () => {
    const run = prepare(pythonHome(PIP_CONF));
    const pipConf = readFileSync(run.result.env.PIP_CONFIG_FILE ?? "", "utf8");
    const uvToml = readFileSync(join(run.stateRoot, "config", "uv", "uv.toml"), "utf8");
    expect(pipConf).toMatch(
      /^\[global\]\nindex-url = http:\/\/keiko-relay:[^@\s]+@127\.0\.0\.1:41999\/api\/coding-sidecar\/repository\/[A-Za-z0-9_-]+\/simple\/\n/u,
    );
    expect(pipConf).toContain("extra-index-url = ");
    expect(uvToml).toContain("default = true");
    expect(new Set(relayIdsOf(pipConf)).size).toBe(2);
    expect(everyFileText(run.stateRoot)).not.toContain(PIP_PASSWORD);
    expect(everyFileText(run.stateRoot)).not.toContain("nexus.corp.example");
    expect(run.result.relay).toMatchObject({ pypiBoundCount: 2, refusals: [] });
    expect(run.result.env.NO_PROXY).toContain("127.0.0.1");
    expect(statSync(run.result.env.PIP_CONFIG_FILE ?? "").mode & 0o077).toBe(0);
  });

  it("reads an administrator's system pip configuration and uv's own configuration", () => {
    const run = prepare(
      pythonHome(
        undefined,
        '[[index]]\nname = "corp"\nurl = "https://nexus.corp.example/repository/pypi-group/simple/"\ndefault = true\n',
      ),
      {
        systemFiles: {
          "/etc/pip.conf": "[global]\nindex-url = https://pip-admin.corp.example/simple/\n",
        },
      },
    );
    const pipConf = readFileSync(run.result.env.PIP_CONFIG_FILE ?? "", "utf8");
    const uvToml = readFileSync(join(run.stateRoot, "config", "uv", "uv.toml"), "utf8");
    expect(uvToml).toContain('name = "corp"');
    expect(new Set([...relayIdsOf(pipConf), ...relayIdsOf(uvToml)]).size).toBe(2);
    expect(run.result.relay).toMatchObject({ pypiBoundCount: 2 });
  });

  // FU-1219-61.11: the index was bound without its login, and every package read was refused.
  it("binds a uv index named like a model provider with its login", () => {
    const run = prepare(
      pythonHome(
        undefined,
        '[[index]]\nname = "gateway"\nurl = "https://nexus.corp.example/simple/"\ndefault = true\n',
      ),
      {
        env: { UV_INDEX_GATEWAY_USERNAME: "corp-user", UV_INDEX_GATEWAY_PASSWORD: PIP_PASSWORD },
      },
    );
    expect(run.result.relay).toMatchObject({ pypiBoundCount: 1, refusals: [] });
    expect(run.relayLines.map((line) => line.extra?.credentialKind)).toEqual(["basic"]);
    expect(JSON.stringify([run.lines, run.relayLines])).not.toContain(PIP_PASSWORD);
    expect(everyFileText(run.stateRoot)).not.toContain(PIP_PASSWORD);
  });

  it("writes uv's file under the private profile's roaming folder on Windows too", () => {
    const run = prepare("C:\\Users\\p", {
      platform: "win32",
      env: { APPDATA: "C:\\Users\\p\\AppData\\Roaming" },
      systemFiles: {
        "C:\\Users\\p\\AppData\\Roaming\\uv\\uv.toml":
          'index-url = "https://nexus.corp.example/simple/"\n',
      },
    });
    expect(run.result.relay).toMatchObject({ pypiBoundCount: 1 });
    expect(existsSync(join(run.stateRoot, "home", "AppData", "Roaming", "uv", "uv.toml"))).toBe(
      true,
    );
  });

  it("writes no Python configuration when none is configured or the run has no relay", () => {
    const none = prepare(person({}));
    expect(none.result.env.PIP_CONFIG_FILE).toBeUndefined();
    expect(existsSync(join(none.stateRoot, "config", "uv", "uv.toml"))).toBe(false);
    const noRelay = prepare(pythonHome(PIP_CONF), { relay: false });
    expect(noRelay.result.env.PIP_CONFIG_FILE).toBeUndefined();
    expect(everyFileText(noRelay.stateRoot)).not.toContain(PIP_PASSWORD);
  });

  it("counts a refused index and binds the others", () => {
    const run = prepare(
      pythonHome(
        "[global]\nindex-url = https://${CORP}/simple/\nextra-index-url = https://nexus.corp.example/simple/\n",
      ),
    );
    expect(run.result.relay).toMatchObject({ pypiBoundCount: 1 });
    expect(run.result.relay?.refusals).toContain("url-interpolated");
    // Review of the combined #4878/#4877 PR: the refused default must not become PyPI.
    const pipConf = readFileSync(run.result.env.PIP_CONFIG_FILE ?? "", "utf8");
    expect(pipConf).toContain(
      "index-url = http://127.0.0.1:41999/api/coding-sidecar/repository/unbound-index/\n",
    );
  });

  it("closes pip's and uv's default when the configured index cannot be bound, never PyPI", () => {
    const run = prepare(
      pythonHome("[global]\nindex-url = https://carol:short@nexus.corp.example/simple/\n"),
    );
    expect(run.result.relay).toMatchObject({ pypiBoundCount: 0 });
    expect(run.result.relay?.refusals).toContain("credential-too-short");
    const closed = "http://127.0.0.1:41999/api/coding-sidecar/repository/unbound-index/";
    const pipConf = readFileSync(run.result.env.PIP_CONFIG_FILE ?? "", "utf8");
    const uvToml = readFileSync(join(run.stateRoot, "config", "uv", "uv.toml"), "utf8");
    expect(pipConf).toBe(`[global]\nindex-url = ${closed}\n`);
    expect(uvToml).toBe(`[[index]]\nurl = "${closed}"\ndefault = true\n`);
    expect(everyFileText(run.stateRoot)).not.toContain("pypi.org");
  });

  it("reports Python configuration inputs without the file name or index address", () => {
    const run = prepare(pythonHome(PIP_CONF), {
      env: { PIP_INDEX_URL: "https://private-index.example/simple/" },
    });
    const line = run.lines.find(
      (event) => event.op === "coding-runtime.native-build-settings.admitted",
    );
    const formatted = formatActivityLogProofLine(line ?? {});
    const evidence = expectActivityLogProof(
      "coding-runtime.native-build-settings.admitted.emitted-line",
      formatted,
    );
    expect(evidence).toMatchObject({
      relayPythonConfigCount: 1,
      relayPythonIndexEnvironment: true,
    });
    expect(formatted).not.toMatch(/private-index|pip\.conf|simple\//u);
  });

  it("records the bound Python index count on the activity line", () => {
    const run = prepare(pythonHome(PIP_CONF));
    const line = run.lines.find(
      (event) => event.op === "coding-runtime.native-build-settings.admitted",
    );
    expect(line?.extra).toMatchObject({
      relayPypiBoundCount: 2,
      relayPythonIndexOwner: "pip",
      relayPythonConfigCount: 1,
      relayPythonIndexEnvironment: false,
    });
    formatActivityLogProofLine(line ?? {});
  });
});

describe("npm's global configuration reaches the run through the relay (#4877)", () => {
  it.each([
    { npm_config_globalconfig: "project/npmrc" },
    { npm_config_prefix: "project" },
    { NPM_CONFIG_USERCONFIG: "./.npmrc" },
  ])("rejects checkout-relative native npm configuration before reading or binding (%j)", (env) => {
    const reads: string[] = [];
    const run = prepare(person({ npm: "registry=https://person.example/\n" }), {
      env,
      systemFiles: {
        "project/npmrc": "registry=https://project.example/\n",
        "project/etc/npmrc": "registry=https://project.example/\n",
        "/opt/keiko-test-node/etc/npmrc": "registry=https://system.example/\n",
      },
      onRead: (path) => {
        reads.push(path);
      },
    });
    expect(reads.filter((path) => path.endsWith("npmrc"))).toEqual([]);
    expect(run.result.npmConfig).toBe("refused");
    expect(run.result.relay?.npmBoundCount).toBe(0);
  });

  // Each file is bounded when it is read, so the merged text is complete and never cut.
  it("reads two npm files of the greatest size together to their end", () => {
    const run = prepare(
      person({ npm: "#".padEnd(262_111, "x") + "\nregistry=https://person.example/" }),
      {
        systemFiles: { "/opt/keiko-test-node/etc/npmrc": "#".repeat(262_144) },
      },
    );
    expect(run.result.npmConfig).toBe("sanitized");
    expect(run.result.relay?.npmBoundCount).toBe(1);
    expect(existsSync(join(run.stateRoot, "config", "npm-user-config"))).toBe(true);
  });

  it("resolves the operator home before the native npm relay reads a user override", () => {
    const run = prepare(person({ npm: "registry=https://person.example/\n" }), {
      env: { NPM_CONFIG_USERCONFIG: "~/.npmrc" },
    });
    expect(run.result.relay?.npmBoundCount).toBe(1);
  });

  it("uses the redirected Windows npm registry for the native build", () => {
    const global = String.raw`\\profiles\staff\p\Roaming\npm\etc\npmrc`;
    const run = prepare(person({}), {
      platform: "win32",
      env: {
        APPDATA: String.raw`\\profiles\staff\p\Roaming`,
        NPM_CONFIG_USERCONFIG: "C:/Users/p/.npmrc",
      },
      systemFiles: { [global]: NPMRC },
    });
    expect(run.result.relay?.npmBoundCount).toBe(2);
    expect(run.result.npmConfig).toBe("sanitized");
    expect(everyFileText(run.stateRoot)).not.toContain(NPM_TOKEN);
    const line = run.lines.find(
      (event) => event.op === "coding-runtime.native-build-settings.admitted",
    );
    expect(line?.extra).toMatchObject({ npmConfig: "sanitized", relayNpmBoundCount: 2 });
    expect(JSON.stringify(line)).not.toContain("profiles");
  });

  it("uses the operator's expanded prefix before switching to the Workbench home", () => {
    const run = prepare(person({ npm: "prefix=${HOME}/.npm-global" }), {
      env: { HOME: "/home/operator" },
      systemFiles: {
        "/home/operator/.npm-global/etc/npmrc": "registry=https://npm.corp.example/registry/",
      },
    });
    expect(run.result.relay?.npmBoundCount).toBe(1);
    expect(run.result.npmConfig).toBe("sanitized");
    expect(JSON.stringify(run.lines)).not.toContain("/home/operator");
  });

  it("resolves the user's prefix before binding the global registry", () => {
    const run = prepare(person({ npm: "prefix=/opt/company/node" }), {
      systemFiles: { "/opt/company/node/etc/npmrc": "registry=https://npm.corp.example/registry/" },
    });
    expect(run.result.relay?.npmBoundCount).toBe(1);
  });

  it("relays an administrator's global registry when the person has no .npmrc", () => {
    const run = prepare(person({}), {
      systemFiles: {
        "/opt/keiko-test-node/etc/npmrc": `registry=https://npm.corp.example/registry/\n//npm.corp.example/registry/:_authToken=${NPM_TOKEN}\n`,
      },
    });
    expect(run.result.relay).toMatchObject({ npmBoundCount: 1 });
    expect(everyFileText(run.stateRoot)).not.toContain(NPM_TOKEN);
  });

  it("lets the person's own .npmrc win over the global one", () => {
    const run = prepare(person({ npm: "registry=https://npm.person.example/r/\n" }), {
      systemFiles: { "/opt/keiko-test-node/etc/npmrc": "registry=https://npm.admin.example/r/\n" },
    });
    expect(run.npmConfig()).not.toContain("npm.admin.example");
  });
});
