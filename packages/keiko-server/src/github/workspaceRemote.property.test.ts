import { expect, it } from "vitest";
import {
  checkProperty,
  propertySettings,
  type Random,
} from "../../../../tests/support/property-testing.js";
import { githubWorkspaceRepository } from "./workspaceRemote.js";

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
