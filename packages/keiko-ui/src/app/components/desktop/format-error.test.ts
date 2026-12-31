import { describe, expect, it } from "vitest";
import { CHAT_PATH_ERROR_CODES } from "@oscharko-dev/keiko-contracts/bff-wire";
import { ApiError } from "@/lib/api";
import { I18N_STORAGE_KEY, loadLocaleMessages, resetLoadedMessageCatalogs } from "@/lib/i18n";
import { OPTIONAL_WIDGET_DE_MESSAGES } from "@/lib/i18n-messages.optional.de";
import { OPTIONAL_WIDGET_EN_MESSAGES } from "@/lib/i18n-messages.optional.en";
import { loadOptionalWidgetMessages } from "@/lib/optional-widget-i18n";
import {
  CHAT_ERROR_CODE_TABLE,
  CODE_MESSAGE_KEYS,
  GATEWAY_ERROR_KEYS,
  GROUPS_KEEPING_SERVER_MESSAGE,
  formatUserError,
  toUserErrorNotice,
  type ErrorGroup,
} from "./format-error";
import { translateErrorText as translate } from "./format-error-i18n";

describe("formatUserError", () => {
  it("words a failure in German before the German base catalog has arrived", () => {
    resetLoadedMessageCatalogs();
    window.localStorage.setItem(I18N_STORAGE_KEY, "de");
    try {
      const error = new ApiError("JIRA_AUTHENTICATION_FAILED", "Private provider detail", 409);
      expect(toUserErrorNotice(error, "fallback").title).toBe("Jira-Anmeldung fehlgeschlagen");
    } finally {
      window.localStorage.removeItem(I18N_STORAGE_KEY);
    }
  });

  it.each(["en", "de"] as const)(
    "explains expired Jira credentials and preserves the saved support reference in %s",
    async (locale) => {
      await loadLocaleMessages(locale);
      window.localStorage.setItem(I18N_STORAGE_KEY, locale);
      try {
        const error = new ApiError("JIRA_AUTHENTICATION_FAILED", "Private provider detail", 409);
        error.correlationId = "jira-auth-proof";
        const notice = toUserErrorNotice(error, "Could not send message.");
        expect(notice.title).toBe(
          locale === "en" ? "Jira authentication failed" : "Jira-Anmeldung fehlgeschlagen",
        );
        expect(notice.message).toBe(
          locale === "en"
            ? "Jira rejected the token of this connection. It may have expired or been revoked."
            : "Jira hat das Token dieser Verbindung abgelehnt. Es ist möglicherweise abgelaufen oder widerrufen worden.",
        );
        expect(notice.remediation).toBe(
          locale === "en"
            ? "Open the Knowledge Pods window, replace the token on the Jira Pod and verify the connection. This Chat and its draft stay as they are. Before requesting another change, check its outcome in Jira."
            : "Öffne das Fenster Knowledge Pods, ersetze das Token am Jira Pod und verifiziere die Verbindung. Dieser Chat und sein Entwurf bleiben erhalten. Prüfe vor einer weiteren Änderung den Stand in Jira.",
        );
        const restored = toUserErrorNotice(
          formatUserError(error, "Could not send message."),
          "Could not send message.",
        );
        expect(restored).toEqual(notice);
        expect(restored).toMatchObject({
          code: "JIRA_AUTHENTICATION_FAILED",
          correlationId: "jira-auth-proof",
        });
        expect(JSON.stringify(restored)).not.toContain("Private provider detail");
      } finally {
        window.localStorage.removeItem(I18N_STORAGE_KEY);
        resetLoadedMessageCatalogs();
      }
    },
  );
  // The server's English text is a fallback for other clients: the UI reads these closed codes
  // through the catalogs, so a German clerk reads German and the next step (#4371).
  it.each(
    (["en", "de"] as const).flatMap((locale) =>
      (
        [
          "KNOWLEDGE_POD_UNAVAILABLE",
          "KNOWLEDGE_STORE_UNAVAILABLE",
          "JIRA_POD_UNAVAILABLE",
          "JIRA_POD_VERIFICATION_REQUIRED",
          "JIRA_POD_CONNECTION_CHANGED",
        ] as const
      ).map((code) => [locale, code] as const),
    ),
  )("shows %s %s from the catalog, with a title and a next step", async (locale, code) => {
    await loadLocaleMessages(locale);
    window.localStorage.setItem(I18N_STORAGE_KEY, locale);
    try {
      const serverText = "Server English fallback text that must not be shown";
      const error = new ApiError(code, serverText, 409);
      const notice = toUserErrorNotice(error, "Could not send message.");

      expect(notice.message).not.toBe(serverText);
      expect(notice.title).not.toBe("Request failed");
      expect(notice.remediation).toBeDefined();
      expect(formatUserError(error, "fallback")).toBe(`${notice.message} (${code})`);
      if (locale === "de") {
        expect(`${notice.title} ${notice.message}`).toMatch(/[äöüÄÖÜ]|nicht|Wähle|Prüfe|Versuche/u);
      }
    } finally {
      window.localStorage.removeItem(I18N_STORAGE_KEY);
      resetLoadedMessageCatalogs();
    }
  });
  // Whole-word match, so the check cannot pass by accident on a substring of another word and can
  // be shown to bite: it finds the control name in a wrong next step.
  const namesControl = (text: string, name: string): boolean =>
    new RegExp(
      `(^|[^\\p{L}])${name.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}($|[^\\p{L}])`,
      "u",
    ).test(text);
  it("tells a next step that names the picker above the conversation from the right one", () => {
    expect(namesControl("Open the Sources menu, then try again.", "Sources")).toBe(true);
    expect(namesControl("Choose the Jira Pod in Connectors.", "Sources")).toBe(false);
    expect(namesControl("Wähle es unter Wissensquellen aus.", "Wissensquellen")).toBe(true);
  });
  // The next step of a Jira Pod refusal names the control where the Pod is switched on. The name
  // comes from that control's own catalog entry, so a rename fails here instead of leaving a clerk
  // looking for a menu that no longer exists under that name (#4371).
  it.each(
    (["en", "de"] as const).flatMap((locale) =>
      (["JIRA_POD_UNAVAILABLE", "JIRA_POD_CONNECTION_CHANGED"] as const).map(
        (code) => [locale, code] as const,
      ),
    ),
  )("names the Connectors menu as the control in the %s next step of %s", async (locale, code) => {
    await loadLocaleMessages(locale);
    window.localStorage.setItem(I18N_STORAGE_KEY, locale);
    try {
      const optional = locale === "en" ? OPTIONAL_WIDGET_EN_MESSAGES : OPTIONAL_WIDGET_DE_MESSAGES;
      const controlName = optional["chat.connectors.title"];
      const notice = toUserErrorNotice(new ApiError(code, "Server text", 409), "Could not send.");

      expect(notice.remediation).toContain(controlName);
      // The picker above the conversation is "Sources"; the refusal must not send the clerk there.
      const groundingLabel = optional["chat.grounding.label"];
      if (groundingLabel === undefined) throw new TypeError("Missing the picker's label");
      if (notice.remediation === undefined) throw new TypeError("Missing the next step");
      expect(namesControl(notice.remediation, groundingLabel)).toBe(false);
    } finally {
      window.localStorage.removeItem(I18N_STORAGE_KEY);
      resetLoadedMessageCatalogs();
    }
  });
  it("falls back to the server's text for a refusal code the catalogs do not know", async () => {
    await loadLocaleMessages("de");
    window.localStorage.setItem(I18N_STORAGE_KEY, "de");
    try {
      const error = new ApiError("JIRA_POD_SOMETHING_NEW", "Plain server text.", 409);
      const notice = toUserErrorNotice(error, "Could not send message.");

      expect(notice.message).toBe("Plain server text.");
      // The server's sentence stays as it is; the title is Keiko's own and in the window's language.
      expect(notice.title).toBe("Anfrage fehlgeschlagen");
      expect(notice.remediation).toBeUndefined();
      expect(formatUserError(error, "fallback")).toBe(
        "Plain server text. (JIRA_POD_SOMETHING_NEW)",
      );
    } finally {
      window.localStorage.removeItem(I18N_STORAGE_KEY);
      resetLoadedMessageCatalogs();
    }
  });

  it.each(["en", "de"] as const)(
    "explains unavailable Chat capabilities without service-specific checks in %s",
    async (locale) => {
      await loadLocaleMessages(locale);
      window.localStorage.setItem(I18N_STORAGE_KEY, locale);
      try {
        const error = new ApiError(
          "CONVERSATION_UNAVAILABLE_MODEL",
          "The selected model cannot use the connected tools. Choose a model with tool calling.",
          400,
        );
        error.correlationId = "tool-capability-proof";
        const notice = toUserErrorNotice(error, "Could not send message.");
        expect(notice.title).toBe(
          locale === "de" ? "Modellfunktion nicht verfügbar" : "Model capability unavailable",
        );
        expect(notice.remediation).toBe(
          locale === "de"
            ? "Wähle ein verfügbares Chat-Modell, das die benötigten Funktionen unterstützt."
            : "Choose an available Chat model that supports the required capabilities.",
        );
        expect(notice.message).toBe(
          locale === "de"
            ? "Das ausgewählte Modell kann die benötigten Chat-Funktionen derzeit nicht ausführen."
            : "The selected model cannot currently run the required Chat capabilities.",
        );
        expect(`${notice.message} ${notice.remediation}`).not.toMatch(
          /Jira|connected tools|verbundenen Werkzeuge|tool.call|Settings|check|disconnect|Einstellungen|prüf|trenn/iu,
        );
        const nonTool = toUserErrorNotice(
          new ApiError(
            "CONVERSATION_UNAVAILABLE_MODEL",
            "Selected model is not available for conversation. Pick a chat-capable model.",
            400,
          ),
          "Could not send message.",
        );
        expect(nonTool.message).toBe(notice.message);
        expect(nonTool.remediation).toBe(notice.remediation);
        expect(notice.correlationId).toBe("tool-capability-proof");
        expect(notice.code).toBe("CONVERSATION_UNAVAILABLE_MODEL");
        expect(formatUserError(error, "Could not send message.")).toContain(
          "CONVERSATION_UNAVAILABLE_MODEL",
        );
      } finally {
        window.localStorage.removeItem(I18N_STORAGE_KEY);
        resetLoadedMessageCatalogs();
      }
    },
  );
  it.each(["en", "de"] as const)(
    "directs a missing, stale or changed readiness proof to model verification after a saved error round trip in %s",
    async (locale) => {
      await loadLocaleMessages(locale);
      window.localStorage.setItem(I18N_STORAGE_KEY, locale);
      try {
        const error = new ApiError(
          "CONVERSATION_MODEL_NOT_READY",
          "Private provider detail must not determine the recovery action.",
          400,
        );
        error.correlationId = "readiness-proof-support";
        const notice = toUserErrorNotice(error, "Could not send message.");
        expect(notice.title).toBe(
          locale === "de" ? "Modellprüfung erforderlich" : "Model verification needed",
        );
        expect(notice.message).toBe(
          locale === "de"
            ? "Die Bereitschaftsprüfung für das ausgewählte Modell fehlt, ist nicht mehr gültig oder ist fehlgeschlagen."
            : "A readiness check is missing, no longer valid, or failed for the selected model.",
        );
        expect(notice.remediation).toBe(
          locale === "de"
            ? "Öffne Einstellungen > Modelle, führe die Bereitschaftsprüfung für das ausgewählte Modell aus und sende deine Nachricht anschließend erneut."
            : "Open Settings > Models, run the readiness check for the selected model, then send your message again.",
        );
        const restored = toUserErrorNotice(
          formatUserError(error, "Could not send message."),
          "Could not send message.",
        );
        expect(restored).toEqual(notice);
        expect(restored).toMatchObject({
          code: "CONVERSATION_MODEL_NOT_READY",
          correlationId: "readiness-proof-support",
        });
        expect(JSON.stringify(restored)).not.toContain("Private provider detail");
        expect(notice.remediation).not.toBe(
          translate(locale, "chat.error.capabilityUnavailable.remediation"),
        );
      } finally {
        window.localStorage.removeItem(I18N_STORAGE_KEY);
        resetLoadedMessageCatalogs();
      }
    },
  );
  it.each(["en", "de"] as const)(
    "localizes caller admission without claiming context overflow (%s)",
    async (locale) => {
      await loadLocaleMessages(locale);
      window.localStorage.setItem(I18N_STORAGE_KEY, locale);
      try {
        const error = new ApiError(
          "GATEWAY_ATTEMPT_ADMISSION_DENIED",
          "Caller synthesis attempt grant exhausted before dispatch",
          403,
        );
        error.correlationId = "caller-admission-support";
        const notice = toUserErrorNotice(error, "Could not send message.");
        expect(notice.title).toBe(
          locale === "de" ? "Versuchsgrenze der Anfrage erreicht" : "Request attempt limit reached",
        );
        expect(notice.message).toBe(
          locale === "de"
            ? "Keiko hat weitere Modellversuche gestoppt, um die Grenzen dieser Anfrage einzuhalten. Ein früherer Versuch kann Tokens verwendet haben, obwohl keine Antwort empfangen wurde."
            : "Keiko stopped further model attempts to stay within this request's limits. An earlier attempt may have used tokens even though no answer was received.",
        );
        expect(notice.remediation).toBe(
          translate(locale, "chat.error.attemptAdmission.remediation"),
        );
        expect(notice.code).toBe("GATEWAY_ATTEMPT_ADMISSION_DENIED");
        expect(notice.correlationId).toBe("caller-admission-support");
        expect(notice.title).not.toBe(translate(locale, "chat.error.contextOverflow.title"));
        expect(notice.remediation).not.toBe(
          translate(locale, "chat.error.contextOverflow.remediation"),
        );
      } finally {
        window.localStorage.removeItem(I18N_STORAGE_KEY);
        resetLoadedMessageCatalogs();
      }
    },
  );

  it("explains changed connected sources in the selected locale and preserves support attribution", async () => {
    await loadLocaleMessages("de");
    window.localStorage.setItem(I18N_STORAGE_KEY, "de");
    try {
      const error = new ApiError(
        "GROUNDING_SCOPE_CHANGED",
        "The grounded source scope changed before the turn could run.",
        409,
      );
      error.correlationId = "scope-support-id";
      const notice = toUserErrorNotice(error, "Could not send message.");
      expect(notice.title).toBe("Verbundene Quellen wurden geändert");
      expect(notice.message).toBe(
        "Die verbundenen Quellen haben sich zwischenzeitlich geändert. Die Anfrage wurde nicht mit einer veralteten Quellenliste ausgeführt.",
      );
      expect(notice.remediation).toBe(
        "Prüfe die aktuellen Quellen des Chats und sende deine Anfrage anschließend erneut.",
      );
      expect(notice.code).toBe("GROUNDING_SCOPE_CHANGED");
      expect(notice.correlationId).toBe("scope-support-id");
    } finally {
      window.localStorage.removeItem(I18N_STORAGE_KEY);
      resetLoadedMessageCatalogs();
    }
  });

  it("keeps user-facing API messages first while preserving the support code", () => {
    expect(
      formatUserError(new ApiError("GATEWAY_UPSTREAM_FAILURE", "Model timed out", 502), "Retry"),
    ).toBe("Model timed out (GATEWAY_UPSTREAM_FAILURE)");
  });

  it("uses the caller fallback when an API error has no human message", () => {
    expect(formatUserError(new ApiError("INTERNAL", "  ", 500), "Could not send message")).toBe(
      "Could not send message (INTERNAL)",
    );
  });

  // #3591: the wording applies to EVERY GATEWAY_TIMEOUT, not only a bare/empty raw message — a
  // slow gateway is not a broken gateway, and the customer-facing text must say so consistently
  // instead of surfacing whatever the provider's own timeout message happened to be.
  it("turns gateway timeout codes into an actionable chat error that never blames prompt size", () => {
    const formatted = formatUserError(
      new ApiError("GATEWAY_TIMEOUT", "request for 'x' timed out while reading stream", 503),
      "Retry",
    );
    expect(formatted).toBe(
      "The model gateway did not complete the request within Keiko's wait limit. Keiko keeps waiting for minutes on a slow gateway, so this usually means the gateway or the model stalled — not that the request was too large. (GATEWAY_TIMEOUT)",
    );
    expect(formatted.toLowerCase()).not.toContain("prompt");
  });

  it("names Keiko's own time limit and blames neither the model nor the gateway", () => {
    const formatted = formatUserError(
      new ApiError("GATEWAY_CALLER_DEADLINE", "request for 'x' timed out", 503),
      "Retry",
    );
    expect(formatted).toBe(
      "Keiko stopped waiting at its own time limit for this step. This does not mean the model or the gateway failed. (GATEWAY_CALLER_DEADLINE)",
    );
  });

  it("maps a provider output-budget exhaustion to its own actionable chat error", () => {
    expect(
      formatUserError(
        new ApiError(
          "GATEWAY_OUTPUT_EXHAUSTED",
          "provider exhausted the output budget for 'x' before producing any content",
          200,
        ),
        "Retry",
      ),
    ).toBe(
      "The model used its whole output budget before producing an answer, usually on reasoning. Have the gateway declare a larger max_output_tokens for this model, or choose a model with a smaller reasoning share, then retry. (GATEWAY_OUTPUT_EXHAUSTED)",
    );
  });

  it("does not expose raw unknown values to alert regions", () => {
    expect(formatUserError({ code: "INTERNAL" }, "Something went wrong")).toBe(
      "Something went wrong",
    );
  });

  it("normalizes broad connected-source errors into actionable notice fields", () => {
    const notice = toUserErrorNotice(
      new ApiError(
        "BAD_REQUEST",
        "Your question is too broad to search the connected sources.",
        400,
      ),
      "Could not send message.",
    );

    expect(notice).toEqual({
      title: "Narrow the connected-source question",
      message: "Your question is too broad to search the connected sources.",
      code: "BAD_REQUEST",
      remediation:
        "Ask about a specific file, folder, symbol, identifier, or exact phrase. For broad questions over large project folders, narrow the Files scope first.",
    });
  });

  it("renders clarification responses as conversation guidance instead of broad request failures", () => {
    const notice = toUserErrorNotice(
      new ApiError(
        "CLARIFICATION_NEEDED",
        "Keiko braucht mehr Kontext, um die verbundenen Quellen gezielt zu durchsuchen.",
        400,
      ),
      "Could not send message.",
    );

    expect(notice).toEqual({
      title: "Keiko needs more context",
      message: "Keiko needs more context to search the connected sources.",
      code: "CLARIFICATION_NEEDED",
      remediation: "Name a specific file, an identifier, an error message, or an exact phrase.",
    });
  });

  // The sentences `clarificationUserMessage` of the server builds; its test pins them.
  it.each([
    [
      'Die verbundene Quelle enthält nichts Durchsuchbares. Zum Beispiel: "Which folder should I look at?" oder "Which file?"',
      'The connected source contains nothing that can be searched. For example: "Which folder should I look at?" or "Which file?"',
    ],
    [
      'Die verbundene Quelle konnte nicht durchsucht werden. Zum Beispiel: "Reselect files or a directory before asking."',
      'The connected source could not be searched. For example: "Reselect files or a directory before asking."',
    ],
    [
      "Keiko braucht mehr Kontext, um die verbundenen Quellen gezielt zu durchsuchen. Nenne eine konkrete Datei, einen Identifier, eine Fehlermeldung oder eine exakte Phrase.",
      "Keiko needs more context to search the connected sources.",
    ],
    ["Ein Satz, den Keiko nicht kennt.", "Ein Satz, den Keiko nicht kennt."],
  ])("gives the clarification %s in the language of the interface", (server, english) => {
    const error = new ApiError("CLARIFICATION_NEEDED", server, 400);
    expect(toUserErrorNotice(error, "x").message).toBe(english);
    window.localStorage.setItem(I18N_STORAGE_KEY, "de");
    try {
      expect(toUserErrorNotice(error, "x").message).toBe(server);
    } finally {
      window.localStorage.removeItem(I18N_STORAGE_KEY);
    }
  });

  // PR #3602 review: title, message AND remediation of a gateway notice follow the selected locale
  // together; a German notice must not carry an English recovery instruction.
  it("localizes the whole gateway notice for the selected locale", async () => {
    await loadLocaleMessages("de");
    window.localStorage.setItem(I18N_STORAGE_KEY, "de");
    try {
      for (const code of ["GATEWAY_TIMEOUT", "GATEWAY_OUTPUT_EXHAUSTED"] as const) {
        const notice = toUserErrorNotice(new ApiError(code, code, 503), "Could not send message.");
        const key = code === "GATEWAY_TIMEOUT" ? "gatewayTimeout" : "gatewayOutputExhausted";
        expect(notice.title).toBe(translate("de", `chat.error.${key}.title`));
        expect(notice.message).toBe(translate("de", `chat.error.${key}.message`));
        expect(notice.remediation).toBe(translate("de", `chat.error.${key}.remediation`));
        expect(notice.remediation).not.toBe(translate("en", `chat.error.${key}.remediation`));
      }
    } finally {
      window.localStorage.removeItem(I18N_STORAGE_KEY);
      resetLoadedMessageCatalogs();
    }
  });

  // PR #3678 audit (finding 3): the server answers CONVERSATION_OVERSIZED_CONTEXT for an oversized
  // attachment or document context as well, so only the gateway-layer overflow code may carry the
  // context-window notice. Resending an oversized attachment fails the same way.
  describe("context-size failures", () => {
    const overflowKeys = [
      "chat.error.contextOverflow.title",
      "chat.error.contextOverflow.message",
      "chat.error.contextOverflow.remediation",
    ] as const;

    it("maps GATEWAY_CONTEXT_OVERFLOW to the whole context-window notice", () => {
      const notice = toUserErrorNotice(
        new ApiError("GATEWAY_CONTEXT_OVERFLOW", "provider reported context length exceeded", 413),
        "Could not send message.",
      );
      expect(notice).toMatchObject({
        title: translate("en", overflowKeys[0]),
        message: translate("en", overflowKeys[1]),
        remediation: translate("en", overflowKeys[2]),
        code: "GATEWAY_CONTEXT_OVERFLOW",
      });
    });

    it("keeps an oversized attachment on its own attachment message", () => {
      const serverMessage =
        "Attached content exceeds the conversation context budget. Remove or shorten attachments.";
      const notice = toUserErrorNotice(
        new ApiError("CONVERSATION_OVERSIZED_CONTEXT", serverMessage, 400),
        "Could not send message.",
      );
      expect(notice.code).toBe("CONVERSATION_OVERSIZED_CONTEXT");
      expect(notice.message).toBe(translate("en", "chat.error.attachmentOversized.message"));
      expect(notice.message).toMatch(/attached content/iu);
      expect(notice.message).not.toMatch(/context window/iu);
      expect(notice.message).not.toBe(translate("en", overflowKeys[1]));
      expect(notice.title).not.toBe(translate("en", overflowKeys[0]));
      expect(notice.remediation).not.toBe(translate("en", overflowKeys[2]));
    });

    it("carries the attachment message through the formatted-string round trip", () => {
      const error = new ApiError("CONVERSATION_OVERSIZED_CONTEXT", "server text", 400);
      error.correlationId = "req-attachment-1";
      const text = formatUserError(error, "Could not send message.");
      expect(text).toBe(
        `${translate("en", "chat.error.attachmentOversized.message")} (CONVERSATION_OVERSIZED_CONTEXT) [correlationId:req-attachment-1]`,
      );
      const notice = toUserErrorNotice(text, "Could not send message.");
      expect(notice.message).toBe(translate("en", "chat.error.attachmentOversized.message"));
      expect(notice.correlationId).toBe("req-attachment-1");
      expect(notice.title).not.toBe(translate("en", overflowKeys[0]));
    });

    it("localizes the attachment message and never falls back to the context-window text", async () => {
      await loadLocaleMessages("de");
      window.localStorage.setItem(I18N_STORAGE_KEY, "de");
      try {
        const notice = toUserErrorNotice(
          new ApiError("CONVERSATION_OVERSIZED_CONTEXT", "server text", 400),
          "Could not send message.",
        );
        expect(notice.message).toBe(translate("de", "chat.error.attachmentOversized.message"));
        expect(notice.message).not.toBe(translate("en", "chat.error.attachmentOversized.message"));
        expect(notice.message).not.toBe(translate("de", overflowKeys[1]));
      } finally {
        window.localStorage.removeItem(I18N_STORAGE_KEY);
        resetLoadedMessageCatalogs();
      }
    });

    it("maps a stalled answer stream to its own localized notice", () => {
      const notice = toUserErrorNotice(
        new ApiError("DESKTOP_CHAT_STREAM_STALLED", "stopped delivering", 504),
        "Could not send message.",
      );
      expect(notice).toMatchObject({
        title: translate("en", "chat.error.streamStalled.title"),
        message: translate("en", "chat.error.streamStalled.message"),
        remediation: translate("en", "chat.error.streamStalled.remediation"),
        code: "DESKTOP_CHAT_STREAM_STALLED",
      });
    });

    // PR #3678 audit (finding 11): the user sees this notice only after the single automatic retry
    // on an adopted window already failed, so it cannot promise adoption or that a resend helps.
    it("states the window adoption conditionally and does not promise a working resend", async () => {
      const english = translate("en", overflowKeys[1]);
      expect(english).toContain("If the provider reports its window");
      expect(english).not.toMatch(/automatically/iu);
      expect(translate("en", overflowKeys[2])).not.toMatch(/send the message again/iu);
      await loadLocaleMessages("de");
      try {
        expect(translate("de", overflowKeys[1])).toMatch(/^.*Meldet der Anbieter sein Fenster/u);
        expect(translate("de", overflowKeys[1])).not.toMatch(/automatisch/iu);
        expect(translate("de", overflowKeys[2])).not.toMatch(/erneut/iu);
      } finally {
        resetLoadedMessageCatalogs();
      }
    });
  });

  it("adds gateway timeout title and remediation for structured notices", () => {
    const notice = toUserErrorNotice(
      new ApiError("GATEWAY_TIMEOUT", "GATEWAY_TIMEOUT", 503),
      "Could not send message.",
    );

    expect(notice).toEqual({
      title: "Model gateway did not answer in time",
      message:
        "The model gateway did not complete the request within Keiko's wait limit. Keiko keeps waiting for minutes on a slow gateway, so this usually means the gateway or the model stalled — not that the request was too large.",
      code: "GATEWAY_TIMEOUT",
      remediation:
        "Retry, or check gateway URL, proxy, and deployment in Settings if it keeps happening.",
    });
  });

  it("adds output-exhausted title and remediation for structured notices", () => {
    const notice = toUserErrorNotice(
      new ApiError(
        "GATEWAY_OUTPUT_EXHAUSTED",
        "provider exhausted the output budget for 'x' before producing any content",
        200,
      ),
      "Could not send message.",
    );

    expect(notice).toEqual({
      title: "Model ran out of output budget",
      message:
        "The model used its whole output budget before producing an answer, usually on reasoning. Have the gateway declare a larger max_output_tokens for this model, or choose a model with a smaller reasoning share, then retry.",
      code: "GATEWAY_OUTPUT_EXHAUSTED",
      remediation:
        "Raise the model's max output tokens in Settings, or switch to a model with a smaller reasoning share, then retry.",
    });
  });

  it("parses the trailing support code from formatted error strings", () => {
    expect(toUserErrorNotice("Gateway returned 502. (GATEWAY_UPSTREAM_FAILURE)", "Retry")).toEqual({
      title: "Request failed",
      message: "Gateway returned 502.",
      code: "GATEWAY_UPSTREAM_FAILURE",
      remediation: undefined,
    });
  });

  it("redacts common credential-shaped strings before formatting", () => {
    const raw = new Error("Gateway failed with Bearer sk-test-1234567890ABCDEFGH");
    expect(formatUserError(raw, "Retry")).toBe("Gateway failed with [REDACTED]");
  });

  it("redacts the full ASCII credential alphabet used by bearer and GitHub tokens", () => {
    const raw = new Error("Bearer Az09._~+/=-Az09; gho_Az09_Az09_Az09; ghp_09Za_09Za_09Za");
    expect(formatUserError(raw, "Retry")).toBe("[REDACTED]; [REDACTED]; [REDACTED]");
  });

  it.each([
    ["github", "pat", "Aa1Bb2Cc3Dd4Ee5Ff6Gg7H", "Aa1Bb2Cc3Dd4Ee5Ff6Gg7Hh8Ii9"].join("_"),
    ["npm", "Aa1Bb2Cc3Dd4Ee5Ff6Gg7Hh8Ii9Jj0Kk1Ll2"].join("_"),
    ["glpat", "Aa1Bb2Cc3Dd4Ee5Ff6Gg"].join("-"),
  ])("redacts an issuer-prefixed access token %#", (token) => {
    expect(formatUserError(new Error(`Install failed for ${token}.`), "Retry")).toBe(
      "Install failed for [REDACTED].",
    );
  });

  it.each(["=", "/", ".", "+", "-", "~"])("redacts bearer tokens ending with %s", (suffix) => {
    const raw = new Error(`Bearer Az09Az09Az09${suffix}`);
    expect(formatUserError(raw, "Retry")).toBe("[REDACTED]");
  });

  it("captures a plain Error's message when it is not wrapped in ApiError", () => {
    expect(toUserErrorNotice(new Error("boom"), "Retry")).toEqual({
      title: "Something went wrong",
      message: "boom",
      code: undefined,
      remediation: undefined,
    });
  });

  it("falls back to the caller's default when the thrown value is neither a string nor an Error", () => {
    expect(toUserErrorNotice({ unexpected: true }, "Could not send message.")).toEqual({
      title: "Something went wrong",
      message: "Could not send message.",
      code: undefined,
      remediation: undefined,
    });
  });

  // RB-6 / ADR-0173 D5 — the correlation id gains its own structured field and a matching trailing
  // segment in the formatted string, so the round trip every desktop chat error surface already
  // uses (formatUserError -> setError(string) -> toUserErrorNotice) does not silently drop it.
  it("appends a support id segment to the formatted string when the ApiError carries one", () => {
    const error = new ApiError("GATEWAY_UPSTREAM_FAILURE", "Model timed out", 502);
    error.correlationId = "req-a1b2c3d4";
    expect(formatUserError(error, "Retry")).toBe(
      "Model timed out (GATEWAY_UPSTREAM_FAILURE) [correlationId:req-a1b2c3d4]",
    );
  });

  it("omits the support id segment when the ApiError carries none", () => {
    expect(
      formatUserError(new ApiError("GATEWAY_UPSTREAM_FAILURE", "Model timed out", 502), "Retry"),
    ).toBe("Model timed out (GATEWAY_UPSTREAM_FAILURE)");
  });

  it("puts the ApiError's correlationId directly on the structured notice", () => {
    const error = new ApiError("GATEWAY_TIMEOUT", "GATEWAY_TIMEOUT", 503);
    error.correlationId = "req-timeout-9999";
    expect(toUserErrorNotice(error, "Could not send message.").correlationId).toBe(
      "req-timeout-9999",
    );
  });

  it("leaves correlationId undefined on the structured notice when the ApiError carries none", () => {
    const notice = toUserErrorNotice(
      new ApiError("GATEWAY_TIMEOUT", "GATEWAY_TIMEOUT", 503),
      "Could not send message.",
    );
    expect(notice.correlationId).toBeUndefined();
  });

  it("recovers the correlationId and the trailing code from a formatUserError round trip", () => {
    const error = new ApiError("GATEWAY_UPSTREAM_FAILURE", "Model timed out", 502);
    error.correlationId = "req-roundtrip-0007";
    const formatted = formatUserError(error, "Retry");

    const notice = toUserErrorNotice(formatted, "Retry");
    expect(notice.message).toBe("Model timed out");
    expect(notice.code).toBe("GATEWAY_UPSTREAM_FAILURE");
    expect(notice.correlationId).toBe("req-roundtrip-0007");
  });

  it("does not mistake an unrelated trailing bracket for a support id segment", () => {
    const notice = toUserErrorNotice("Path not found [some/other/note]", "Retry");
    expect(notice.correlationId).toBeUndefined();
    expect(notice.message).toBe("Path not found [some/other/note]");
  });

  it("stays fast against an adversarial message with no trailing support code (S8786)", () => {
    // The former `/\s+\(([A-Z][A-Z0-9_/-]{2,})\)\s*$/` has an unanchored leading `\s+`, so a long
    // internal whitespace run that never reaches a "(CODE)" suffix drove O(n²) backtracking
    // (empirically ~530ms at 32,000 chars pre-fix on this machine). Non-space start/end characters
    // keep `toUserErrorNotice`'s own `.trim()` from shrinking the string before it is parsed. The
    // manual character scan is O(n).
    const adversarial = `Error: ${" ".repeat(20_000)}!`;
    const start = Date.now();
    const notice = toUserErrorNotice(adversarial, "Retry");
    // A loaded runner makes a wall-clock verdict flaky (ADR-0139 D1).
    if (process.env.KEIKO_ENFORCE_WALL_CLOCK_BUDGETS === "1")
      expect(Date.now() - start).toBeLessThan(1500);
    expect(notice.code).toBeUndefined();
  });

  // #3241 review — the trailing "[correlationId:...]" segment is peeled off with plain string
  // search (extractTrailingSupportId), not a validating parser: it accepts whatever sits between
  // the prefix and the final "]". These cases pin that malformed/hostile input is never silently
  // dropped — either the value is extracted verbatim, or (when extraction can't apply cleanly) the
  // raw text stays fully visible in notice.message instead of vanishing.
  it("keeps an empty support id suffix fully visible instead of silently dropping it", () => {
    const notice = toUserErrorNotice(
      "Model timed out (GATEWAY_UPSTREAM_FAILURE) [correlationId:]",
      "Retry",
    );
    expect(notice.correlationId).toBeUndefined();
    expect(notice.message).toBe("Model timed out (GATEWAY_UPSTREAM_FAILURE) [correlationId:]");
  });

  it("accepts an oversized (>128 char) correlation id without truncating it", () => {
    const longId = "a".repeat(200);
    const notice = toUserErrorNotice(
      `Model timed out (CODE_XYZ) [correlationId:${longId}]`,
      "Retry",
    );
    expect(notice.correlationId).toBe(longId);
    expect(notice.correlationId).toHaveLength(200);
    expect(notice.message).toBe("Model timed out");
    expect(notice.code).toBe("CODE_XYZ");
  });

  it("uses the last of two repeated support id suffixes and keeps the first one visible in the message", () => {
    const notice = toUserErrorNotice(
      "Model timed out (GATEWAY_UPSTREAM_FAILURE) [correlationId:req-first] [correlationId:req-second]",
      "Retry",
    );
    expect(notice.correlationId).toBe("req-second");
    expect(notice.message).toBe(
      "Model timed out (GATEWAY_UPSTREAM_FAILURE) [correlationId:req-first]",
    );
  });

  it("carries a CRLF-hostile correlation id through verbatim without corrupting the message", () => {
    const hostileId = "req-1\r\nX-Injected: evil";
    const notice = toUserErrorNotice(
      `Model timed out (CODE_XYZ) [correlationId:${hostileId}]`,
      "Retry",
    );
    expect(notice.correlationId).toBe(hostileId);
    expect(notice.message).toBe("Model timed out");
    expect(notice.code).toBe("CODE_XYZ");
  });

  it("carries an HTML-hostile correlation id through verbatim without corrupting the message", () => {
    const hostileId = "<script>alert(1)</script>";
    const notice = toUserErrorNotice(
      `Model timed out (CODE_XYZ) [correlationId:${hostileId}]`,
      "Retry",
    );
    expect(notice.correlationId).toBe(hostileId);
    expect(notice.message).toBe("Model timed out");
    expect(notice.code).toBe("CODE_XYZ");
  });

  it("does not crash on a correlation id value that itself embeds a second support id prefix, and keeps the leftover text visible", () => {
    const notice = toUserErrorNotice(
      "Model timed out (CODE) [correlationId:evil[correlationId:nested]]",
      "Retry",
    );
    expect(notice.correlationId).toBe("nested]");
    expect(notice.message).toBe("Model timed out (CODE) [correlationId:evil");
  });

  it("does not treat a literal 'Support ID:' label in the message text as the internal correlation id marker", () => {
    const notice = toUserErrorNotice(
      "Model timed out (GATEWAY_UPSTREAM_FAILURE) Support ID: req-visible-999",
      "Retry",
    );
    expect(notice.correlationId).toBeUndefined();
    expect(notice.message).toBe(
      "Model timed out (GATEWAY_UPSTREAM_FAILURE) Support ID: req-visible-999",
    );
  });
});

