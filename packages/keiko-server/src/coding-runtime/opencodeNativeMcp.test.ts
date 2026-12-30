import { ASK_HUMAN_WORKBENCH_SERVER_NAME } from "@oscharko-dev/keiko-contracts/runtime/ask-human";
import { MCP_EXTERNAL_CONNECT_TIMEOUT_MS } from "@oscharko-dev/keiko-mcp";
import { describe, expect, it } from "vitest";
import type { McpServerDefinition } from "@oscharko-dev/keiko-contracts";

import type { McpOAuthIssuerValidation } from "../mcp/mcpOAuthIssuer.js";
import { buildOpenCodeLaunchProfile, OPENCODE_MCP_TIMEOUT } from "./opencodeLaunchProfile.js";
import {
  OPENCODE_NATIVE_MCP_PATH,
  mcpServersNeedingIssuerValidation,
  mcpServersNeedingRelay,
  openCodeNativeMcpAdmission,
  sidecarExecutedMcpServers,
} from "./opencodeNativeMcp.js";

const LOCAL: McpServerDefinition = {
  name: "docs",
  description: undefined,
  enabled: true,
  transport: {
    kind: "local",
    command: ["/opt/tools/docs-mcp", "--stdio"],
    environment: { DOCS_INDEX: "/srv/docs" },
  },
  tools: { search: "read" },
};
const REMOTE: McpServerDefinition = {
  name: "tracker",
  description: undefined,
  enabled: true,
  transport: { kind: "remote", url: "https://tracker.example.test/mcp" },
  tools: { find: "read" },
};
const HOME = "/private/state/run-1/home";
const ISSUER = "https://login.example.test/tenant";
// A remote server signed in through an OAuth authorization server. The identifier avoids "oauth":
// CodeQL's sensitive-data heuristic reads such names as passwords and then flags the server's
// configuration digest as a weak password hash, although the block holds only public issuer data.
const AUTHORIZED_REMOTE: McpServerDefinition = {
  ...REMOTE,
  name: "issues",
  transport: {
    kind: "remote",
    url: "https://issues.example.test/mcp",
    oauth: { issuer: ISSUER, clientId: "keiko", scope: "issues.read" },
  },
};
const VALIDATED = {
  ok: true,
  metadataUrl: "https://login.example.test/.well-known/oauth-authorization-server/tenant",
  authorizationEndpoint: "https://login.example.test/tenant/authorize",
} as const;

