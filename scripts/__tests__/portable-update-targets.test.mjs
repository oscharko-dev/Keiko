import { expect, it } from "vitest";
import {
  UPDATE_PORTABLE_TARGETS,
  UPDATE_PORTABLE_TARGET_ASSET_NAMES,
  UPDATE_UNPUBLISHED_PORTABLE_TARGETS,
} from "../../packages/keiko-contracts/dist/update-session.js";
import { PORTABLE_TARGETS, PORTABLE_RELEASE_TARGET_NAMES } from "../portable-runtime.mjs";

it("keeps staged archives and published platforms aligned with the updater", () => {
  const staged = PORTABLE_TARGETS.map(({ platformTarget, assetName }) => [
    platformTarget,
    assetName,
  ]);
  expect(staged.sort()).toEqual(Object.entries(UPDATE_PORTABLE_TARGET_ASSET_NAMES).sort());
  expect(PORTABLE_RELEASE_TARGET_NAMES.toSorted()).toEqual(
    UPDATE_PORTABLE_TARGETS.filter(
      (target) => !UPDATE_UNPUBLISHED_PORTABLE_TARGETS.includes(target),
    ).sort(),
  );
});
