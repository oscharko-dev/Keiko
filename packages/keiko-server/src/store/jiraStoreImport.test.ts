import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const probe = `
import { registerHooks } from "node:module";

let providerLoaded = false;
const hook = registerHooks({
  resolve(specifier, context, nextResolve) {
    const result = nextResolve(specifier, context);
    if (result.url.endsWith("/jira-provider/jiraManagedProvider.js")) providerLoaded = true;
    return result;
  },
});

try {
  const { createInMemoryUiStore } = await import(process.argv[1]);
  const storeLoadedWithoutProvider = typeof createInMemoryUiStore === "function" && !providerLoaded;
  await import("@oscharko-dev/keiko-connectors/jira-provider");
  process.stdout.write(JSON.stringify({ storeLoadedWithoutProvider, providerLoaded }));
} finally {
  hook.deregister();
}
`;

it("loads the built server store without loading the managed Jira provider", () => {
  const store = new URL("../../dist/store/index.js", import.meta.url).href;
  const serverRoot = fileURLToPath(new URL("../../", import.meta.url));
  const output = execFileSync(process.execPath, ["--input-type=module", "--eval", probe, store], {
    cwd: serverRoot,
    encoding: "utf8",
  });
  expect(JSON.parse(output)).toEqual({ storeLoadedWithoutProvider: true, providerLoaded: true });
});
