// TEST-ONLY support for the authenticated app-session channel (ADR-0141 D7).
//
// This file is excluded from the package build (`**/_support.ts` in tsconfig), so it is never
// compiled into `dist`, never shipped, and — because it is outside the compiled program — a
// production source file cannot import it without breaking the build. That is the structural
// guarantee that the deterministic CI pairing fake, which mints read authority, is unreachable from
// production composition. It is injected only at the `options.sessionPairingPort` seam by tests.
// The root typecheck (`packages/*/src/**/*.ts`) still type-checks this file, so its helpers stay honest.

import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildCspHeader } from "../csp.js";
import { buildUiHandlerDeps, type UiHandlerDeps } from "../deps.js";
import type { ServerDiagnosticSink } from "../diagnostics-log.js";
import { UI_HOST } from "../server.js";
import { createInMemoryUiStore } from "../store/index.js";
import { startUiTestServer } from "../ui-test-server/_support.js";
import type { CodingAppSessionChannelContent } from "./channelContract.js";
import { APP_SESSION_COOKIE_NAME } from "./sessionCookie.js";
import {
  createCodingAppSessionChannel,
  type CodingAppSessionContentSource,
  type CodingAppSessionChannel,
} from "./sessionChannel.js";
import {
  SESSION_PAIRING_DENIED,
  isWellFormedSessionPairingAttestation,
  type SessionPairingAttestation,
  type SessionPairingDecision,
  type SessionPairingPort,
} from "./sessionPairingPort.js";
import type { LauncherBrowser } from "./launcherBrowser.js";
import {
  createSessionRegistry,
  type AppSession,
  type SessionRegistryDeps,
} from "./sessionRegistry.js";

export interface FakeSessionPairingPortOptions {
  readonly principalLabel?: string;
  /** Predicate over the (already well-formed) attestation; default approves everything. */
  readonly shouldApprove?: (attestation: SessionPairingAttestation) => boolean;
}

/**
 * Deterministic CI pairing authority. Approves any well-formed attestation (or per `shouldApprove`)
 * so the channel is testable without a real launcher. Never constructed by production composition.
 */
export function createFakeSessionPairingPort(
  options: FakeSessionPairingPortOptions = {},
): SessionPairingPort {
  const principalLabel = options.principalLabel ?? "test-operator";
  const shouldApprove = options.shouldApprove ?? ((): boolean => true);
  return {
    attest: (attestation: SessionPairingAttestation): SessionPairingDecision => {
      if (!isWellFormedSessionPairingAttestation(attestation)) return SESSION_PAIRING_DENIED;
      return shouldApprove(attestation)
        ? { outcome: "approved", principalLabel }
        : SESSION_PAIRING_DENIED;
    },
  };
}

// KEIKO-0742: isValidPairingClaim now requires a 64-character lowercase hex HMAC-SHA256 digest
// (the shape the launcher actually emits). Bumping the fixture from "fake-claim" so it satisfies
// the structural gate the well-formed-attestation guard applies before the port even sees it.
const FAKE_PAIRING_CLAIM = "0123456789abcdef".repeat(4);

/** A well-formed pairing request body the fake port accepts. */
export function fakePairingRequestBody(
  overrides: Partial<SessionPairingAttestation> = {},
): SessionPairingAttestation {
  return {
    requestId: overrides.requestId ?? "req_fake_pairing",
    issuedAtMs: overrides.issuedAtMs ?? 1,
    claim: overrides.claim ?? FAKE_PAIRING_CLAIM,
  };
}

