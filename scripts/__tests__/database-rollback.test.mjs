import { expect, it } from "vitest";
import { hasRollbackNotice } from "../testing/database-rollback/notice.mjs";

const note =
  "### Before you update\n\n- Stop Keiko and copy your data folder before updating. The first start upgrades the database. Keiko 1.14.x and 1.15.x cannot open it afterwards. To go back, restore your copy.";
const history = "## 1.15.0\n\n" + note;
const current = (body) => "## 1.16.0\n\n" + body + "\n\n" + history;
const accepts = (text, version = "1.15.0") => hasRollbackNotice(text, version, "1.15.0");

it("requires the coming version's own backup and restore instructions", () => {
  expect(accepts(history)).toBe(false);
  expect(accepts(current("### Fixed\n\n- A fix."))).toBe(false);
  expect(accepts(current(note.replace("Before you update", "New")))).toBe(false);
  expect(accepts(current(note.replace("restore your copy", "restart")))).toBe(false);
  expect(accepts(current(note.replace("copy your data folder", "copy your settings")))).toBe(false);
  expect(accepts(current(note.replace("cannot open", "can open")))).toBe(false);
  expect(accepts(current(note), "1.17.0")).toBe(false);
  expect(accepts(current(note))).toBe(true);
  expect(accepts(current(note), "1.16.0")).toBe(true);
});
