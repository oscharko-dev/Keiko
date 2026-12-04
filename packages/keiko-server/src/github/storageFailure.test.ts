import { describe, expect, it } from "vitest";
import { GitHubConnectionStorageError } from "@oscharko-dev/keiko-connectors";
import { GitHubPodStorageError } from "./podStore.js";
import { gitHubStorageFailure } from "./storageFailure.js";

describe("gitHubStorageFailure", () => {
  it.each(["read", "write"] as const)("names the Pod store and its %s phase", (phase) => {
    expect(gitHubStorageFailure(new GitHubPodStorageError(phase, new Error("EIO")))).toEqual({
      operation: `github.pod.store-${phase}`,
      store: "pod",
    });
  });

  it.each(["read", "write"] as const)("names the connection store and its %s phase", (phase) => {
    const error = new GitHubConnectionStorageError(phase, "internal", new Error("EIO"));
    expect(gitHubStorageFailure(error)).toEqual({
      operation: `github.connection.store-${phase}`,
      store: "connection",
    });
  });

  it.each([
    ["an ordinary error", new Error("unrelated")],
    ["nothing", undefined],
    ["a look-alike object", { phase: "write", name: "GitHubPodStorageUnavailableError" }],
    [
      "an error that only wraps a storage error",
      new Error("outer", { cause: new GitHubPodStorageError("read", undefined) }),
    ],
  ])("classifies %s as no storage failure", (_label, error) => {
    expect(gitHubStorageFailure(error)).toBeUndefined();
  });
});
