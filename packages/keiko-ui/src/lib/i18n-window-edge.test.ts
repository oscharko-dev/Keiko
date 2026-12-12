import { beforeEach, describe, expect, it } from "vitest";
import { loadLocaleMessages, translate } from "./i18n";

// A window's connection ports are named by the edge they sit on. In German the edge is an adjective
// before "Kante", so a screen reader must hear "über die obere Kante", never "obere-Kante" (found in
// the UI walk of #4659).
describe("the German name of a window's connection port", () => {
  beforeEach(async () => {
    await loadLocaleMessages("de");
  });

  it.each([
    ["window.edge.top", "Git über die obere Kante verbinden"],
    ["window.edge.right", "Git über die rechte Kante verbinden"],
    ["window.edge.bottom", "Git über die untere Kante verbinden"],
    ["window.edge.left", "Git über die linke Kante verbinden"],
  ] as const)("reads %s as a separate adjective", (edgeKey, expected) => {
    const edge = translate("de", edgeKey);
    expect(translate("de", "window.connectPort.aria", { title: "Git", edge })).toBe(expected);
  });
});