// #4355: every code a person can reach on the Chat path has text, in both languages, by what the
// person can do about it. A code with neither a group, a notice of its own nor an explicit
// "never shown" reason fails here (and, through the table's type, the build).
describe("the Chat error code table", () => {
  const GROUPS: readonly ErrorGroup[] = [
    "retry",
    "stopped",
    "inProgress",
    "modelDeclined",
    "gatewaySignIn",
    "proxyUnreachable",
    "proxySignIn",
    "proxyFailed",
    "proxyBlocked",
    "gatewayCertificate",
    "configChanged",
    "configInvalid",
    "modelUnavailable",
    "noModel",
    "tooLarge",
    "unsupported",
    "invalidPath",
    "reload",
    "chatClosed",
    "regenerateRefused",
    "other",
  ];
  const PARTS = ["title", "message", "remediation"] as const;
  const placeholders = (text: string): string[] => text.match(/\{\w+\}/gu)?.sort() ?? [];

  it("gives every reachable code a group, an own notice or a stated reason, and nothing else", () => {
    expect(Object.keys(CHAT_ERROR_CODE_TABLE).sort()).toEqual([...CHAT_PATH_ERROR_CODES].sort());
    for (const code of CHAT_PATH_ERROR_CODES) {
      const entry = CHAT_ERROR_CODE_TABLE[code];
      if ("group" in entry) expect(GROUPS, code).toContain(entry.group);
      else if ("neverShown" in entry) expect(entry.neverShown.length, code).toBeGreaterThan(10);
      else {
        // `own`: the code really has a notice of its own.
        const hasOwn =
          code in GATEWAY_ERROR_KEYS ||
          code in CODE_MESSAGE_KEYS ||
          code === "CLARIFICATION_NEEDED";
        expect(hasOwn, `${code} claims an own notice but has none`).toBe(true);
      }
    }
  });

  // A group that keeps the server's message words its title and remedy only.
  const partsOf = (group: ErrorGroup): readonly (typeof PARTS)[number][] =>
    GROUPS_KEEPING_SERVER_MESSAGE.has(group) ? ["title", "remediation"] : PARTS;
  const membersOf = (group: ErrorGroup): string[] =>
    CHAT_PATH_ERROR_CODES.filter((code) => {
      const entry = CHAT_ERROR_CODE_TABLE[code];
      return "group" in entry && entry.group === group;
    }).sort();
  const sorted = (codes: string[]): string[] => [...codes].sort();

  // The advice of a group must be true for EVERY code in it. The groups whose advice depends on the
  // code being transient or on the person doing one thing are pinned member by member, so a code
  // cannot be added to one without a deliberate change here.
  it("keeps each group's advice true for every code in it", () => {
    expect(membersOf("retry")).toEqual(
      sorted([
        "GATEWAY_TRANSPORT",
        "GATEWAY_RATE_LIMIT",
        "GATEWAY_CIRCUIT_OPEN",
        "GATEWAY_PROVIDER_ERROR",
        "GATEWAY_MALFORMED_TOOL_CALL",
        "CHAT_TOOL_TIMEOUT",
        "CHAT_TOOL_UNAVAILABLE",
        "TOO_MANY_STREAMS",
        "UNAVAILABLE",
        "STARTUP_RECOVERY_PENDING",
      ]),
    );
    expect(membersOf("inProgress")).toEqual(sorted(["CHAT_TURN_IN_PROGRESS"]));
    expect(membersOf("modelDeclined")).toEqual(sorted(["GATEWAY_MODEL_REFUSAL"]));
    expect(membersOf("chatClosed")).toEqual(sorted(["CHAT_CLOSED"]));
    expect(membersOf("regenerateRefused")).toEqual(sorted(["NOT_APPLIABLE"]));
    expect(membersOf("proxyBlocked")).toEqual(sorted(["GATEWAY_PROXY_BLOCKED_BY_POLICY"]));
    expect(membersOf("configChanged")).toEqual(sorted(["GATEWAY_CONFIG_CHANGED"]));
    expect(membersOf("stopped")).toEqual(
      sorted(["REQUEST_CANCELLED", "CANCELLED", "GATEWAY_CANCELLED"]),
    );
  });

  it.each(["en", "de"] as const)("has every text of every group in %s", async (locale) => {
    await loadLocaleMessages(locale);
    for (const group of GROUPS) {
      for (const part of partsOf(group)) {
        const key = `chat.error.group.${group}.${part}` as Parameters<typeof translate>[1];
        const text = translate(locale, key);
        expect(text, key).not.toBe(key);
        expect(text.length, key).toBeGreaterThan(5);
      }
    }
  });

  it("words German with the same placeholders and not as English", async () => {
    await Promise.all([loadLocaleMessages("en"), loadLocaleMessages("de")]);
    for (const group of GROUPS) {
      for (const part of partsOf(group)) {
        const key = `chat.error.group.${group}.${part}` as Parameters<typeof translate>[1];
        expect(translate("de", key), key).not.toBe(translate("en", key));
        expect(placeholders(translate("de", key)), key).toEqual(placeholders(translate("en", key)));
      }
    }
  });

  it.each([
    ["GATEWAY_RATE_LIMIT", "retry"],
    ["REQUEST_CANCELLED", "stopped"],
    ["CHAT_TURN_IN_PROGRESS", "inProgress"],
    ["GATEWAY_MODEL_REFUSAL", "modelDeclined"],
    ["GATEWAY_AUTHENTICATION", "gatewaySignIn"],
    ["GATEWAY_PROXY_UNREACHABLE", "proxyUnreachable"],
    ["GATEWAY_PROXY_AUTH_REQUIRED", "proxySignIn"],
    ["GATEWAY_PROXY_EGRESS_FAILED", "proxyFailed"],
    ["GATEWAY_PROXY_BLOCKED_BY_POLICY", "proxyBlocked"],
    ["GATEWAY_TLS_CA_FAILURE", "gatewayCertificate"],
    ["GATEWAY_CONFIG_CHANGED", "configChanged"],
    ["GATEWAY_CONFIG_INVALID", "configInvalid"],
    ["GATEWAY_UNKNOWN_MODEL", "modelUnavailable"],
    ["NO_MODEL", "noModel"],
    ["PAYLOAD_TOO_LARGE", "tooLarge"],
    ["CONVERSATION_UNSUPPORTED_FILE_TYPE", "unsupported"],
    ["INVALID_PATH", "invalidPath"],
    ["SKILL_SELECTION_CHANGED", "reload"],
    ["CHAT_CLOSED", "chatClosed"],
    ["NOT_APPLIABLE", "regenerateRefused"],
    ["INTERNAL", "other"],
    ["GIT_CHANGE_APPLY_UNAVAILABLE", "other"],
  ] as const)(
    "shows %s as the %s notice in German, with its code and support ID kept",
    async (code, group) => {
      await loadLocaleMessages("de");
      window.localStorage.setItem(I18N_STORAGE_KEY, "de");
      try {
        const error = new ApiError(code, "Private English provider detail", 502);
        error.correlationId = "group-proof";
        const notice = toUserErrorNotice(error, "fallback");
        expect(notice.title).toBe(translate("de", `chat.error.group.${group}.title`));
        expect(notice.remediation).toBe(translate("de", `chat.error.group.${group}.remediation`));
        if (GROUPS_KEEPING_SERVER_MESSAGE.has(group)) {
          // The server's sentence carries the fact the group cannot (which limit, which path).
          expect(notice.message).toBe("Private English provider detail");
        } else {
          const key = `chat.error.group.${group}.message` as Parameters<typeof translate>[1];
          expect(notice.message).toBe(translate("de", key));
          expect(notice.message).not.toContain("Private English provider detail");
        }
        expect(notice.code).toBe(code);
        expect(notice.correlationId).toBe("group-proof");
        // The saved string a surface keeps restores the same notice.
        expect(toUserErrorNotice(formatUserError(error, "fallback"), "fallback")).toEqual(notice);
      } finally {
        window.localStorage.removeItem(I18N_STORAGE_KEY);
      }
    },
  );

  // A person's own Stop is not a failure: it never reads as "Request failed".
  it("words the person's own stop as a neutral notice, never as a failure", async () => {
    await loadLocaleMessages("en");
    for (const code of ["REQUEST_CANCELLED", "CANCELLED", "GATEWAY_CANCELLED"]) {
      const notice = toUserErrorNotice(new ApiError(code, "aborted", 499), "fallback");
      expect(notice.title, code).toBe("Stopped");
      expect(notice.title, code).not.toMatch(/failed|wrong|error/iu);
    }
  });

  it("states a different cause and remedy for each proxy kind", async () => {
    await loadLocaleMessages("de");
    const kinds = ["proxyUnreachable", "proxySignIn", "proxyFailed", "proxyBlocked"] as const;
    const messages = kinds.map((kind) => translate("de", `chat.error.group.${kind}.message`));
    expect(new Set(messages).size).toBe(kinds.length);
    expect(translate("de", "chat.error.group.proxyBlocked.remediation")).toContain("Netzwerkteam");
    expect(translate("de", "chat.error.group.chatClosed.remediation")).toContain("Stelle");
    expect(translate("de", "chat.error.group.reload.title")).not.toContain("Stand");
  });

  it("names the kind of gateway fault in plain words, so the operator can act", async () => {
    await loadLocaleMessages("de");
    expect(translate("de", "chat.error.group.gatewaySignIn.title")).toContain("Anmeldung");
    expect(translate("de", "chat.error.group.proxyUnreachable.message")).toContain("Proxy");
    expect(translate("de", "chat.error.group.gatewayCertificate.message")).toContain("Zertifikat");
  });

  it("keeps the server's text for a code the Chat does not know", async () => {
    await loadOptionalWidgetMessages("de");
    const notice = toUserErrorNotice(new ApiError("SOME_NEW_CODE", "Server detail", 500), "x");
    expect(notice.message).toBe("Server detail");
    expect(notice.code).toBe("SOME_NEW_CODE");
  });
});

describe("formatUserError for a browser that is no longer connected", () => {
  it("adds neither the code nor a support id to the calm sentence", () => {
    const error = new ApiError("BROWSER_SESSION_REQUIRED", "Connect a browser.", 401);
    error.correlationId = "corr-restart-1";

    expect(formatUserError(error, "Something went wrong.")).toBe(
      "The browser is not connected. Connect it at the top, then try again.",
    );
  });
});

describe("titles in a German window", () => {
  it.each([
    [new Error("boom"), "Etwas ist schiefgegangen"],
    [new ApiError("SOMETHING_NEW", "boom", 500), "Anfrage fehlgeschlagen"],
  ])("are German (%o)", (error, title) => {
    window.localStorage.setItem(I18N_STORAGE_KEY, "de");
    try {
      const notice = toUserErrorNotice(error, "fallback");
      expect(notice.title).toBe(title);
    } finally {
      window.localStorage.removeItem(I18N_STORAGE_KEY);
    }
  });
});