describe("the MCP servers a native run admits (#3903)", () => {
  it("offers only this run's managed Ask Human relay directly without changing grants", () => {
    const name = ASK_HUMAN_WORKBENCH_SERVER_NAME;
    const owner = { ...REMOTE, name, tools: { ask_human: "read" } } as const;
    const relay = { url: "https://relay.example.test/mcp", capability: "run-fixture" };
    const input = {
      home: HOME,
      mode: "governed-assist",
      managed: true,
      servers: [owner, REMOTE],
      relays: new Map([
        [name, relay],
        [REMOTE.name, relay],
      ]),
      grantedServers: new Set([name]),
    };
    const regular = openCodeNativeMcpAdmission(input);
    const direct = openCodeNativeMcpAdmission({ ...input, askHumanServer: owner });
    expect(direct.config.servers[name]).toMatchObject({ codemode: false, pool: false });
    expect(direct.config.servers[REMOTE.name]).toEqual(regular.config.servers[REMOTE.name]);
    expect(direct.grants).toEqual(regular.grants);
    expect(regular.config.servers[name]).not.toHaveProperty("codemode");
    const lookalike = openCodeNativeMcpAdmission({ ...input, askHumanServer: { ...owner } });
    expect(lookalike.config).toEqual(regular.config);
    const absent = openCodeNativeMcpAdmission({ ...input, servers: [], askHumanServer: owner });
    expect(absent.config.servers).toEqual({});
  });

  it("starts a local server from an empty environment with only its literal variables", () => {
    for (const platform of ["darwin", "linux"] as const) {
      const { config, refusedLocalServerCount } = openCodeNativeMcpAdmission({
        servers: [LOCAL],
        mode: "supervised-coding",
        home: HOME,
        platform,
      });
      expect(refusedLocalServerCount).toBe(0);
      expect(config).toEqual({
        servers: {
          docs: {
            type: "local",
            pool: false,
            command: [
              "/usr/bin/env",
              "-i",
              `PATH=${OPENCODE_NATIVE_MCP_PATH}`,
              `HOME=${HOME}`,
              "DOCS_INDEX=/srv/docs",
              "/opt/tools/docs-mcp",
              "--stdio",
            ],
          },
        },
      });
    }
  });

  // #4068 W10: only a POSIX host has an env-scrubbing launcher. Without one a local server would
  // inherit Keiko's gateway capability and service password, so it is left out with its tools.
  it.each(["win32", "aix", "freebsd"] as const)(
    "refuses a local server, its tools and its grants on %s",
    (platform) => {
      const admission = openCodeNativeMcpAdmission({
        servers: [LOCAL, { ...LOCAL, name: "off", enabled: false }, REMOTE],
        mode: "autonomous-delivery",
        home: HOME,
        platform,
      });
      expect(Object.keys(admission.config.servers)).toEqual(["tracker"]);
      expect(JSON.stringify(admission.config)).not.toContain("/usr/bin/env");
      expect(admission.refusedLocalServerCount).toBe(1);
      expect([...admission.grants.servers.keys()]).toEqual(["tracker"]);
      expect([...admission.grants.actions.keys()]).toEqual(["tracker_find"]);
    },
  );

  // ADR-0043 D21: a local server is a process of its own with the person's rights; no run sandbox
  // holds it. On Windows Keiko's relay still serves it to a sandboxed run, as decided there. The
  // drop stays for one without a relay and on every other platform.
  const LOCAL_RELAYS = new Map([
    [LOCAL.name, { url: "http://127.0.0.1:9/relay", capability: "c" }],
  ]);
  const sandboxedAdmission = (
    platform: NodeJS.Platform,
    managed: boolean,
    relays?: typeof LOCAL_RELAYS,
  ): ReturnType<typeof openCodeNativeMcpAdmission> =>
    openCodeNativeMcpAdmission({
      servers: [LOCAL, REMOTE],
      mode: "autonomous-delivery",
      home: HOME,
      platform,
      managed,
      ...(relays === undefined ? {} : { relays }),
      sandboxed: true,
    });

  it.each([true, false])(
    "keeps a relayed local server in a sandboxed Windows run, managed: %s",
    (managed) => {
      const admission = sandboxedAdmission("win32", managed, LOCAL_RELAYS);
      // Only the relay is named: the run itself never starts the program.
      expect(admission.config.servers.docs).toMatchObject({
        type: "remote",
        url: "http://127.0.0.1:9/relay",
      });
      expect(JSON.stringify(admission.config)).not.toContain("docs-mcp");
      expect(admission.refusedLocalServerCount).toBe(0);
      expect(admission.unsandboxedLocalServerCount).toBe(1);
    },
  );

  it("gives a relayed local server the same grants in a sandboxed Windows run as in any other", () => {
    const run = (sandboxed: boolean): ReturnType<typeof openCodeNativeMcpAdmission> =>
      openCodeNativeMcpAdmission({
        servers: [LOCAL],
        mode: "governed-assist",
        home: HOME,
        platform: "win32",
        managed: true,
        relays: LOCAL_RELAYS,
        sandboxed,
      });
    expect(run(true).grants).toEqual(run(false).grants);
    expect(run(false).unsandboxedLocalServerCount).toBe(0);
  });

  it.each([
    { platform: "win32", managed: false, relays: undefined },
    { platform: "darwin", managed: false, relays: undefined },
    { platform: "darwin", managed: false, relays: LOCAL_RELAYS },
    { platform: "darwin", managed: true, relays: LOCAL_RELAYS },
    { platform: "linux", managed: false, relays: undefined },
    { platform: "linux", managed: true, relays: LOCAL_RELAYS },
    { platform: "freebsd", managed: true, relays: LOCAL_RELAYS },
  ] as const)(
    "leaves a local server out of a sandboxed run on $platform, managed: $managed, relays: $relays.size",
    ({ platform, managed, relays }) => {
      const admission = sandboxedAdmission(platform, managed, relays);
      expect([...admission.grants.servers.keys()]).not.toContain(LOCAL.name);
      expect(admission.config.servers).not.toHaveProperty(LOCAL.name);
      expect(admission.refusedLocalServerCount).toBe(1);
      expect(admission.unsandboxedLocalServerCount).toBe(0);
    },
  );

  // Not bound by the relay, a managed server never reaches the admission: it is out, not refused.
  it("leaves out a managed local server whose relay is not bound in a sandboxed Windows run", () => {
    const admission = sandboxedAdmission("win32", true);
    expect(admission.config.servers).toEqual({});
    expect(admission.grants.servers.size).toBe(0);
    expect(admission.refusedLocalServerCount).toBe(0);
    expect(admission.unsandboxedLocalServerCount).toBe(0);
  });

  it("refuses nothing when no local server is registered on a platform without a launcher", () => {
    const admission = openCodeNativeMcpAdmission({
      servers: [REMOTE],
      mode: "autonomous-delivery",
      home: HOME,
      platform: "win32",
    });
    expect(admission.refusedLocalServerCount).toBe(0);
    expect(admission.config.servers.tracker).toEqual({
      type: "remote",
      pool: false,
      url: "https://tracker.example.test/mcp",
      oauth: false,
    });
  });

  it("writes a remote server only for Full access, with OAuth off", () => {
    const below = openCodeNativeMcpAdmission({
      servers: [REMOTE],
      mode: "supervised-coding",
      home: HOME,
    });
    expect(below.config).toEqual({ servers: {} });
    expect(below.grants.actions.size).toBe(0);
    const full = openCodeNativeMcpAdmission({
      servers: [REMOTE],
      mode: "autonomous-delivery",
      home: HOME,
    });
    expect(full.config.servers.tracker).toEqual({
      type: "remote",
      pool: false,
      url: "https://tracker.example.test/mcp",
      oauth: false,
    });
    expect(full.grants.servers.get("tracker")).toEqual({ remote: true });
  });

  // #3903 AC3: a server with an operator-named issuer is admitted only once that issuer validated,
  // and the runtime reads exactly the validated metadata document.
  it("pins a validated issuer's metadata document and the operator's public client", () => {
    const admission = openCodeNativeMcpAdmission({
      servers: [REMOTE, AUTHORIZED_REMOTE],
      mode: "autonomous-delivery",
      home: HOME,
      validations: new Map([["issues", VALIDATED]]),
    });
    expect(admission.config.servers.issues).toEqual({
      type: "remote",
      pool: false,
      url: "https://issues.example.test/mcp",
      oauth: {
        auth_server_metadata_url: VALIDATED.metadataUrl,
        client_id: "keiko",
        scope: "issues.read",
      },
    });
    expect(admission.config.servers.tracker).toMatchObject({ oauth: false });
    expect(admission.oauth).toEqual(
      new Map([
        [
          "issues",
          {
            url: "https://issues.example.test/mcp",
            oauth: { issuer: ISSUER, clientId: "keiko", scope: "issues.read" },
            metadataUrl: VALIDATED.metadataUrl,
            authorizationEndpoint: VALIDATED.authorizationEndpoint,
          },
        ],
      ]),
    );
  });

  it.each([
    [
      "an issuer that did not validate",
      new Map<string, McpOAuthIssuerValidation>([
        ["issues", { ok: false, reason: "issuer-mismatch" }],
      ]),
    ],
    ["no validation at all", undefined],
  ] as const)("leaves out a server with OAuth for %s, and its tools", (_label, validations) => {
    const admission = openCodeNativeMcpAdmission({
      servers: [AUTHORIZED_REMOTE],
      mode: "autonomous-delivery",
      home: HOME,
      ...(validations === undefined ? {} : { validations }),
    });
    expect(admission.config).toEqual({ servers: {} });
    expect(admission.grants.actions.size).toBe(0);
    expect(admission.oauth.size).toBe(0);
  });

  // #3903 AC3: a credentialed server is reached through Keiko's relay; the run never holds the secret.
  it("binds a credentialed remote server to its relay, with no credential in the binding", () => {
    const credentialed: McpServerDefinition = {
      ...REMOTE,
      name: "wiki",
      transport: {
        kind: "remote",
        url: "https://wiki.example.test/mcp",
        headers: { Authorization: { secretEnv: "KEIKO_MCP_SECRET_WIKI", prefix: "Bearer " } },
      },
    };
    const relay = {
      url: "http://127.0.0.1:1983/api/coding-sidecar/mcp/relay-id",
      capability: "relay-capability",
    };
    expect(mcpServersNeedingRelay([credentialed, REMOTE, LOCAL], "autonomous-delivery")).toEqual([
      credentialed,
    ]);
    expect(mcpServersNeedingRelay([credentialed], "supervised-coding")).toEqual([]);
    const relayed = openCodeNativeMcpAdmission({
      servers: [credentialed],
      mode: "autonomous-delivery",
      home: HOME,
      relays: new Map([["wiki", relay]]),
    });
    expect(relayed.config.servers).toEqual({
      wiki: {
        type: "remote",
        pool: false,
        url: relay.url,
        oauth: false,
        headers: { "X-Keiko-CSRF": "1", "X-Keiko-Mcp-Relay": "relay-capability" },
      },
    });
    expect(JSON.stringify(relayed.config)).not.toContain("KEIKO_MCP_SECRET_WIKI");
    expect(relayed.grants.servers.get("wiki")).toEqual({ remote: true });
    // Without a bound relay (its secret unset) the server and its tools stay out.
    const unbound = openCodeNativeMcpAdmission({
      servers: [credentialed],
      mode: "autonomous-delivery",
      home: HOME,
    });
    expect(unbound.config.servers).toEqual({});
    expect(unbound.grants.actions.size).toBe(0);
  });

  it("validates only the enabled remote servers with OAuth a Full access run would use", () => {
    const servers = [
      LOCAL,
      REMOTE,
      AUTHORIZED_REMOTE,
      { ...AUTHORIZED_REMOTE, name: "off", enabled: false },
    ];
    expect(
      mcpServersNeedingIssuerValidation(servers, "autonomous-delivery").map(({ name }) => name),
    ).toEqual(["issues"]);
    expect(mcpServersNeedingIssuerValidation(servers, "supervised-coding")).toEqual([]);
  });

  it("admits nothing of a disabled server", () => {
    const { config, grants } = openCodeNativeMcpAdmission({
      servers: [{ ...LOCAL, enabled: false }],
      mode: "autonomous-delivery",
      home: HOME,
    });
    expect(config).toEqual({ servers: {} });
    expect(grants.actions.size).toBe(0);
  });

  it("puts the MCP servers on the server-owned binding, an empty set when there are none", () => {
    const geometry = {
      maxInputTokens: 100_000,
      maxOutputTokens: 8_000,
      contextWindowTokens: 131_072,
    };
    const owned = (mcp?: { readonly servers: Readonly<Record<string, unknown>> }): unknown => {
      const profile = buildOpenCodeLaunchProfile({
        toolProfile: "native",
        executable: "/opt/opencode",
        stateRoot: "/private/state/run-1",
        contextGeometry: geometry,
        mode: "supervised-coding",
        ...(mcp === undefined ? {} : { mcp }),
      });
      if (!profile.ok) throw new Error("expected a profile");
      return (JSON.parse(profile.env.OPENCODE_CONFIG_CONTENT ?? "{}") as { mcp: unknown }).mcp;
    };
    // Owner decision 2026-12-12: every binding carries the patient start and listing bounds.
    expect(owned()).toEqual({ servers: {}, timeout: OPENCODE_MCP_TIMEOUT });
    // Never below the patient bounds, and the startup outlasts the relay's one connect deadline.
    expect(OPENCODE_MCP_TIMEOUT.catalog).toBeGreaterThanOrEqual(120_000);
    expect(OPENCODE_MCP_TIMEOUT.startup).toBeGreaterThan(MCP_EXTERNAL_CONNECT_TIMEOUT_MS);
    expect(Object.keys(OPENCODE_MCP_TIMEOUT).sort()).toEqual(["catalog", "startup"]);
    const { config } = openCodeNativeMcpAdmission({
      servers: [LOCAL],
      mode: "supervised-coding",
      home: HOME,
    });
    expect(owned(config)).toEqual({ ...config, timeout: OPENCODE_MCP_TIMEOUT });
  });
});

describe("the MCP servers whose processes run inside the sidecar (#4698 review)", () => {
  const DISABLED: McpServerDefinition = { ...LOCAL, name: "off", enabled: false };

  it("names only the enabled local servers the sidecar starts itself", () => {
    for (const platform of ["darwin", "linux"] as const) {
      const servers = [LOCAL, REMOTE, DISABLED];
      expect(sidecarExecutedMcpServers({ hostManaged: false, servers, platform })).toEqual([LOCAL]);
    }
  });

  it("names none when the host runs the configured servers behind its relay", () => {
    const servers = [LOCAL, REMOTE];
    expect(sidecarExecutedMcpServers({ hostManaged: true, servers, platform: "darwin" })).toEqual(
      [],
    );
  });

  it("names none where no launcher scrubs a local server's environment", () => {
    expect(
      sidecarExecutedMcpServers({ hostManaged: false, servers: [LOCAL], platform: "win32" }),
    ).toEqual([]);
  });
});
