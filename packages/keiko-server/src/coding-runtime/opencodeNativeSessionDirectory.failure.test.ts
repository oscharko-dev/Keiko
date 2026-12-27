import { afterEach, expect, it, vi } from "vitest";

import * as paths from "./opencodeNativePaths.js";
import { withWorkspaceNames } from "./opencodeNativeSessionDirectory.js";

vi.mock("./opencodeNativePaths.js", { spy: true });

afterEach(() => {
  vi.restoreAllMocks();
});

const ask = {
  runId: "run-1",
  sessionID: "ses_1",
  permission: "edit",
  resources: ["a.ts"],
  directory: "/workspace/packages/x",
};

it("names files by the given directory only when the filesystem refused the question", () => {
  const refused = Object.assign(new Error("denied"), { code: "EACCES" });
  vi.mocked(paths.physicalOrAncestor).mockImplementation(() => {
    throw refused;
  });
  expect(withWorkspaceNames(ask, "/workspace").resources).toEqual(["packages/x/a.ts"]);
});

it("does not take a defect of its own for an answer of the filesystem", () => {
  vi.mocked(paths.physicalOrAncestor).mockImplementation(() => {
    throw new TypeError("defect");
  });
  expect(() => withWorkspaceNames(ask, "/workspace")).toThrow("defect");
});
