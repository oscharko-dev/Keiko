import { render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { CodingWorkbenchDeliveryReview } from "./CodingWorkbenchDeliveryReview";
import { draftDeliveryReview } from "./_draftDeliveryTestSupport";
import { EN_CODING_WORKBENCH_MESSAGES } from "./coding-workbench-i18n.en";

it("names the server that the workbench approval will send to", () => {
  const review = draftDeliveryReview("pull-request");
  const draft = review.draftDelivery;
  if (draft === undefined) throw new Error("Expected a delivery fixture");
  const draftDelivery = { ...draft, server: "https://forge.example.test:8443/github" };
  render(
    <CodingWorkbenchDeliveryReview
      state={{ status: "ready", review: { ...review, draftDelivery }, retry: vi.fn() }}
      t={(key) => EN_CODING_WORKBENCH_MESSAGES[key]}
    />,
  );
  expect(screen.getByRole("region", { name: "Reviewed delivery target" })).toHaveTextContent(
    "https://forge.example.test:8443/github",
  );
});
