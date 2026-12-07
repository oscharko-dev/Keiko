import { expect, it } from "vitest";
import { checkProperty, propertySettings } from "../../../tests/support/property-testing.js";
import { gitHubCredentialResetArgs } from "./network-credentials.js";

const HOSTED_RESETS = [
  "-c",
  "credential.http://github.com.helper=",
  "-c",
  "credential.https://github.com.helper=",
  "-c",
  "credential.http://*.ghe.com.helper=",
  "-c",
  "credential.https://*.ghe.com.helper=",
];

it("keeps canonical origin resets unique across GitHub instance forms and port boundaries", async () => {
  const name = "GitHub origin resets use one inert option per scheme and distinct authority";
  let exercisedAuthorities = 0;
  await checkProperty({
    name,
    generate: (random) => ({
      label: `enterprise_${String(random.integer(1, 10_000))}`,
      port: random.integer(1024, 65_534),
    }),
    property: ({ label, port }) => {
      const host = `${label}.example`;
      const instanceUrls = [
        `HTTPS://${host.toUpperCase()}:443/github`,
        `https://${host}/another-mount`,
        `https://${host}:1/github`,
        `https://${host}:65535/github`,
        `https://[::1]:${String(port)}/github`,
        `https://${label}.münchen.example:${String(port)}/github`,
        "https://GITHUB.COM:443/",
      ];
      const authorities = [
        host,
        `${host}:1`,
        `${host}:65535`,
        `[::1]:${String(port)}`,
        `${label}.xn--mnchen-3ya.example:${String(port)}`,
      ];
      const expected = authorities.flatMap((authority) => [
        "-c",
        `credential.http://${authority}.helper=`,
        "-c",
        `credential.https://${authority}.helper=`,
      ]);
      expect(gitHubCredentialResetArgs(instanceUrls)).toEqual([...HOSTED_RESETS, ...expected]);
      exercisedAuthorities += authorities.length;
    },
  });
  expect(exercisedAuthorities).toBe(5 * propertySettings({ name }).runs);
});

it("refuses malformed origin authorities before constructing Git configuration arguments", async () => {
  const name = "malformed GitHub origins cannot turn into Git config assignments";
  let refused = 0;
  await checkProperty({
    name,
    generate: (random) => ({
      host: `server-${String(random.integer(1, 10_000))}.example`,
      invalidPort: random.integer(65_536, 100_000),
    }),
    property: ({ host, invalidPort }) => {
      for (const remote of [
        `http://${host}/github`,
        `https://${host}:${String(invalidPort)}/github`,
        `https://${host}:-1/github`,
        `https://operator@${host}/github`,
        `https://@${host}/github`,
        `https://${host}/github?`,
        `https://${host}/github#`,
        `https://${host}=untrusted/github`,
        `https://${host}\n/github`,
        `https:/${host}/github`,
      ]) {
        expect(gitHubCredentialResetArgs([`https://${host}/valid`, remote])).toBeUndefined();
        refused += 1;
      }
    },
  });
  expect(refused).toBe(10 * propertySettings({ name }).runs);
});
