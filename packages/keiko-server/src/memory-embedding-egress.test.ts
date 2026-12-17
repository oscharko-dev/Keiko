import { describe, expect, it } from "vitest";

import {
  isInTenantEndpoint,
  memoryEmbeddingEgressRefusal,
  memoryTextEgressConcern,
} from "./memory-embedding-egress.js";

const EXTERNAL = "https://gateway.example.test/v1";
const SECRET = `key ${["sk-", "abcdefghijklmnopqrstuvwxyz12345"].join("")}`;

describe("isInTenantEndpoint", () => {
  it.each([
    "http://localhost:4000/v1",
    "http://embed.localhost/v1",
    "http://embed.local/v1",
    "http://embed.internal/v1",
    "http://127.0.0.1:4000/v1",
    "http://10.1.2.3/v1",
    "http://172.16.0.1/v1",
    "http://172.31.255.255/v1",
    "http://192.168.1.10/v1",
    "http://[::1]:4000/v1",
    "http://[fd00::1]/v1",
    "http://[fe80::1]/v1",
  ])("reads %s as inside the tenant", (url) => {
    expect(isInTenantEndpoint(url)).toBe(true);
  });

  it.each([
    EXTERNAL,
    "http://172.32.0.1/v1",
    "http://192.169.0.1/v1",
    "http://8.8.8.8/v1",
    "http://[2001:db8::1]/v1",
    "http://localhost.example.test/v1",
    "not a url",
    "",
  ])("reads %j as outside the tenant", (url) => {
    expect(isInTenantEndpoint(url)).toBe(false);
  });
});

describe("memoryTextEgressConcern", () => {
  it.each([
    ["ordinary text", "The user prefers tables", null],
    ["an email address", "Reach me at alice@example.com", "tenant-only"],
    ["a telephone number", "Call +49 30 1234 5678", "tenant-only"],
    ["a secret", SECRET, "secret"],
    ["a health word, which no longer matters", "The user has a doctor's appointment", null],
  ])("reads %s", (_, text, concern) => {
    expect(memoryTextEgressConcern(text)).toBe(concern);
  });

  it("reads a deployment-denied category as a secret", () => {
    const policy = {
      deniedCategoryMatchers: [{ category: "project-x", matchers: [/project x/iu] }],
    };
    expect(memoryTextEgressConcern("We work on Project X", policy)).toBe("secret");
  });
});

describe("memoryEmbeddingEgressRefusal", () => {
  it("lets ordinary text go anywhere", () => {
    expect(memoryEmbeddingEgressRefusal("The user prefers tables", EXTERNAL)).toBeNull();
  });

  it("keeps a tenant-only text inside the tenant", () => {
    const text = "Reach me at alice@example.com";
    expect(memoryEmbeddingEgressRefusal(text, EXTERNAL)).toBe("outside-tenant");
    expect(memoryEmbeddingEgressRefusal(text, "http://127.0.0.1:4000/v1")).toBeNull();
  });

  it("keeps a secret off every provider", () => {
    expect(memoryEmbeddingEgressRefusal(SECRET, EXTERNAL)).toBe("secret");
    expect(memoryEmbeddingEgressRefusal(SECRET, "http://127.0.0.1:4000/v1")).toBe("secret");
  });
});
