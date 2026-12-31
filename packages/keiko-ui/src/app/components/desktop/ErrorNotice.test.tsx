// RB-6 / ADR-0173 D5 — the chat error banner gains a copyable "Support ID: <id>" line whenever the
// underlying failure carried a correlation id, using the same "{feature}.supportId" i18n key
// pattern already proven at VoiceDictation.tsx and WorkspaceTrustSurfaces.tsx.

import {
  loadOptionalWidgetMessages,
  presentChatSessionError,
  translateOptionalWidget,
} from "@/lib/optional-widget-i18n";
import {
  ATTACHMENT_CLEANUP_DEFERRED_ERROR,
  DRAFT_ATTACHMENTS_UNSAVED_ERROR,
  MODEL_CHECK_COOLDOWN_ERROR,
  MODEL_CHECKING_ERROR,
  MODEL_NOT_READY_ERROR,
  MODEL_SELECTION_HELD_ERROR,
  SKILL_SELECTION_UNAVAILABLE_ERROR,
  MODEL_SELECTION_REMOVED_ERROR,
  NO_CONVERSATION_MODEL_ERROR,
} from "@/lib/chat-session-error";
import { StrictMode } from "react";
import * as errorEvidence from "@/lib/client-error-evidence";
import * as clientDiagnostics from "@/lib/client-diagnostics";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { axe } from "jest-axe";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/api";
import { onBrowserConnectRequest } from "@/lib/browser-connect-request";
import { notifyCodingAppSessionEstablished } from "@/lib/coding-app-session-client";
import { EN_MESSAGES } from "@/lib/i18n-messages.en";
import { DE_MESSAGES } from "@/lib/i18n-messages.de";
import {
  I18N_STORAGE_KEY,
  I18nProvider,
  loadLocaleMessages,
  resetLoadedMessageCatalogs,
} from "@/lib/i18n";
import styles from "./ErrorNotice.module.css";
import { canonicalSupportReportFixture } from "@/test-utils/support-report-fixture";
import * as reportApi from "@/lib/support-report-api";
import { resetSupportReportOutcomesForTests } from "./SupportReportButton";
import { ErrorNoticeFromError } from "./ErrorNotice";
import { ConnectorWindowsProvider } from "./connector-windows-context";
import { formatUserError } from "./format-error";
import { OPEN_MODEL_SETTINGS_EVENT } from "./widgets/panels/settingsPanelEvents";

afterEach(() => {
  vi.restoreAllMocks();
  resetSupportReportOutcomesForTests();
  window.localStorage.clear();
  resetLoadedMessageCatalogs();
});

function renderInLocale(
  error: unknown,
  locale: "en" | "de",
  onDismiss?: () => void,
): ReturnType<typeof render> {
  window.localStorage.setItem(I18N_STORAGE_KEY, locale);
  return render(
    <I18nProvider>
      <ErrorNoticeFromError
        error={error}
        fallback="Could not send message."
        onDismiss={onDismiss}
      />
    </I18nProvider>,
  );
}

