import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { URL } from "node:url";
import { describe, expect, it } from "vitest";
import { githubReadOperations } from "@oscharko-dev/keiko-connectors/github-provider";
import { productionRestWrites } from "../testing/github-chat-lab/openapi-write-samples.mjs";
import { validateGitHubOpenApiManifest } from "../testing/github-chat-lab/openapi-inventory.mjs";

const manifest = JSON.parse(
  readFileSync(
    new URL("../../docs/local-knowledge/github-api-coverage/manifest.json", import.meta.url),
    "utf8",
  ),
);
const operations = Object.entries(manifest.operations);

describe("GitHub OpenAPI provenance", () => {
  it("passes the offline gate against the pinned descriptions", () => {
    expect(() => validateGitHubOpenApiManifest(manifest)).not.toThrow();
  });

  it("rejects a changed source digest", () => {
    const changed = structuredClone(manifest);
    changed.sources[0].sha256 = "a".repeat(64);
    expect(() => validateGitHubOpenApiManifest(changed)).toThrow("source-provenance");
  });

  it("rejects an edited operation even when the edited inventory has a matching digest", () => {
    const changed = structuredClone(manifest);
    changed.operations["GET /user/repos"]["api.github.com"] = "changed-family";
    changed.inventorySha256 = createHash("sha256")
      .update(JSON.stringify(changed.operations))
      .digest("hex");
    expect(() => validateGitHubOpenApiManifest(changed)).toThrow("manifest-drift");
  });

  it("rejects extra or missing registry reads, and native write field drift", () => {
    const changed = structuredClone(manifest);
    changed.sources[0].connectorRequests["GET /meta"] = [];
    expect(() => validateGitHubOpenApiManifest(changed)).toThrow("connector-route-set");
    delete changed.sources[0].connectorRequests["GET /meta"];
    const review =
      changed.sources[0].connectorWrites["POST /repos/{owner}/{repo}/pulls/{pull_number}/reviews"]
        .body.schema;
    review.items.comments.required.push("new_required");
    expect(() => validateGitHubOpenApiManifest(changed)).toThrow("missing-write-body-key");
    review.items.comments.required.pop();
    review.properties = review.properties.filter((field) => field !== "commit_id");
    expect(() => validateGitHubOpenApiManifest(changed)).toThrow("unknown-write-body-key");
  });

  it("retains the complete keyed operation union and its digest", () => {
    expect(manifest.restVersion).toBe("2022-11-28");
    expect(operations).toHaveLength(manifest.operationCount);
    expect(createHash("sha256").update(JSON.stringify(manifest.operations)).digest("hex")).toBe(
      manifest.inventorySha256,
    );
    expect(manifest.sources.map(({ id }) => id)).toEqual([
      "api.github.com",
      "ghec",
      "ghes-3.20",
      "ghes-3.21",
      "ghes-3.22",
      "ghes-3.23",
    ]);
  });

  it.each(manifest.sources)(
    "reconstructs the exact $id inventory and selected read parameters",
    (source) => {
      expect(source.url).toContain(
        `github/rest-api-description/${manifest.upstreamRevision}/descriptions/${source.id}/`,
      );
      expect(source.sha256).toMatch(/^[a-f0-9]{64}$/u);
      const native = operations.filter(([, variants]) => Object.hasOwn(variants, source.id));
      expect(native).toHaveLength(source.operationCount);
      const paths = new Set(native.map(([identity]) => identity.slice(identity.indexOf(" ") + 1)));
      expect(paths.size).toBe(source.pathCount);
      const families = new Map();
      for (const [, variants] of native) {
        const family = variants[source.id];
        families.set(family, (families.get(family) ?? 0) + 1);
      }
      expect(Object.fromEntries(families)).toEqual(source.resourceFamilies);
      const reads = githubReadOperations()
        .filter(({ method }) => method === "GET")
        .map(({ identity }) => identity);
      expect(new Set(Object.keys(source.connectorRequests))).toEqual(new Set(reads));
      expect(new Set(Object.keys(source.connectorWrites))).toEqual(
        new Set(productionRestWrites().keys()),
      );
      expect(Object.keys(source.connectionRequests).sort()).toEqual([
        "GET /meta",
        "GET /repos/{owner}/{repo}",
        "GET /user",
      ]);
      const pathParameters =
        source.connectorRequests["GET /repos/{owner}/{repo}/issues/{issue_number}"];
      expect(pathParameters).toContainEqual({
        name: "issue_number",
        location: "path",
        required: true,
        type: "integer",
      });
      expect(source.connectorRequests["GET /search/code"]).toContainEqual({
        name: "q",
        location: "query",
        required: true,
        type: "string",
      });
      for (const route of ["branches", "commits"]) {
        const parameters = source.connectorRequests["GET /repos/{owner}/{repo}/" + route];
        for (const name of ["owner", "repo"])
          expect(parameters).toContainEqual({
            name,
            location: "path",
            required: true,
            type: "string",
          });
      }
      expect(
        source.connectorRequests["GET /repos/{owner}/{repo}/pulls/{pull_number}/files"],
      ).toContainEqual({ name: "pull_number", location: "path", required: true, type: "integer" });
      expect(source.connectorRequests["GET /repos/{owner}/{repo}/contents/{path}"]).toContainEqual({
        name: "ref",
        location: "query",
        required: false,
        type: "string",
      });
    },
  );
});
