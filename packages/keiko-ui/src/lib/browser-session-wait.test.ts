import { afterEach, describe, expect, it } from "vitest";
import { ApiError } from "./api-shared-primitives";
import { codedMessage, isBrowserSessionWait, shownErrorCode } from "./browser-session-wait";
import { I18N_STORAGE_KEY, loadLocaleMessages, resetLoadedMessageCatalogs } from "./i18n";

const SERVER_TEXT = "Connect a browser to use this route.";
const WAIT_EN = "The browser is not connected. Connect it at the top, then try again.";

function refused(): ApiError {
  return new ApiError("BROWSER_SESSION_REQUIRED", SERVER_TEXT, 401);
}

afterEach(() => {
  window.localStorage.clear();
  resetLoadedMessageCatalogs();
});

// After a restart every window that asks for data is refused. None of them may print the server's
// sentence or the code: the header says once how to connect again.
describe("ApiError for a browser that is no longer connected", () => {
  it("says only that the window waits, with the way back", () => {
    expect(refused().message).toBe(WAIT_EN);
    expect(refused().code).toBe("BROWSER_SESSION_REQUIRED");
    expect(refused().status).toBe(401);
  });

  it("speaks the chosen language", async () => {
    window.localStorage.setItem(I18N_STORAGE_KEY, "de");
    await loadLocaleMessages("de");

    expect(refused().message).toBe(
      "Der Browser ist nicht verbunden. Verbinde ihn oben und versuche es erneut.",
    );
  });

  it("keeps the server's sentence for every other refusal", () => {
    expect(new ApiError("FORBIDDEN", SERVER_TEXT, 403).message).toBe(SERVER_TEXT);
  });

  it("still recognises its sentence after the person switches the language", async () => {
    const shown = refused().message;
    window.localStorage.setItem(I18N_STORAGE_KEY, "de");
    await loadLocaleMessages("de");

    expect(isBrowserSessionWait(shown)).toBe(true);
  });

  it("prints no code for this refusal and the code for every other", () => {
    expect(codedMessage(WAIT_EN, "BROWSER_SESSION_REQUIRED")).toBe(WAIT_EN);
    expect(shownErrorCode("BROWSER_SESSION_REQUIRED")).toBeUndefined();
    expect(codedMessage("Denied.", "DENIED")).toBe("Denied. (DENIED)");
  });

  it("recognises the refusal and its sentence, and nothing else", () => {
    expect(isBrowserSessionWait(refused())).toBe(true);
    expect(isBrowserSessionWait(WAIT_EN)).toBe(true);
    expect(isBrowserSessionWait(new ApiError("FORBIDDEN", WAIT_EN, 403))).toBe(false);
    expect(isBrowserSessionWait(SERVER_TEXT)).toBe(false);
    expect(isBrowserSessionWait(undefined)).toBe(false);
  });
});

describe("isBrowserSessionWait", () => {
  it("looks behind a read that wraps its failure", () => {
    expect(isBrowserSessionWait(new Error("read failed", { cause: refused() }))).toBe(true);
    expect(isBrowserSessionWait(new Error("read failed", { cause: new Error("disk") }))).toBe(
      false,
    );
  });
});