describe("the copy button of an error", () => {
  it("copies what the notice says, and has copied nothing of the next error", async () => {
    const writeText = vi.fn((_text: string) => Promise.resolve());
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    try {
      const { rerender } = renderInLocale(new ApiError("CODE_A", "First failure.", 500), "en");
      fireEvent.click(screen.getByRole("button", { name: "Copy error text" }));
      await screen.findByRole("button", { name: "Copied" });
      expect(writeText.mock.calls[0]?.[0]).toContain("CODE_A");
      rerender(
        <I18nProvider>
          <ErrorNoticeFromError
            error={new ApiError("CODE_B", "Second failure.", 500)}
            fallback="Could not send message."
          />
        </I18nProvider>,
      );
      expect(screen.getByRole("button", { name: "Copy error text" })).toBeInTheDocument();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("ErrorNoticeFromError — correlation support id", () => {
  it("prepares a direct download for the support id displayed in the chat error", async () => {
    const report = { fileName: "report.json", reportJson: "{}" };
    const create = vi.spyOn(reportApi, "createSupportReport").mockResolvedValue(report);
    const automaticClick = vi
      .spyOn(HTMLAnchorElement.prototype, "click")
      .mockImplementation(() => undefined);
    vi.spyOn(reportApi, "createSupportReportDownload").mockReturnValue({
      href: "blob:report",
      dispose: vi.fn(),
    });
    const error = new ApiError("CLARIFICATION_NEEDED", "Need more context", 400);
    error.correlationId = "chat-search-failed";
    renderInLocale(error, "en");
    fireEvent.click(screen.getByRole("button", { name: "Create error report" }));
    const link = await screen.findByRole("link", { name: "Download report" });
    expect(link).toHaveAttribute("download", report.fileName);
    expect(link).toHaveAttribute("href", "blob:report");
    expect(automaticClick).not.toHaveBeenCalled();
    expect(create).toHaveBeenCalledWith("chat-search-failed", expect.any(AbortSignal), {
      errorKind: "invalid-request",
      context: [],
      errorEvidence: { errorClass: "ApiError", frames: [], causeChain: [] },
    });
  });

  it("selects only the displayed client failure when no trusted Support ID exists", async () => {
    const report = await canonicalSupportReportFixture();
    const create = vi.spyOn(reportApi, "createSupportReport").mockResolvedValue(report);
    vi.spyOn(reportApi, "createSupportReportDownload").mockReturnValue({
      href: "blob:uncorrelated-report",
      dispose: vi.fn(),
    });
    renderInLocale(new ApiError("GATEWAY_TIMEOUT", "Gateway timeout", 503), "en");
    fireEvent.click(screen.getByRole("button", { name: "Create error report" }));
    await screen.findByRole("link", { name: "Download report" });
    expect(create).toHaveBeenCalledWith(
      undefined,
      expect.any(AbortSignal),
      {
        errorKind: "unavailable",
        context: [],
        errorEvidence: { errorClass: "ApiError", frames: [], causeChain: [] },
      },
      "client-only",
    );
  });

  it("isolates identical uncorrelated notices and disposes their own report on dismissal", async () => {
    const report = await canonicalSupportReportFixture();
    const create = vi.spyOn(reportApi, "createSupportReport").mockResolvedValue(report);
    const firstDispose = vi.fn();
    const secondDispose = vi.fn();
    vi.spyOn(reportApi, "createSupportReportDownload")
      .mockReturnValueOnce({ href: "blob:first-notice", dispose: firstDispose })
      .mockReturnValueOnce({ href: "blob:second-notice", dispose: secondDispose });
    const first = new ApiError("GATEWAY_TIMEOUT", "Same message", 503);
    const second = new ApiError("GATEWAY_TIMEOUT", "Same message", 503);
    render(
      <I18nProvider>
        <ErrorNoticeFromError error={first} fallback="Failed" />
        <ErrorNoticeFromError error={second} fallback="Failed" />
      </I18nProvider>,
    );
    const notices = screen
      .getAllByRole("alert")
      .map((alert) => alert.closest<HTMLElement>("[data-error-notice]"));
    const firstNotice = notices[0];
    const secondNotice = notices[1];
    expect(firstNotice).toBeDefined();
    expect(secondNotice).toBeDefined();
    if (firstNotice == null || secondNotice == null) throw new Error("Missing notices");
    fireEvent.click(within(firstNotice).getByRole("button", { name: "Create error report" }));
    await within(firstNotice).findByRole("link", { name: "Download report" });
    expect(within(secondNotice).queryByRole("link")).not.toBeInTheDocument();
    fireEvent.click(within(secondNotice).getByRole("button", { name: "Create error report" }));
    expect(
      await within(secondNotice).findByRole("link", { name: "Download report" }),
    ).toHaveAttribute("href", "blob:second-notice");
    expect(create).toHaveBeenCalledTimes(2);
    fireEvent.click(within(firstNotice).getByRole("button", { name: "Dismiss error" }));
    expect(firstDispose).toHaveBeenCalledOnce();
    expect(secondDispose).not.toHaveBeenCalled();
    expect(screen.getByRole("link", { name: "Download report" })).toHaveAttribute(
      "href",
      "blob:second-notice",
    );
  });

  it("shows and prepares a new occurrence of the same uncorrelated failure after dismissal", async () => {
    const report = await canonicalSupportReportFixture();
    const create = vi.spyOn(reportApi, "createSupportReport").mockResolvedValue(report);
    const dispose = vi.fn();
    vi.spyOn(reportApi, "createSupportReportDownload").mockReturnValue({
      href: "blob:occurrence",
      dispose,
    });
    const view = renderInLocale(new ApiError("GATEWAY_TIMEOUT", "Same message", 503), "en");
    fireEvent.click(screen.getByRole("button", { name: "Create error report" }));
    await screen.findByRole("link", { name: "Download report" });
    fireEvent.click(screen.getByRole("button", { name: "Dismiss error" }));
    view.rerender(
      <I18nProvider>
        <ErrorNoticeFromError
          error={new ApiError("GATEWAY_TIMEOUT", "Same message", 503)}
          fallback="Could not send message."
        />
      </I18nProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Create error report" }));
    await screen.findByRole("link", { name: "Download report" });
    expect(create).toHaveBeenCalledTimes(2);
    expect(dispose).toHaveBeenCalledOnce();
  });

  it("aborts an uncorrelated regeneration and disposes only its prior artifact on dismissal", async () => {
    const report = await canonicalSupportReportFixture();
    const create = vi.spyOn(reportApi, "createSupportReport").mockResolvedValueOnce(report);
    const dispose = vi.fn();
    vi.spyOn(reportApi, "createSupportReportDownload").mockReturnValue({
      href: "blob:prior-notice",
      dispose,
    });
    renderInLocale(new ApiError("GATEWAY_TIMEOUT", "Timeout", 503), "en");
    fireEvent.click(screen.getByRole("button", { name: "Create error report" }));
    await screen.findByRole("link", { name: "Download report" });
    let pendingSignal: AbortSignal | undefined;
    let finish: ((value: typeof report) => void) | undefined;
    create.mockImplementationOnce((_correlation, signal) => {
      pendingSignal = signal;
      return new Promise((resolve) => {
        finish = resolve;
      });
    });
    fireEvent.click(screen.getByRole("button", { name: "Regenerate report" }));
    await vi.waitFor(() => {
      expect(create).toHaveBeenCalledTimes(2);
    });
    fireEvent.click(screen.getByRole("button", { name: "Dismiss error" }));
    expect(pendingSignal?.aborted).toBe(true);
    expect(dispose).toHaveBeenCalledOnce();
    finish?.(report);
    await vi.waitFor(() => {
      expect(screen.queryByRole("link")).not.toBeInTheDocument();
    });
  });

  it("renders the EN support id line for an ApiError carrying a correlationId", () => {
    const error = new ApiError("GATEWAY_TIMEOUT", "GATEWAY_TIMEOUT", 503);
    error.correlationId = "req-en-000123";
    renderInLocale(error, "en");

    expect(screen.getByText("Support ID: req-en-000123")).toBeInTheDocument();
  });

  it("renders the DE support id line for an ApiError carrying a correlationId", async () => {
    await loadLocaleMessages("de");
    const error = new ApiError("GATEWAY_TIMEOUT", "GATEWAY_TIMEOUT", 503);
    error.correlationId = "req-de-000456";
    renderInLocale(error, "de");

    expect(screen.getByText("Support-ID: req-de-000456")).toBeInTheDocument();
  });

  it("omits the support id line entirely when the ApiError carries none", () => {
    renderInLocale(new ApiError("GATEWAY_TIMEOUT", "GATEWAY_TIMEOUT", 503), "en");

    expect(screen.queryByText(/Support ID:/)).not.toBeInTheDocument();
  });

  it("has no axe violations with a support id line rendered", async () => {
    const error = new ApiError("GATEWAY_TIMEOUT", "GATEWAY_TIMEOUT", 503);
    error.correlationId = "req-axe-000789";
    const { container } = renderInLocale(error, "en");

    expect(await axe(container)).toHaveNoViolations();
  });

  // #3241 review — noticeKey used to omit correlationId, so dismissing a notice set a dismissedKey
  // that ALSO matched a later failure with the same title/message/code but a different support id,
  // hiding a genuinely new failure behind a stale dismissal.
  it("shows a later notice with a new correlation id after an identical-looking one was dismissed", () => {
    const first = new ApiError("GATEWAY_TIMEOUT", "GATEWAY_TIMEOUT", 503);
    first.correlationId = "req-dismiss-000111";
    const { rerender } = renderInLocale(first, "en");

    expect(screen.getByText("Support ID: req-dismiss-000111")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Dismiss error" }));
    expect(screen.queryByText("Support ID: req-dismiss-000111")).not.toBeInTheDocument();

    const second = new ApiError("GATEWAY_TIMEOUT", "GATEWAY_TIMEOUT", 503);
    second.correlationId = "req-dismiss-000222";
    rerender(
      <I18nProvider>
        <ErrorNoticeFromError error={second} fallback="Could not send message." />
      </I18nProvider>,
    );

    expect(screen.getByText("Support ID: req-dismiss-000222")).toBeInTheDocument();
  });
});

it("announces error text separately from report and dismissal controls", async () => {
  const { container } = renderInLocale(new ApiError("BAD_REQUEST", "Invalid request", 400), "en");
  const alert = screen.getByRole("alert");
  expect(alert).toHaveTextContent("Invalid request");
  expect(alert.querySelector("button, a, output")).toBeNull();
  expect(screen.getByRole("button", { name: "Create error report" })).toBeVisible();
  expect(await axe(container)).toHaveNoViolations();
});

it("keeps every control outside the announced alert text", async () => {
  const { container } = renderInLocale(new ApiError("BAD_REQUEST", "Invalid request", 400), "en");
  const card = container.querySelector<HTMLElement>('[data-error-notice] [data-tone="danger"]');
  if (card === null) throw new Error("Missing error card");
  expect(card).toHaveAttribute("data-compact");
  const alert = within(card).getByRole("alert");
  expect(alert).toHaveTextContent("BAD_REQUEST");
  expect(alert.querySelector("button, a, output")).toBeNull();
  for (const name of ["Dismiss error", "Create error report", "Copy error text"]) {
    expect(within(card).getByRole("button", { name })).toBeInTheDocument();
  }
  expect(await axe(container)).toHaveNoViolations();
});

it("copies the whole error text with its code and support ID", async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal("navigator", { ...window.navigator, clipboard: { writeText } });
  try {
    const error = Object.assign(new ApiError("BAD_REQUEST", "Invalid request", 400), {
      correlationId: "corr-1",
    });
    renderInLocale(error, "en");
    fireEvent.click(screen.getByRole("button", { name: "Copy error text" }));
    expect(await screen.findAllByText("Copied")).not.toHaveLength(0);
    const copied = String(writeText.mock.calls[0]?.[0]).split("\n");
    expect(copied).toEqual(expect.arrayContaining(["BAD_REQUEST", "Support ID: corr-1"]));
    expect(copied.join(" ")).toContain("Invalid request");
  } finally {
    vi.unstubAllGlobals();
  }
});

it("keeps a dismissed error hidden for the same instance but shows an equal new instance", () => {
  const error = new Error("Same failure");
  const view = render(<ErrorNoticeFromError error={error} fallback="Failed" />);
  fireEvent.click(screen.getByRole("button", { name: "Dismiss error" }));
  view.rerender(<ErrorNoticeFromError error={error} fallback="Failed" />);
  expect(screen.queryByRole("alert")).toBeNull();
  view.rerender(<ErrorNoticeFromError error={new Error("Same failure")} fallback="Failed" />);
  expect(screen.getByRole("alert")).toHaveTextContent("Same failure");
});

it("collects stack and cause evidence only when the user requests a report", async () => {
  const report = await canonicalSupportReportFixture();
  const create = vi.spyOn(reportApi, "createSupportReport").mockResolvedValue(report);
  vi.spyOn(reportApi, "createSupportReportDownload").mockReturnValue({
    href: "blob:lazy-evidence",
    dispose: vi.fn(),
  });
  const evidence = vi.spyOn(errorEvidence, "clientErrorEvidence");
  const loss = vi.spyOn(clientDiagnostics, "recordClientDiagnosticLoss");
  const error = Object.defineProperty(new Error("Visible failure"), "stack", {
    get: (): never => {
      throw new Error("private stack getter");
    },
  });
  const content = (
    <StrictMode>
      <ErrorNoticeFromError error={error} fallback="Failed" />
    </StrictMode>
  );
  const view = render(content);
  view.rerender(
    <StrictMode>
      <ErrorNoticeFromError error={error} fallback="Failed again" />
    </StrictMode>,
  );
  expect(evidence).not.toHaveBeenCalled();
  expect(loss).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Create error report" }));
  await screen.findByRole("link", { name: "Download report" });
  expect(evidence).toHaveBeenCalledExactlyOnceWith(error);
  expect(create).toHaveBeenCalledOnce();
  expect(loss).toHaveBeenCalledExactlyOnceWith("errorsSuppressed");
});

it.each([
  ["GATEWAY_TIMEOUT", "timeout"],
  ["DESKTOP_CHAT_STREAM_STALLED", "timeout"],
  ["REQUEST_CANCELLED", "cancelled"],
  ["GROUNDING_SCOPE_CHANGED", "conflict"],
  ["PAYLOAD_TOO_LARGE", "invalid-request"],
  ["INVALID_REQUEST", "invalid-request"],
  ["VALIDATION_FAILED", "invalid-request"],
  ["STATE_UNAVAILABLE", "unavailable"],
  ["GATEWAY_CONTEXT_OVERFLOW", "invalid-request"],
  ["GATEWAY_OUTPUT_EXHAUSTED", "invalid-request"],
  ["CONVERSATION_OVERSIZED_CONTEXT", "invalid-request"],
  ["NO_MODEL", "unavailable"],
  ["RATE_LIMITED", "rate-limited"],
  ["UNAVAILABLE", "unavailable"],
  ["GATEWAY_UNAVAILABLE", "unavailable"],
  ["FORBIDDEN", "authority-denied"],
  ["NOT_FOUND", "invalid-request"],
  ["CONFLICT", "conflict"],
  ["INTERNAL", "internal"],
  ["PRIVATE_CUSTOM_CODE", "unknown"],
])(
  "classifies the closed %s code in a serialized notice when creating its report",
  async (code, kind) => {
    const report = await canonicalSupportReportFixture();
    const create = vi.spyOn(reportApi, "createSupportReport").mockResolvedValue(report);
    vi.spyOn(reportApi, "createSupportReportDownload").mockReturnValue({
      href: "blob:serialized-failure",
      dispose: vi.fn(),
    });
    const original = new ApiError(code, "Request failed", 0);
    original.correlationId = "serialized-failure-123";
    renderInLocale(formatUserError(original, "Request failed"), "en");
    fireEvent.click(screen.getByRole("button", { name: "Create error report" }));
    await screen.findByRole("link", { name: "Download report" });
    expect(create).toHaveBeenCalledWith(
      "serialized-failure-123",
      expect.any(AbortSignal),
      expect.objectContaining({ errorKind: kind }),
    );
  },
);

it.each([
  ["GATEWAY_TIMEOUT", "timeout"],
  ["DESKTOP_CHAT_STREAM_STALLED", "timeout"],
  ["GROUNDING_SCOPE_CHANGED", "conflict"],
])(
  "keeps a plain Error carrying the serialized %s failure attributable in the report",
  async (code, errorKind) => {
    const report = await canonicalSupportReportFixture();
    const create = vi.spyOn(reportApi, "createSupportReport").mockResolvedValue(report);
    vi.spyOn(reportApi, "createSupportReportDownload").mockReturnValue({
      href: "blob:stream-error",
      dispose: vi.fn(),
    });
    const original = new ApiError(code, "Stream failed", 0);
    original.correlationId = "actual-stream-failure";
    const error = new Error(formatUserError(original, "Stream failed"));
    renderInLocale(error, "en");
    fireEvent.click(screen.getByRole("button", { name: "Create error report" }));
    await screen.findByRole("link", { name: "Download report" });
    expect(create).toHaveBeenCalledExactlyOnceWith(
      "actual-stream-failure",
      expect.any(AbortSignal),
      expect.objectContaining({ errorKind }),
    );
  },
);

describe("explicit model readiness recovery", () => {
  it.each(["en", "de"] as const)(
    "opens verification only after the person clicks in %s",
    async (locale) => {
      await loadLocaleMessages(locale);
      const open = vi.fn();
      window.addEventListener(OPEN_MODEL_SETTINGS_EVENT, open);
      try {
        renderInLocale(
          new ApiError("CONVERSATION_MODEL_NOT_READY", "Readiness refused", 400),
          locale,
        );
        const action = screen.getByRole("button", {
          name: locale === "de" ? "Modellprüfung öffnen" : "Open model verification",
        });
        expect(action).toBeVisible();
        expect(open).not.toHaveBeenCalled();
        fireEvent.click(action);
        expect(open).toHaveBeenCalledTimes(1);
        expect(await axe(action.parentElement ?? action)).toHaveNoViolations();
      } finally {
        window.removeEventListener(OPEN_MODEL_SETTINGS_EVENT, open);
      }
    },
  );

  it("does not infer a recovery action from prose in an unrelated error", () => {
    renderInLocale(new ApiError("BAD_REQUEST", "Open Settings > Models", 400), "en");
    expect(screen.queryByRole("button", { name: "Open model verification" })).toBeNull();
  });
});

describe("unknown pending review notice", () => {
  it.each([
    ["en", EN_MESSAGES["chat.pendingObservation.unknown"]],
    ["de", DE_MESSAGES["chat.pendingObservation.unknown"]],
  ] as const)("announces the %s message as an accessible alert", async (locale, message) => {
    const view = renderInLocale(message, locale);
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(message);
    expect(await axe(view.container)).toHaveNoViolations();
  });
});

// The #1300 browser evidence counts visible error notices by this one marker.
it("marks every notice as an error notice", () => {
  const { container } = render(
    <I18nProvider>
      <ErrorNoticeFromError error="failed" fallback="Could not open." />
    </I18nProvider>,
  );
  expect(container.querySelectorAll("[data-error-notice]")).toHaveLength(1);
});

describe("ErrorNoticeFromError while the browser is not connected", () => {
  const refused = new ApiError("BROWSER_SESSION_REQUIRED", "Connect a browser.", 401);
  const title = "Connect the browser to continue";

  it.each([refused, formatUserError(refused, "Could not send.")])(
    "states the wait calmly, without alert, title, code or report",
    (error) => {
      const { container } = renderInLocale(error, "en");

      const card = screen.getByRole("status");
      expect(card).toHaveAttribute("data-tone", "warn");
      expect(card).toHaveAttribute("data-compact");
      expect(card).toHaveTextContent(title);
      expect(card).toHaveTextContent("This browser is not connected.");
      expect(screen.queryByRole("alert")).toBeNull();
      expect(screen.getAllByRole("button")).toHaveLength(1);
      expect(container.querySelector("[data-error-notice]")).toBeNull();
      expect(container).not.toHaveTextContent("BROWSER_SESSION_REQUIRED");
    },
  );

  // The card replaces the error box and keeps the box's distance to what stands above it.
  it("keeps the replaced error box's distance, without a box of its own", () => {
    renderInLocale(refused, "en");

    const css = readFileSync(resolve(__dirname, "ErrorNotice.module.css"), "utf8");
    expect(screen.getByRole("status").parentElement).toHaveClass(String(styles.cmpSessionWait));
    expect(css).toMatch(/\.cmpSessionWait \{\s*display: contents;/u);
    expect(css).toMatch(/\.cmpSessionWait > \[data-compact\] \{\s*margin-top: 10px;/u);
  });

  // messages.html#mapping "Waiting on you, or blocked until you act": no dismiss, it goes by itself.
  it("asks for the connection from the card and has no dismiss", () => {
    const connect = vi.fn();
    const stop = onBrowserConnectRequest(connect);
    renderInLocale(refused, "en", vi.fn());

    fireEvent.click(screen.getByRole("button", { name: "Connect browser" }));
    stop();

    expect(connect).toHaveBeenCalledOnce();
    expect(screen.queryByRole("button", { name: "Dismiss" })).toBeNull();
  });

  it("goes by itself once the browser is connected", () => {
    renderInLocale(refused, "en");
    expect(screen.getByText(title)).toBeVisible();

    act(() => notifyCodingAppSessionEstablished());

    expect(screen.queryByText(title)).toBeNull();
  });
});

// design-system/messages.html#mapping: "Waiting on you, or blocked until you act" is a Warning. A
// Jira connection only the person can repair is that state, not a failure.
describe("a Jira connection that waits for the person", () => {
  async function renderWait(code: string): Promise<{ readonly managePods: () => void }> {
    await Promise.all([loadLocaleMessages("de"), loadOptionalWidgetMessages("de")]);
    window.localStorage.setItem(I18N_STORAGE_KEY, "de");
    const managePods = vi.fn();
    render(
      <ConnectorWindowsProvider value={{ manageServers: vi.fn(), managePods }}>
        <I18nProvider>
          <ErrorNoticeFromError
            error={new ApiError(code, "Private provider detail", 409)}
            fallback="x"
          />
        </I18nProvider>
      </ConnectorWindowsProvider>,
    );
    return { managePods };
  }

  it("shows a rejected token as a warning with the way to the Pod, without a code", async () => {
    const { managePods } = await renderWait("JIRA_AUTHENTICATION_FAILED");
    const card = await screen.findByRole("status", { name: "Neues Jira-Token nötig" });
    expect(card).toHaveAttribute("data-tone", "warn");
    expect(card).toHaveTextContent("Prüfe vor einer weiteren Änderung den Stand in Jira.");
    expect(card).not.toHaveTextContent("JIRA_AUTHENTICATION_FAILED");
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.click(within(card).getByRole("button", { name: "Knowledge Pods öffnen" }));
    expect(managePods).toHaveBeenCalledOnce();
  });

  // The chat hands the notice the formatted sentence, not the refusal itself, and can dismiss it.
  it("shows the same card for a formatted refusal and lets the person dismiss it", async () => {
    await Promise.all([loadLocaleMessages("de"), loadOptionalWidgetMessages("de")]);
    window.localStorage.setItem(I18N_STORAGE_KEY, "de");
    const onDismiss = vi.fn();
    render(
      <I18nProvider>
        <ErrorNoticeFromError
          error={formatUserError(
            new ApiError("JIRA_AUTHENTICATION_FAILED", "Private provider detail", 409),
            "x",
          )}
          fallback="x"
          onDismiss={onDismiss}
        />
      </I18nProvider>,
    );
    const card = await screen.findByRole("status", { name: "Neues Jira-Token nötig" });
    expect(card).toHaveTextContent("ersetze das Token am Jira Pod und verifiziere die Verbindung");
    fireEvent.click(within(card).getByRole("button", { name: "Ausblenden" }));
    expect(onDismiss).toHaveBeenCalledOnce();
    expect(screen.queryByRole("status", { name: "Neues Jira-Token nötig" })).toBeNull();
  });

  it.each([
    ["JIRA_POD_VERIFICATION_REQUIRED", "Jira Pod muss geprüft werden", true],
    ["JIRA_POD_CONNECTION_CHANGED", "Jira-Verbindung geändert", false],
    ["JIRA_POD_UNAVAILABLE", "Jira Pod nicht mehr verfügbar", false],
  ])("shows %s the same calm way", async (code, title, opensPods) => {
    await renderWait(code);
    const card = await screen.findByRole("status", { name: title });
    expect(card).toHaveAttribute("data-tone", "warn");
    expect(within(card).queryByRole("button", { name: "Knowledge Pods öffnen" }) !== null).toBe(
      opensPods,
    );
  });

  it("keeps the failure notice for a state the person cannot wait out", async () => {
    await renderWait("JIRA_POD_UNSUPPORTED_VERSION");
    expect(screen.getByRole("alert")).toHaveTextContent("JIRA_POD_UNSUPPORTED_VERSION");
  });
});

it.each([
  ["GATEWAY_CONTEXT_OVERFLOW", "warn"],
  ["CONVERSATION_MODEL_NOT_READY", "warn"],
  ["CLARIFICATION_NEEDED", "warn"],
  ["REQUEST_CANCELLED", "info"],
  ["CHAT_TURN_IN_PROGRESS", "info"],
  ["NO_MODEL", "hint"],
  ["GATEWAY_TIMEOUT", "danger"],
])("shows %s in the %s level", (code, tone) => {
  const { container } = render(
    <ErrorNoticeFromError error={new ApiError(code, "Request failed", 0)} fallback="Failed." />,
  );
  expect(container.querySelector("[data-tone]")?.getAttribute("data-tone")).toBe(tone);
});

// The session's own signals carry their code through the translated sentence.
describe("a signal of the chat session", () => {
  it.each([
    [MODEL_NOT_READY_ERROR, "warn", "Modellprüfung erforderlich", true],
    [MODEL_CHECK_COOLDOWN_ERROR, "warn", "Wähle ein anderes Modell", true],
    [MODEL_CHECKING_ERROR, "info", "Das Modell wird noch geprüft", false],
    [DRAFT_ATTACHMENTS_UNSAVED_ERROR, "warn", "Deine Anhänge sind noch nicht gespeichert", false],
    [ATTACHMENT_CLEANUP_DEFERRED_ERROR, "info", "Die Bildkopie wird später entfernt", false],
    [SKILL_SELECTION_UNAVAILABLE_ERROR, "danger", "Die Skill-Auswahl konnte nicht", false],
  ])("shows %s at its level with a title of its own", async (signal, tone, title, settings) => {
    await Promise.all([loadLocaleMessages("de"), loadOptionalWidgetMessages("de")]);
    window.localStorage.setItem(I18N_STORAGE_KEY, "de");
    const error = presentChatSessionError(signal, (key, values) =>
      translateOptionalWidget("de", key, values),
    );
    const { container } = render(
      <I18nProvider>
        <ErrorNoticeFromError error={error} fallback="x" />
      </I18nProvider>,
    );
    const card = container.querySelector("[data-tone]");
    expect(card).toHaveAttribute("data-tone", tone);
    expect(card).toHaveTextContent(title);
    expect(card).not.toHaveTextContent("schiefgegangen");
    expect(screen.queryAllByRole("button", { name: "Modelleinstellungen öffnen" })).toHaveLength(
      settings ? 1 : 0,
    );
    if (tone !== "danger") expect(card).not.toHaveTextContent(signal);
  });
});

// design-system/messages.html names a red "Something went wrong" for a missing model as the example
// of what a setup state must never look like.
describe("a setup state the chat session notices itself", () => {
  it.each([
    [NO_CONVERSATION_MODEL_ERROR, "hint", "Es ist kein Modell eingerichtet"],
    [MODEL_SELECTION_HELD_ERROR, "warn", "Wähle ein anderes Modell"],
    [MODEL_SELECTION_REMOVED_ERROR, "warn", "Wähle ein anderes Modell"],
  ])("shows %s as a calm step in the person's language", async (error, tone, title) => {
    await loadLocaleMessages("de");
    window.localStorage.setItem(I18N_STORAGE_KEY, "de");
    const open = vi.fn();
    window.addEventListener(OPEN_MODEL_SETTINGS_EVENT, open);
    const { container } = render(
      <I18nProvider>
        <ErrorNoticeFromError error={error} fallback="x" />
      </I18nProvider>,
    );
    const card = container.querySelector("[data-tone]");
    expect(card).toHaveAttribute("data-tone", tone);
    expect(card).toHaveTextContent(title);
    expect(card).not.toHaveTextContent(/schiefgegangen|Connect a gateway|temporarily|_/u);
    // Nothing failed, so there is nothing to report or to copy: the one action is the next step.
    const actions = screen.getAllByRole("button", { name: /^(?!Fehler ausblenden)/u });
    expect(actions.map((button) => button.textContent)).toContain("Modelleinstellungen öffnen");
    expect(screen.queryByRole("button", { name: /Supportbericht|kopieren/iu })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Modelleinstellungen öffnen" }));
    expect(open).toHaveBeenCalledOnce();
    window.removeEventListener(OPEN_MODEL_SETTINGS_EVENT, open);
  });
});
