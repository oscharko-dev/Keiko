import type { Page } from "@playwright/test";
import { describe, expect, it } from "vitest";

import { watchPageErrors } from "./page-errors.js";

const always =
  <T>(value: T): (() => T) =>
  (): T =>
    value;

function thrownBy(message: string, stack = ""): Error {
  const error = new Error(message);
  error.stack = stack;
  return error;
}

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

describe("watchPageErrors", () => {
  it("leaves out WebKit's deferred resize delivery and keeps every thrown error", () => {
    const deferred = "ResizeObserver loop completed with undelivered notifications.";
    const thrown = [thrownBy(deferred), thrownBy("chunk failed", "at app.ts:1")];
    expect(collected("webkit", thrown)).toEqual(["chunk failed"]);
    expect(collected("chromium", thrown)).toEqual([deferred, "chunk failed"]);
  });
});
