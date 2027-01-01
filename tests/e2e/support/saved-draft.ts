import type { Page } from "@playwright/test";

// The composer's draft lives on the server and outlives a test. One that arrives between Playwright's
// selection and its insertion is kept in front of the new text, so a test types only after the read.
export function savedDraftRead(page: Page): () => Promise<void> {
  const read = page.waitForResponse(
    (response) =>
      response.request().method() === "GET" &&
      new URL(response.url()).pathname.startsWith("/api/coding-workbench/drafts/"),
  );
  return async (): Promise<void> => {
    await (await read).finished();
    await framePainted(page);
  };
}

// The dock follows its end before the browser paints. A box read between two frames, such as right
// after a draft was filled in, would measure a layout nobody sees.
export async function framePainted(page: Page): Promise<void> {
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        requestAnimationFrame(() =>
          requestAnimationFrame(() => {
            resolve();
          }),
        );
      }),
  );
}
