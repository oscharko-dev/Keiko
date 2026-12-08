import { describe, expect, it } from "vitest";
import { ApiError } from "@/lib/api";
import { CLIENT_GIT_CLIENT_ADDITION_REFUSALS } from "@oscharko-dev/keiko-contracts/runtime/diagnostics";
import {
  repositoryAddFailureKey,
  repositoryAddFailureValues,
  repositoryAddRefusal,
  repositoryAddRefusalKey,
} from "./repository-add-refusal";
import { OPTIONAL_WIDGET_EN_MESSAGES as en } from "@/lib/i18n-messages.optional.en";
import { OPTIONAL_WIDGET_DE_MESSAGES as de } from "@/lib/i18n-messages.optional.de";

describe("repositoryAddRefusal (#4616)", () => {
  it.each([
    ["REPOSITORY_URL_INVALID", "repository-url-invalid"],
    ["REPOSITORY_HOST_UNVERIFIED", "repository-host-unverified"],
    ["GIT_CLONE_AUTH_FAILED", "repository-access-refused"],
    ["GIT_CLONE_PERMISSION_DENIED", "repository-access-refused"],
    ["GIT_CLONE_NOT_FOUND", "repository-access-refused"],
    ["GIT_CLONE_REMOTE_UNAVAILABLE", "repository-unreachable"],
    ["GIT_CLONE_TIMEOUT", "repository-unreachable"],
    ["DESTINATION_EXISTS", "destination-exists"],
    ["DESTINATION_INVALID", "destination-invalid"],
    ["DESTINATION_DENIED", "destination-denied"],
    ["GIT_CLONE_HOST_KEY_UNTRUSTED", "repository-host-key-untrusted"],
    ["GIT_CLONE_FAILED", "repository-clone-failed"],
    ["GIT_CLONE_OUTPUT_TRUNCATED", "repository-clone-failed"],
    ["GIT_CLONE_UNSAFE_REPOSITORY", "repository-clone-failed"],
    ["GIT_CLONE_CERTIFICATE_NOT_TRUSTED", "repository-clone-failed"],
    ["GIT_CLONE_PUBLISH_FAILED", "repository-clone-failed"],
    ["GIT_CLONE_POD_AMBIGUOUS", "repository-access-refused"],
    ["GIT_UNAVAILABLE", "git-unavailable"],
    ["GIT_CLONE_CANCELLED", "other"],
  ] as const)("names the clone refusal %s as %s", (code, refusal) => {
    expect(repositoryAddRefusal(new ApiError(code, "server sentence", 400), "clone")).toBe(refusal);
  });

  it.each([
    ["PATH_NOT_FOUND", "folder-not-found"],
    ["PATH_NOT_DIRECTORY", "folder-not-a-directory"],
    ["INVALID_PATH", "folder-invalid"],
    ["DENIED", "folder-denied"],
  ] as const)("names the open refusal %s as %s", (code, refusal) => {
    expect(repositoryAddRefusal(new ApiError(code, "server sentence", 400), "open")).toBe(refusal);
  });

  it("keeps each table to its own mode", () => {
    expect(repositoryAddRefusal(new ApiError("DENIED", "x", 403), "clone")).toBe("other");
    expect(repositoryAddRefusal(new ApiError("DESTINATION_EXISTS", "x", 409), "open")).toBe(
      "other",
    );
  });

  it.each([
    new ApiError("INTERNAL", "boom", 500),
    new ApiError("toString", "prototype key", 400),
    new ApiError("__proto__", "prototype key", 400),
    new Error("network"),
    "not an error",
    undefined,
  ])("answers other for anything it does not know: %s", (error) => {
    expect(repositoryAddRefusal(error, "clone")).toBe("other");
    expect(repositoryAddRefusal(error, "open")).toBe("other");
  });

  it("has a plain sentence in English and German for every refusal but other", () => {
    for (const refusal of CLIENT_GIT_CLIENT_ADDITION_REFUSALS) {
      const key = repositoryAddRefusalKey(refusal);
      if (refusal === "other") {
        expect(key).toBeUndefined();
        continue;
      }
      expect(key).toBeDefined();
      if (key === undefined) continue;
      expect(en[key].length).toBeGreaterThan(10);
      expect(de[key].length).toBeGreaterThan(10);
      expect(de[key]).not.toBe(en[key]);
    }
  });
});

describe("the sentences of the clone codes that name a finer cause", () => {
  it.each([
    [
      "GIT_CLONE_CERTIFICATE_NOT_TRUSTED",
      "gitClientWindow.addRepository.code.certificateNotTrusted",
    ],
    ["GIT_CLONE_POD_AMBIGUOUS", "gitClientWindow.addRepository.code.podAmbiguous"],
  ] as const)("gives %s its own sentence", (code, key) => {
    expect(repositoryAddFailureKey(new ApiError(code, "x", 409), "clone")).toBe(key);
    expect(en[key]).not.toBe(de[key]);
  });

  it("tells two Pods apart from a missing connection", () => {
    const ambiguous = repositoryAddFailureKey(
      new ApiError("GIT_CLONE_POD_AMBIGUOUS", "x", 409),
      "clone",
    );
    const missing = repositoryAddFailureKey(
      new ApiError("GIT_CLONE_CONNECTION_UNAVAILABLE", "x", 409),
      "clone",
    );
    expect(ambiguous).not.toBe(missing);
    expect(en[ambiguous]).toMatch(/Two GitHub Pods/u);
    expect(de[ambiguous]).toMatch(/Zwei GitHub-Pods/u);
  });

  it("names where a kept clone sits, from the server's own sentence", () => {
    const kept = new ApiError(
      "GIT_CLONE_PUBLISH_FAILED",
      "The repository was cloned, but Keiko could not move it. The finished clone is kept at /work/.keiko-clone-ab.",
      409,
    );
    expect(repositoryAddFailureKey(kept, "clone")).toBe(
      "gitClientWindow.addRepository.code.publishFailed",
    );
    expect(repositoryAddFailureValues(kept)).toEqual({ location: "/work/.keiko-clone-ab" });
  });

  it("says honestly that the location is unknown when the server did not name one", () => {
    const bare = new ApiError("GIT_CLONE_PUBLISH_FAILED", "No location here", 409);
    expect(repositoryAddFailureKey(bare, "clone")).toBe(
      "gitClientWindow.addRepository.code.publishFailedElsewhere",
    );
    expect(repositoryAddFailureValues(bare)).toBeUndefined();
    expect(repositoryAddFailureValues(new Error("x"))).toBeUndefined();
  });
});
