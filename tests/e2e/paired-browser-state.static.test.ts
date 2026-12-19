import { describe, expect, it } from "vitest";
import { pairedSessionCookiePath } from "./support/paired-browser-state.js";

describe("release lab paired-session cookie", () => {
  it("requires the workspace cookie for a checkout and current releases", () => {
    expect(pairedSessionCookiePath()).toBe("/api/workspace");
    expect(pairedSessionCookiePath("1.5.16")).toBe("/api/workspace");
    expect(pairedSessionCookiePath("1.5.16-rc.2")).toBe("/api/workspace");
  });

  it("requires the old chat cookie on releases before the workspace boundary", () => {
    expect(pairedSessionCookiePath("1.5.15")).toBe("/api/chats");
    expect(pairedSessionCookiePath("1.4.1016")).toBe("/api/chats");
  });
});