/** An in-memory paired session for tests exercising an already connected browser. */
export function createPairedBrowserFixture(registryDeps?: SessionRegistryDeps): {
  readonly channel: CodingAppSessionChannel;
  readonly cookie: string;
  readonly fetch: (input: string | URL, init?: RequestInit) => Promise<Response>;
} {
  const channel = createCodingAppSessionChannel({
    registry: createSessionRegistry(registryDeps),
    pairingPort: createFakeSessionPairingPort(),
  });
  const pairing = channel.pair(fakePairingRequestBody());
  if (!pairing.paired) throw new Error("Could not pair test browser");
  const cookie = `${APP_SESSION_COOKIE_NAME}=${pairing.cookieToken}`;
  const platformFetch = globalThis.fetch;
  return {
    channel,
    cookie,
    fetch: (input, init): Promise<Response> => {
      const url = new URL(input);
      if (url.protocol !== "http:" || url.hostname !== UI_HOST)
        throw new Error("The paired browser fixture only sends cookies to the local UI server.");
      const headers = new Headers(init?.headers);
      if (!headers.has("Cookie")) headers.set("Cookie", cookie);
      return platformFetch(url, { ...init, headers });
    },
  };
}

/** A content source returning a fixed bounded payload to any paired session (journey canary). */
export function createStaticContentSource(
  content: CodingAppSessionChannelContent,
): CodingAppSessionContentSource {
  return { contentFor: (_session: AppSession): CodingAppSessionChannelContent => content };
}

export interface AppSessionTestServerOptions {
  readonly launcherBrowser?: LauncherBrowser | undefined;
  readonly sessionPairingPort?: SessionPairingPort | undefined;
  readonly contentSource?: CodingAppSessionContentSource | undefined;
  /** Injected diagnostic sink, e.g. to observe the KEIKO-0838 pairing-denial aggregate directly. */
  readonly diagnostics?: ServerDiagnosticSink | undefined;
}

export interface AppSessionTestServer {
  readonly baseUrl: string;
  readonly deps: UiHandlerDeps;
  readonly close: () => Promise<void>;
}

function tempDir(prefix: string): string {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

/**
 * Compose the real BFF (production `buildUiHandlerDeps`) with the injected pairing/content seams and
 * bind it on an ephemeral loopback port; the server-deps port is patched to the bound port so the
 * loopback-authority host check (`isAllowedHost`) matches without a racy close-then-rebind.
 */
export async function startAppSessionTestServer(
  options: AppSessionTestServerOptions = {},
): Promise<AppSessionTestServer> {
  const staticRoot = tempDir("app-session-static-");
  const deps = buildUiHandlerDeps({
    configPath: undefined,
    evidenceDir: tempDir("app-session-evidence-"),
    env: {},
    store: createInMemoryUiStore(),
    sessionPairingPort: options.sessionPairingPort,
    launcherBrowser: options.launcherBrowser,
    codingAppSessionContentSource: options.contentSource,
    diagnostics: options.diagnostics,
  });
  const started = await startUiTestServer({
    staticRoot,
    csp: buildCspHeader([]),
    handlerDeps: deps,
  });
  const { port, server } = started;
  return {
    baseUrl: `http://${UI_HOST}:${String(port)}`,
    deps,
    close: async (): Promise<void> => {
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
      await deps.dispose?.();
    },
  };
}

/** The channel route paths, so tests never hard-code and drift from the mounted group. */
export const APP_SESSION_PATHS = {
  pair: "/api/coding-workbench/app-session/pair",
  channel: "/api/coding-workbench/app-session/channel",
  stream: "/api/coding-workbench/app-session/channel/stream",
  rotate: "/api/coding-workbench/app-session/rotate",
  signOut: "/api/coding-workbench/app-session/sign-out",
} as const;

/** Extract the `name=value` app-session cookie pair from a response's `Set-Cookie`, if present. */
export function extractSessionCookie(response: Response): string | undefined {
  for (const cookie of response.headers.getSetCookie()) {
    const pair = cookie.split(";", 1)[0]?.trim() ?? "";
    if (
      pair.startsWith(`${APP_SESSION_COOKIE_NAME}=`) &&
      pair.length > APP_SESSION_COOKIE_NAME.length + 1
    ) {
      return pair;
    }
  }
  return undefined;
}

/** Headers for a state-changing POST: CSRF envelope + JSON content type, plus an optional cookie. */
export function postHeaders(cookie?: string): Record<string, string> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "x-keiko-csrf": "1",
  };
  if (cookie !== undefined) headers.cookie = cookie;
  return headers;
}
