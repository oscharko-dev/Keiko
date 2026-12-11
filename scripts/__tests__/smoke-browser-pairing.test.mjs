// The installed smokes present the app-session cookie the way a browser does (RFC 6265 5.1.4): only
// where an issued, live projection's Path covers the request. The issued set comes from the
// server's own serializer, so a narrowed projection that stops covering a smoke route fails here.
import { describe, expect, it } from "vitest";

import {
  APP_SESSION_ACTIVE_COOKIE_COUNT,
  serializeSessionCookies,
} from "../../packages/keiko-server/dist/coding-app-session/sessionCookie.js";
import { cookieForPath, liveSessionCookies } from "../lib/smoke-browser-pairing.mjs";

const issued = liveSessionCookies(
  serializeSessionCookies("token-a", { secure: false, maxAgeSeconds: 3600 }),
);

describe("smoke browser cookie scoping", () => {
  it("keeps only the live projections, never an expired retirement", () => {
    expect(issued).toHaveLength(APP_SESSION_ACTIVE_COOKIE_COUNT);
    expect(issued.map(({ path }) => path)).not.toContain("/api");
  });

  it("covers the routes the installed smokes exercise", () => {
    for (const route of ["/api/memory", "/api/projects", "/api/coding-workbench/runs"]) {
      expect(cookieForPath(issued, route)).toBe("keiko_coding_app_session=token-a");
    }
  });

  it("sends nothing where no projection's Path covers the request", () => {
    const narrow = liveSessionCookies([
      "keiko_coding_app_session=token-b; Path=/api/coding-workbench; HttpOnly; Max-Age=60",
    ]);
    expect(cookieForPath(narrow, "/api/memory")).toBeUndefined();
    expect(cookieForPath(narrow, "/api/coding-workbenchx")).toBeUndefined();
    expect(cookieForPath(narrow, "/api/coding-workbench/runs")).toBe(
      "keiko_coding_app_session=token-b",
    );
  });

  it("drops cookies without a path, with an empty value or with no remaining lifetime", () => {
    expect(
      liveSessionCookies([
        "keiko_coding_app_session=token-c; HttpOnly",
        "keiko_coding_app_session=; Path=/api; Max-Age=0",
        "keiko_coding_app_session=token-d; Path=/api/memory; Max-Age=0",
        "other=token-e; Path=/api",
      ]),
    ).toEqual([]);
  });
});
