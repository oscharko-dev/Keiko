import { expect, it } from "vitest";
import {
  checkProperty,
  propertySettings,
  type Random,
} from "../../../../tests/support/property-testing.js";
import { classifyWorkspaceRemoteHost, githubWorkspaceRepository } from "./workspaceRemote.js";

function repository(r: Random): string {
  return `Team-${String(r.integer(1, 2000))}/Project_${String(r.integer(1, 2000))}`;
}

it("preserves repository identity across supported GitHub remote forms", async () => {
  const name = "supported GitHub remote forms preserve the exact repository name";
  let accepted = 0;
  await checkProperty({
    name,
    generate: (r) => ({ slug: repository(r), root: `git-${String(r.integer(1, 20))}` }),
    property: ({ slug, root }) => {
      const supported = [
        ["https://github.com", `HTTPS://GITHUB.COM:443/${slug}.git`],
        ["https://github.com", `git@github.com:${slug}.git`],
        ["https://github.com", `ssh://git@github.com:22/${slug}`],
        ["https://github.com", `git://github.com:9418/${slug}`],
        ["https://region.ghe.com", `https://region.ghe.com/${slug}`],
        [`https://forge.example:8443/${root}`, `https://forge.example:8443/${root}/${slug}.git`],
      ] as const;
      for (const [instance, remote] of supported) {
        expect(githubWorkspaceRepository(remote, instance)).toBe(slug);
        accepted++;
      }
    },
  });
  expect(accepted).toBe(6 * propertySettings({ name }).runs);
});

it("refuses other GitHub host, port, mount and path identities", async () => {
  const name = "workspace remotes cannot change the approved instance or normalize a path";
  let refused = 0;
  await checkProperty({
    name,
    generate: (r) => ({
      slug: repository(r),
      port: r.integer(1024, 65_535),
      root: `git-${String(r.integer(1, 100))}`,
    }),
    property: ({ slug, port, root }) => {
      const rejected = [
        "",
        `https://forge.example.evil/${root}/${slug}.git`,
        `https://forge.example:${String(port)}/${root}/${slug}.git`,
        `https://forge.example/${root}-other/${slug}.git`,
        `https://forge.example/${root}/stray/../${slug}.git`,
        `https://forge.example/${root}/%2e/${slug}.git`,
        `https://forge.example/${root}//${slug}.git`,
        `https://operator@forge.example/${root}/${slug}.git`,
        `https://forge.example/${root}/${slug}.git?x=1`,
      ];
      for (const remote of rejected) {
        expect(githubWorkspaceRepository(remote, `https://forge.example/${root}`)).toBeUndefined();
        refused++;
      }
    },
  });
  expect(refused).toBe(9 * propertySettings({ name }).runs);
});

it("classifies DNS host aliases without widening verified repository identity", async () => {
  const name = "GitHub DNS aliases are recognized for refusal before credential binding";
  await checkProperty({
    name,
    generate: (random) => repository(random),
    property: (slug) => {
      expect(classifyWorkspaceRemoteHost(`HTTPS://GITHUB.COM/${slug}.git`)).toEqual({
        kind: "host",
        hostname: "github.com",
      });
      expect(
        githubWorkspaceRepository(`HTTPS://GITHUB.COM/${slug}.git`, "https://github.com"),
      ).toBe(slug);
      for (const remote of [
        `https://github.com./${slug}.git`,
        `https://ＧＩＴＨＵＢ．ＣＯＭ/${slug}.git`,
        `ssh://git@ｇｉｔｈｕｂ。ｃｏｍ/${slug}.git`,
        `git@github.com.:${slug}.git`,
      ]) {
        expect(classifyWorkspaceRemoteHost(remote)).toEqual({
          kind: "host",
          hostname: "github.com",
        });
        expect(githubWorkspaceRepository(remote, "https://github.com")).toBeUndefined();
      }
    },
  });
});

it("recognizes no host where Git and a URL parser would read different ones", async () => {
  const name = "an ambiguous URL authority names no host";
  let checked = 0;
  await checkProperty({
    name,
    generate: (random) => ({
      slug: repository(random),
      login: `user${String(random.integer(1, 99))}`,
    }),
    property: ({ slug, login }) => {
      // Positive control: one plain or escaped login before the host is read as Git reads it.
      for (const remote of [
        `https://${login}@github.com/${slug}.git`,
        `https://${login}%40example.invalid@github.com/${slug}.git`,
        `ssh://${login}@github.com/${slug}.git`,
      ]) {
        expect(classifyWorkspaceRemoteHost(remote)).toEqual({
          kind: "host",
          hostname: "github.com",
        });
      }
      for (const remote of [
        `https://evil.example\\@github.com/${slug}.git`,
        `https://${login}@b\\@github.com/${slug}.git`,
        `https://${login}@evil.example@github.com/${slug}.git`,
        `https://git%68ub.com/${slug}.git`,
        `https://github.com\\.evil.example/${slug}.git`,
        // ssh reads everything before the first "/" as written and contacts the host after the
        // last "@"; a URL parser ends the host at "?" or "#" and keeps "%40" as text.
        `ssh://gitlab.example?${login}@github.com/${slug}.git`,
        `ssh://gitlab.example#${login}@github.com/${slug}.git`,
        `ssh://${login}#@github.com/${slug}.git`,
        `ssh://github.com%40evil.example/${slug}.git`,
        `git+ssh://${login}@a@github.com/${slug}.git`,
      ]) {
        expect(classifyWorkspaceRemoteHost(remote)).toEqual({ kind: "unrecognized" });
        checked++;
      }
    },
  });
  expect(checked).toBe(10 * propertySettings({ name }).runs);
});
