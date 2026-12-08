import { expect, it } from "vitest";
import {
  githubChatDeclarations,
  githubReadOperations,
  githubReviewThreadAnchorOperation,
} from "@oscharko-dev/keiko-connectors/github-provider";
import { canonicalise, sha256Hex } from "@oscharko-dev/keiko-security/hashing";
import { codingGitHubServerDefinition } from "../../packages/keiko-server/src/coding-runtime/codingGitHubPodMcp.js";
import { gitHubChatGuidance } from "../../packages/keiko-server/src/github/chatCatalogRuntime.js";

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
  // A Code task reads the review audit like the review templates and the summary (#4617).
  expect(coding.tools).toHaveProperty(["github.review-audit"], "read");
  const fingerprint = sha256Hex(
    canonicalise({
      operations,
      internalReadback: {
        tool: githubReviewThreadAnchorOperation.tool,
        identity: githubReviewThreadAnchorOperation.identity,
        digest: githubReviewThreadAnchorOperation.contractDigest,
      },
      chat,
      base: chat
        .filter(({ name }) => operations.some(({ tool }) => tool === name))
        .map(({ name }) => name),
      coding: {
        name: coding.name,
        description: coding.description,
        tools: Object.entries(coding.tools),
      },
      guidance: { en: gitHubChatGuidance("en"), de: gitHubChatGuidance("de") },
    }),
  );
  expect(fingerprint).toBe("58df99b59188ae265515805863eccd839bc228a83d368c6eec1f8bbae8b94476");
});
