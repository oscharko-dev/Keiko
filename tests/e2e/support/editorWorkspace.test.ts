import type { Page } from "@playwright/test";
import { describe, expect, it } from "vitest";

import { isBenignWebKitResizeObserverDelivery, watchPageErrors } from "./editorWorkspace.js";

function browserDiagnostic(message: string, stack = ""): Error {
  const error = new Error(message);
  error.stack = stack;
  return error;
}

describe("isBenignWebKitResizeObserverDelivery", () => {
  it("accepts WebKit's exact location-less delivery diagnostic", () => {
    expect(
      isBenignWebKitResizeObserverDelivery(
        "webkit",
        browserDiagnostic("ResizeObserver loop completed with undelivered notifications."),
      ),
    ).toBe(true);
  });

  it("does not hide an application error with the same message and a code stack", () => {
    expect(
      isBenignWebKitResizeObserverDelivery(
        "webkit",
        browserDiagnostic(
          "ResizeObserver loop completed with undelivered notifications.",
          "Error: ResizeObserver loop completed with undelivered notifications.\n    at app.ts:1:1",
        ),
      ),
    ).toBe(false);
  });

  it.each(["chromium", "firefox", undefined])(
    "does not suppress the diagnostic for %s",
    (browserName) => {
      expect(
        isBenignWebKitResizeObserverDelivery(
          browserName,
          browserDiagnostic("ResizeObserver loop completed with undelivered notifications."),
        ),
      ).toBe(false);
    },
  );

  it("rejects nearby ResizeObserver failures", () => {
    expect(
      isBenignWebKitResizeObserverDelivery(
        "webkit",
        browserDiagnostic("ResizeObserver callback failed"),
      ),
    ).toBe(false);
  });
});

const always =
  <T>(value: T): (() => T) =>
  (): T =>
    value;

describe("watchPageErrors", () => {
  function collected(browserName: string, thrown: readonly Error[]): string[] {
    const listeners: ((error: Error) => void)[] = [];
    const page = {
      context: always({ browser: always({ browserType: always({ name: always(browserName) }) }) }),
      on: (_event: "pageerror", listener: (error: Error) => void): void => {
        listeners.push(listener);
      },
    };
    const errors = watchPageErrors(page as unknown as Page);
    for (const error of thrown) for (const listener of listeners) listener(error);
    return errors;
  }

  it("leaves out WebKit's deferred resize delivery and keeps every thrown error", () => {
    const deferred = "ResizeObserver loop completed with undelivered notifications.";
    const thrown = [browserDiagnostic(deferred), browserDiagnostic("chunk failed", "at app.ts:1")];
    expect(collected("webkit", thrown)).toEqual(["chunk failed"]);
    expect(collected("chromium", thrown)).toEqual([deferred, "chunk failed"]);
  });
});
