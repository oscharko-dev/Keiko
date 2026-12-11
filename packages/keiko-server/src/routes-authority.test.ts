import { describe, expect, it } from "vitest";
import { API_ROUTES, humanRouteTable, type RouteAuthority, type RouteResult } from "./routes.js";

const handler = (): RouteResult => ({ status: 204, body: null });

function routesWith(authority: RouteAuthority): readonly string[] {
  return API_ROUTES.filter((route) => route.authority === authority)
    .map((route) => `${route.method} ${route.pattern}`)
    .sort();
}

describe("route table authority", () => {
  it("classifies an entry without its own authority as human and keeps a declared one", () => {
    const table = humanRouteTable([
      { method: "GET", pattern: "/a", handler },
      { authority: "runtime", method: "POST", pattern: "/b", handler },
      { authority: "public", method: "GET", pattern: "/c", handler },
    ]);
    expect(table.map((route) => route.authority)).toEqual(["human", "runtime", "public"]);
  });

  it("dispatches no unclassified route", () => {
    for (const route of API_ROUTES) {
      expect(["human", "runtime", "public"]).toContain(route.authority);
    }
  });

  it("opens only the app-session bootstrap and the health probe without a browser session", () => {
    expect(routesWith("public")).toEqual([
      "GET /api/coding-workbench/app-session/browser",
      "GET /api/health",
      "POST /api/coding-workbench/app-session/browser/challenge",
      "POST /api/coding-workbench/app-session/browser/prove",
      "POST /api/coding-workbench/app-session/browser/request",
      "POST /api/coding-workbench/app-session/local-session",
      "POST /api/coding-workbench/app-session/open-browser",
      "POST /api/coding-workbench/app-session/pair",
      "POST /api/coding-workbench/app-session/pairing-failure",
      "POST /api/coding-workbench/app-session/sign-out",
    ]);
  });

  it("leaves only run-capability routes to native runtimes", () => {
    for (const route of routesWith("runtime")) {
      expect(route).toMatch(/^[A-Z]+ \/api\/coding-sidecar\//u);
    }
    expect(routesWith("runtime").length).toBeGreaterThan(0);
  });
});
