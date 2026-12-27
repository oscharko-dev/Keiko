import { describe, expect, it } from "vitest";
import {
  checkProperty,
  propertySettings,
  type Generator,
} from "../../../tests/support/property-testing.js";
import { noProxyMatches } from "./http.js";

// Properties of the NO_PROXY rule parser (FU-1219-05.3): a port stays apart from the host it
// qualifies, an IPv6 rule names one address however it is written, and a malformed bracketed rule
// matches nothing. Each calls `noProxyMatches`, never a copy of its parsing.

const PORTS: Generator<readonly [number, number]> = (random) => {
  const first = random.integer(1, 65_535);
  const second = random.integer(1, 65_535);
  return [first, first === second ? (first % 65_535) + 1 : second];
};

// Half of the groups are zero, so an address usually has the zero run that `::` shortens.
const HEXTET: Generator<number> = (random) =>
  random.integer(0, 1) === 0 ? 0 : random.integer(0, 0xffff);

// One address in its longest form (`0000:00ab:…`) and with its leading zeros dropped.
const IPV6: Generator<readonly [string, string]> = (random) => {
  const groups = Array.from({ length: 8 }, () => HEXTET(random).toString(16));
  return [groups.map((group) => group.padStart(4, "0")).join(":"), groups.join(":")];
};

const LABEL_CHARACTERS = [
  "a",
  "b",
  "c",
  "d",
  "e",
  "f",
  "g",
  "h",
  "i",
  "j",
  "0",
  "1",
  "2",
  "3",
] as const;

const LABEL: Generator<string> = (random) =>
  Array.from({ length: random.integer(1, 8) }, () => random.pick(LABEL_CHARACTERS)).join("");

const matches = (rule: string, url: string): boolean => noProxyMatches(new URL(url), [rule]);

describe("noProxyMatches properties", () => {
  it("keeps a rule's port apart from its host", async () => {
    await checkProperty({
      name: "no-proxy host:port differs by port",
      generate: (random) => ({ label: LABEL(random), ports: PORTS(random) }),
      property: ({ label, ports: [rulePort, otherPort] }) => {
        const host = `${label}.example.test`;
        expect(
          matches(`${host}:${String(rulePort)}`, `http://${host}:${String(rulePort)}/`),
          "the named port must match",
        ).toBe(true);
        expect(
          matches(`${host}:${String(rulePort)}`, `http://${host}:${String(otherPort)}/`),
          "another port must not match",
        ).toBe(false);
        expect(
          matches(`example.test:${String(rulePort)}`, `http://${host}:${String(rulePort)}/`),
          "a plain name:port rule must not reach subdomains",
        ).toBe(false);
      },
      ...propertySettings({ name: "no-proxy host:port differs by port" }),
    });
  });

  it("reads an IPv6 rule as one address in every spelling", async () => {
    await checkProperty({
      name: "no-proxy ipv6 spellings",
      generate: (random) => ({ address: IPV6(random), ports: PORTS(random) }),
      property: ({ address: spellings, ports: [rulePort, otherPort] }) => {
        const target = `http://[${spellings[1]}]:${String(rulePort)}/`;
        for (const address of spellings) {
          for (const rule of [address, `[${address}]`, `[${address}]:${String(rulePort)}`]) {
            expect(matches(rule, target), `rule ${rule} must match ${target}`).toBe(true);
          }
        }
        expect(
          matches(`[${spellings[0]}]:${String(otherPort)}`, target),
          "another port must not match",
        ).toBe(false);
      },
      ...propertySettings({ name: "no-proxy ipv6 spellings" }),
    });
  });

  it("never lets a malformed bracketed rule match an ordinary host", async () => {
    await checkProperty({
      name: "no-proxy malformed brackets",
      generate: (random) => ({
        inner: random.pick(["*", ".", "*.", "x", "::g", "1.2.3.4", LABEL(random)]),
        label: LABEL(random),
      }),
      property: ({ inner, label }) => {
        expect(
          matches(`[${inner}]`, `https://${label}.example.test/`),
          `[${inner}] must match nothing`,
        ).toBe(false);
      },
      ...propertySettings({ name: "no-proxy malformed brackets" }),
    });
  });
});
