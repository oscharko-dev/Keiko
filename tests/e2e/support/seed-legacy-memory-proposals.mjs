// Open an isolated encrypted vault before the certification server starts. Older installations
// can contain these proposals even though a current chat cannot create them.
import { makeMemoryRecord } from "@oscharko-dev/keiko-contracts/memory-fixtures";
import { createMemoryVault } from "@oscharko-dev/keiko-memory-vault";
import { Buffer } from "node:buffer";
import { mkdir } from "node:fs/promises";

const scopes = [
  { kind: "user", userId: "local-operator" },
  { kind: "global" },
  { kind: "workspace", workspaceId: "fixture-workspace" },
  { kind: "project", projectId: "fixture-project" },
  { kind: "workflow", workflowDefinitionId: "fixture-workflow" },
];
const records = scopes.map((scope) =>
  makeMemoryRecord({
    id: `legacy-proposal-${scope.kind}`,
    scope,
    status: "proposed",
    body: `An unused ${scope.kind} fixture proposal.`,
  }),
);
records.push(
  makeMemoryRecord({
    id: "accepted-project-control",
    scope: { kind: "project", projectId: "fixture-project" },
    body: "An accepted project fixture entry.",
  }),
);

const memoryDir = process.env.KEIKO_MEMORY_DIR;
if (!memoryDir || process.env.KEIKO_OS_KEYCHAIN !== "off" || !process.env.KEIKO_MEMORY_KEY)
  throw new Error("The certification seed requires an isolated test vault.");
// A certification invocation gets a new directory. Never insert into a vault that already exists.
await mkdir(memoryDir, { mode: 0o700 });
const vault = createMemoryVault({
  memoryDir,
  env: { KEIKO_MEMORY_DIR: memoryDir },
  vaultKey: Buffer.from(process.env.KEIKO_MEMORY_KEY, "base64"),
});
try {
  for (const record of records) vault.insertMemory(record);
} finally {
  vault.close();
}
