import { expect, it } from "vitest";
import {
  githubChatDeclarations,
  githubReadOperations,
} from "@oscharko-dev/keiko-connectors/github-provider";
import { canonicalise, sha256Hex } from "@oscharko-dev/keiko-security/hashing";
import { codingGitHubServerDefinition } from "../../packages/keiko-server/src/coding-runtime/codingGitHubPodMcp.js";
import { GITHUB_CHAT_GUIDANCE } from "../../packages/keiko-server/src/github/chatCatalogRuntime.js";

it("preserves the complete GitHub read catalog and the declarations offered in Chat and Coding", () => {
  const operations = githubReadOperations().map(({ declaration, ...operation }) => {
    const { annotations, descriptor, risk, title } = declaration;
    const { description, inputSchema, resultSchema } = descriptor;
    return { ...operation, annotations, risk, title, description, inputSchema, resultSchema };
  });
  const chat = githubChatDeclarations();
  const coding = codingGitHubServerDefinition({
    podId: "1d9479d2-0237-46be-8019-fb514d4cc864",
    podGeneration: 1,
    connectionId: "github:541f52dc-1233-40a9-bb03-3aed5c9f9e3a",
    connectionGeneration: 1,
  });
  expect(coding.tools).not.toHaveProperty(["github.repositories"]);
  const fingerprint = sha256Hex(
    canonicalise({
      operations,
      chat,
      base: chat
        .filter(({ name }) => operations.some(({ tool }) => tool === name))
        .map(({ name }) => name),
      coding: {
        name: coding.name,
        description: coding.description,
        tools: Object.entries(coding.tools),
      },
      guidance: GITHUB_CHAT_GUIDANCE,
    }),
  );
  expect(fingerprint).toBe("19a15e1de4f25779c2a93d8687d5682a0bd004b8b5e91adc6e2849aed548197a");
});
