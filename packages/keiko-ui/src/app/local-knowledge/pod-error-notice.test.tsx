import { render, screen } from "@testing-library/react";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { PodErrorNotice } from "./pod-error-notice";

describe("PodErrorNotice", () => {
  it("names what did not work and says why, as a failure", () => {
    render(<PodErrorNotice failed="rename" message="The name is taken." />);
    const notice = screen.getByRole("alert", { name: "Could not save the name" });
    expect(notice).toHaveAttribute("data-tone", "danger");
    expect(notice).toHaveTextContent("The name is taken.");
  });
});

// design-system/messages.html: a message is the shared component, never markup of its own.
describe("Knowledge Pod messages", () => {
  const sources = readdirSync(__dirname, { recursive: true, encoding: "utf8" }).filter(
    (file) => file.endsWith(".tsx") && !file.endsWith(".test.tsx"),
  );

  it("draws no banner or callout of its own", () => {
    expect(sources.length).toBeGreaterThan(10);
    const own = sources.filter((file) =>
      /lk-alert(?!-)|lkd-status-callout/u.test(readFileSync(join(__dirname, file), "utf8")),
    );
    expect(own).toEqual([]);
  });
});
