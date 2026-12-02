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
  const module = await import(process.argv[1]);
  const loadedWithoutProvider = typeof module[process.argv[2]] === "function" && !providerLoaded;
  await import("@oscharko-dev/keiko-connectors/jira-provider");
  process.stdout.write(JSON.stringify({ loadedWithoutProvider, providerLoaded }));
} finally {
  hook.deregister();
}
`;

it.each([
  ["store/index.js", "createInMemoryUiStore"],
  ["conversation-gateway.js", "gatewayMessagesForTurn"],
  ["atlassian/jiraOpenDraft.js", "jiraOpenDraftGuidance"],
  ["atlassian/jiraApprovalExpiry.js", "jiraApprovalExpiredResult"],
  ["atlassian/jiraDraftBatchArguments.js", "parseJiraDraftBatchArguments"],
  ["atlassian/jiraChatTemplatePreflight.js", "createJiraChatTemplatePreflight"],
])("loads the built %s without loading the managed Jira provider", (path, entryPoint) => {
  const moduleUrl = new URL(`../dist/${path}`, import.meta.url).href;
  const serverRoot = fileURLToPath(new URL("../", import.meta.url));
  const output = execFileSync(
    process.execPath,
    ["--input-type=module", "--eval", probe, moduleUrl, entryPoint],
    { cwd: serverRoot, encoding: "utf8" },
  );
  expect(JSON.parse(output)).toEqual({ loadedWithoutProvider: true, providerLoaded: true });
});
