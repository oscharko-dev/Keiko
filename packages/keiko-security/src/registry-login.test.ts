import { describe, expect, it } from "vitest";
import {
  checkRegistryLogin,
  RegistryLoginRefusal,
  registryLoginTransport,
} from "./registry-login.js";

describe("registry sign-in transport", () => {
  const internal = new URL("http://gateway.test/npm/");
  it.each([
    "127.0.0.1",
    "10.1.1.1",
    "100.64.0.1",
    "172.16.0.1",
    "192.168.0.1",
    "[::1]",
    "[fd00::1]",
    "[::ffff:10.1.1.1]",
  ])("admits a direct connection to %s", (host) => {
    expect(registryLoginTransport(new URL(`http://${host}/`), false)).toBe("internal-http");
  });
  it.each([
    "192.0.2.1",
    "172.32.0.1",
    "169.254.169.254",
    "169.254.2.1",
    "[ff02::1]",
    "[fe80::1]",
    "[::]",
    "[2001:db8::1]",
    "[::ffff:c000:201]",
  ])("refuses a login to %s", (host) => {
    expect(registryLoginTransport(new URL(`http://${host}/`), false)).toBe("https-required");
  });
  it("observes only an HTTP login and rejects before dispatch", () => {
    const seen: string[] = [];
    const observe = (kind: string): void => {
      seen.push(kind);
    };
    checkRegistryLogin(new URL("https://registry.test"), true, [], observe);
    checkRegistryLogin(internal, false, ["fd00::1"], observe);
    expect(() => {
      checkRegistryLogin(internal, true, [], observe);
    }).toThrow(RegistryLoginRefusal);
    expect(seen).toEqual(["internal-http", "https-required"]);
  });
  it("uses the actual route and all the answers pinned to this connection", () => {
    expect(registryLoginTransport(internal, false)).toBe("resolve");
    expect(registryLoginTransport(internal, true)).toBe("https-required");
    expect(registryLoginTransport(internal, false, ["10.0.1.1", "::1"])).toBe("internal-http");
    for (const answers of [[], ["bad"], ["10.0.1.1", "192.0.2.1"], ["192.0.2.1"]]) {
      expect(registryLoginTransport(internal, false, answers)).toBe("https-required");
    }
    expect(registryLoginTransport(new URL("http://localhost"), false, ["192.0.2.1"])).toBe(
      "https-required",
    );
    expect(registryLoginTransport(new URL("https://gateway.test"), true)).toBe("https");
  });
});
