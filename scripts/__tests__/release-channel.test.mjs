import { describe, expect, it } from "vitest";
import { publicationChannel, githubVisibility } from "../lib/release-channel.mjs";

const root = { name: "keiko", version: "1.14.0" };
const row = {
  packageName: root.name,
  packageVersion: root.version,
  releaseTag: "v" + root.version,
  distTag: "latest",
  publicationChannel: "next",
};

describe("one release decision", () => {
  it.each(["latest", "next"])("governs the stable %s surface", (channel) => {
    const value = publicationChannel([{ ...row, publicationChannel: channel }], root, channel);
    expect(githubVisibility(value)).toEqual({ latest: channel === "latest", prerelease: false });
  });
  it.each([undefined, "", "beta", "NEXT", false, null])(
    "rejects %j as the channel",
    (publicationChannelValue) => {
      expect(() =>
        publicationChannel([{ ...row, publicationChannel: publicationChannelValue }], root),
      ).toThrow();
    },
  );
  it.each([
    [[]],
    [[row, row]],
    [[row, { ...row, correctionOf: "source", publicationChannel: "latest" }]],
    [[{ ...row, releaseTag: "v1.13.0" }]],
    [[{ ...row, distTag: "next" }]],
  ])("rejects ambiguous metadata %j", (rows) => {
    expect(() => publicationChannel(rows, root)).toThrow();
  });
  it.each(["1.14.0-beta.0", "v1.14.0", "01.14.0"])("refuses a noncanonical %s", (version) => {
    expect(() =>
      publicationChannel([{ ...row, packageVersion: version, releaseTag: "v" + version }], {
        ...root,
        version,
      }),
    ).toThrow();
  });
  it("uses the primary release row when a correction comes first", () => {
    const correction = { ...row, correctionOf: "source", publicationChannel: undefined };
    expect(publicationChannel([correction, row], root)).toBe("next");
  });
  it("rejects an override and an invalid visibility", () => {
    expect(() => publicationChannel([row], root, "latest")).toThrow();
    expect(() => githubVisibility("beta")).toThrow();
  });
});
