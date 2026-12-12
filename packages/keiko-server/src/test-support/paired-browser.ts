import { UI_HOST } from "@oscharko-dev/keiko-contracts/runtime/bff-wire";
import { APP_SESSION_COOKIE_NAME } from "../coding-app-session/sessionCookie.js";
import {
  createCodingAppSessionChannel,
  type CodingAppSessionChannel,
} from "../coding-app-session/sessionChannel.js";
import {
  createSessionRegistry,
  type SessionRegistryDeps,
} from "../coding-app-session/sessionRegistry.js";

/** An in-memory paired session for an already connected test browser. */
export function createPairedBrowserFixture(registryDeps?: SessionRegistryDeps): {
  readonly channel: CodingAppSessionChannel;
  readonly cookie: string;
  /** A second, independent browser session on the same registry. */
  readonly mintCookie: () => string;
  readonly fetch: (input: string | URL, init?: RequestInit) => Promise<Response>;
} {
  const registry = createSessionRegistry(registryDeps);
  const channel = createCodingAppSessionChannel({ registry });
  const { cookieToken } = registry.mint("test-operator");
  const cookie = `${APP_SESSION_COOKIE_NAME}=${cookieToken}`;
  const platformFetch = globalThis.fetch;
  return {
    channel,
    cookie,
    mintCookie: (): string =>
      `${APP_SESSION_COOKIE_NAME}=${registry.mint("test-operator").cookieToken}`,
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
