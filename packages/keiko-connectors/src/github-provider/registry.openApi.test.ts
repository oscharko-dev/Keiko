import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { sha256Hex } from "@oscharko-dev/keiko-security/hashing";
import { githubReadOperations, GITHUB_REVIEW_THREADS_QUERY } from "./registry.js";
import { githubOperationRequest } from "./requests.js";

interface Parameter {
  readonly name: string;
  readonly location: string;
  readonly required: boolean;
}
interface Source {
  readonly id: string;
  readonly connectorRequests: Readonly<Record<string, readonly Parameter[]>>;
}
interface Manifest {
  readonly sources: readonly Source[];
  readonly operations: Readonly<Record<string, Readonly<Record<string, string>>>>;
}

const manifest = JSON.parse(
  readFileSync(
    new URL("../../../../docs/local-knowledge/github-api-coverage/manifest.json", import.meta.url),
    "utf8",
  ),
) as Manifest;
const repository = { id: 8, owner: "fixture", name: "sample" };
const argumentsFixture = {
  repository: "fixture/sample",
  number: 7,
  page: 2,
  state: "open",
  path: "src/fixture.ts",
  commit: "a".repeat(40),
  base: "b".repeat(40),
  head: "c".repeat(40),
  checkName: "checks",
  cursor: "fixture-cursor",
};

describe("GitHub registry against upstream API descriptions", () => {
  const restOperations = githubReadOperations().filter(
    ({ tool }) => tool !== "github.review-threads",
  );

  it.each(restOperations)(
    "checks $tool method, path and emitted parameters for each supported deployment",
    (operation) => {
      const identity = `${operation.method} ${operation.nativePath}`;
      expect(operation.identity).toBe(identity);
      const inputKeys = Object.keys(operation.declaration.descriptor.inputSchema.properties ?? {});
      expect(Object.keys(argumentsFixture)).toEqual(expect.arrayContaining(inputKeys));
      const args = Object.fromEntries(
        Object.entries(argumentsFixture).filter(([key]) => inputKeys.includes(key)),
      );
      const request = githubOperationRequest(operation, repository, args);
      if (request?.kind !== "rest") throw new Error("Missing GitHub REST invocation");
      const placeholders = Array.from(
        operation.nativePath.matchAll(/\{([a-z_]+)\}/gu),
        (match) => match[1],
      );
      expect(request.path).not.toContain("{");
      for (const source of manifest.sources) {
        expect(manifest.operations[identity], source.id).toHaveProperty([source.id]);
        const parameters = source.connectorRequests[identity];
        if (parameters === undefined) throw new Error("Missing pinned GitHub REST parameters");
        const path = parameters.filter(({ location }) => location === "path");
        expect(path.map(({ name }) => name).sort()).toEqual([...placeholders].sort());
        expect(path.every(({ required }) => required)).toBe(true);
        const queries = parameters.filter(({ location }) => location === "query");
        expect(queries.map(({ name }) => name)).toEqual(
          expect.arrayContaining([...request.query.keys()]),
        );
        expect([...request.query.keys()]).toEqual(
          expect.arrayContaining(
            queries.filter(({ required }) => required).map(({ name }) => name),
          ),
        );
      }
    },
  );

  it("uses the immutable GraphQL document validated against the published schema snapshots", () => {
    const operation = githubReadOperations().find(({ tool }) => tool === "github.review-threads");
    if (operation === undefined) throw new Error("Missing review thread operation");
    expect(operation.method).toBe("POST");
    expect(operation.identity).toBe(
      `${operation.nativePath} ${sha256Hex(GITHUB_REVIEW_THREADS_QUERY)}`,
    );
    expect(
      githubOperationRequest(operation, repository, { number: 7, cursor: "fixture-cursor" }),
    ).toEqual({
      kind: "review-threads",
      variables: {
        owner: "fixture",
        repository: "sample",
        number: 7,
        first: 6,
        cursor: "fixture-cursor",
      },
    });
  });
});
