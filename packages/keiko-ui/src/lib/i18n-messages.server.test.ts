// A server error reads in the interface language on every surface, because it is translated where
// the answer becomes an ApiError and not where it is shown (#4885, #4838).

import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ApiError } from "./api";
import { serverApiError } from "./api-shared-primitives";
import { setServerMessageLocalizer } from "./server-message-localizer";
import { fetchCapsuleDetail, fetchCapsules } from "./local-knowledge-api";
import { germanServerMessage } from "./i18n-messages.server.de";

const SERVER_SOURCE = join(import.meta.dirname, "../../../keiko-server/src");

function refusal(code: string, message: string, status = 409): Response {
  return new Response(JSON.stringify({ error: { code, message } }), { status });
}

async function failureOf(work: Promise<unknown>): Promise<ApiError> {
  const error = await work.then(
    () => undefined,
    (cause: unknown) => cause,
  );
  if (!(error instanceof ApiError)) throw new Error("Expected an ApiError.");
  return error;
}

afterEach(() => {
  setServerMessageLocalizer(undefined);
  vi.unstubAllGlobals();
});

describe("server messages in the interface language", () => {
  const sentence = "Attach at least one source to this capsule before indexing it.";
  const german = "Füge zuerst mindestens ein Dokument oder einen Ordner hinzu.";

  it("keeps the server's sentence while the interface is English", () => {
    const error = serverApiError("LOCAL_KNOWLEDGE_CONFLICT", sentence, 409);
    expect(error.message).toBe(sentence);
    expect(error.code).toBe("LOCAL_KNOWLEDGE_CONFLICT");
  });

  it("translates on both request paths of the Knowledge Pods and keeps the original for rules", async () => {
    setServerMessageLocalizer(germanServerMessage);
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(refusal("LOCAL_KNOWLEDGE_CONFLICT", sentence))),
    );

    const listed = await failureOf(fetchCapsules());
    const opened = await failureOf(
      fetchCapsuleDetail("cap-1" as never, () =>
        Promise.resolve(refusal("LOCAL_KNOWLEDGE_CONFLICT", sentence)),
      ),
    );

    for (const error of [listed, opened]) {
      expect(error.message).toBe(german);
      expect(error.serverMessage).toBe(sentence);
      expect(error.status).toBe(409);
    }
  });
});

describe("germanServerMessage", () => {
  it("gives a connector Pod the Sync action in German", () => {
    expect(
      germanServerMessage(
        "connector-sync-required",
        "Use Sync to update this Knowledge Pod from its connection.",
      ),
    ).toBe("Verwende Sync, um diesen Knowledge Pod über seine Verbindung zu aktualisieren.");
  });

  it("translates a sentence with a variable part without repeating the id", () => {
    expect(germanServerMessage("NOT_FOUND", "Capsule not found: cap-42")).toBe(
      "Dieser Knowledge Pod existiert nicht mehr.",
    );
  });

  it("names the kind of failure from its code and keeps an unknown sentence readable", () => {
    expect(germanServerMessage("PAYLOAD_TOO_LARGE", "Skill archive is over 2 MB.")).toBe(
      "Die Anfrage ist zu groß. Technische Meldung: Skill archive is over 2 MB.",
    );
    expect(germanServerMessage("NEW_CODE", "Something specific happened.")).toBe(
      "Die Anfrage konnte nicht ausgeführt werden. Technische Meldung: Something specific happened.",
    );
  });

  it.each(["", "HTTP 500", "Das Dokument konnte nicht gelesen werden.", "Datei schließen"])(
    "leaves %j as it is",
    (message) => {
      expect(germanServerMessage("INTERNAL", message)).toBe(message);
    },
  );

  // A name inside a known sentence can hold a German word or an umlaut.
  it.each(["Verträge", "Recht und Steuern"])("translates a known sentence naming %j", (name) => {
    expect(
      germanServerMessage(
        "NOT_FOUND",
        `Knowledge Pod Set ${name} references a missing Knowledge Pod.`,
      ),
    ).toBe("Das Pod-Set enthält einen Knowledge Pod, den es nicht mehr gibt.");
  });

  it("leaves a question back to the person as the server asked it", () => {
    const question = "Keiko braucht mehr Kontext: welche Datei meinst du?";
    expect(germanServerMessage("CLARIFICATION_NEEDED", question)).toBe(question);
  });

  it.each([
    [
      "MIGRATION_POD_UNKNOWN",
      "A chosen Knowledge Pod no longer exists. Check the choices and start again.",
      "Prüfe deine Auswahl",
    ],
    [
      "search-model-changed",
      "The search model changed while the capsule was being processed. Process it again.",
      "Lies den Knowledge Pod erneut ein",
    ],
    [
      "LOCAL_KNOWLEDGE_CONFLICT",
      "A sync is running for this capsule.",
      "wird gerade synchronisiert",
    ],
    ["LOCAL_KNOWLEDGE_CONFLICT", "Confirm removal of this source.", "diese Quelle entfernen"],
    [
      "LOCAL_KNOWLEDGE_CONFLICT",
      "Confirm removal of these documents.",
      "diese Dokumente entfernen",
    ],
  ])("localizes a specific Pod refusal: %s (%s)", (code, message, action) => {
    expect(germanServerMessage(code, message)).toContain(action);
  });

  // FU-1220-11.14: the question about a new repository showed the server's English reason.
  it("says in German why a folder was not initialized as a repository", () => {
    const route = readFileSync(
      join(SERVER_SOURCE, "gitDelivery/repositoryInitializationRoutes.ts"),
      "utf8",
    );
    const reasons = [...route.matchAll(/errorResult\(\s*\d+,\s*"(GIT_[A-Z_]+)",\s*"([^"]+)"/gu)];
    // The interface sends neither a malformed nor an oversized request.
    const reachable = reasons.filter(([, code = ""]) => !/BAD_REQUEST|TOO_LARGE/u.test(code));
    expect(reachable).toHaveLength(7);
    for (const [, code = "", sentence = ""] of reachable)
      expect(germanServerMessage(code, sentence)).not.toContain("Technische Meldung");
  });

  it("asks for a search model when none is set up for this pod", () => {
    for (const step of ["indexing", "refreshing"]) {
      expect(
        germanServerMessage(
          "LOCAL_KNOWLEDGE_CONFLICT",
          `No configured embedding-capable model matches this capsule. Update the Model Gateway configuration before ${step} it.`,
        ),
      ).toMatch(/^Es ist kein Suchmodell verfügbar\./u);
    }
  });

  // FU-1219-44.2: a refused file read as a refused folder, although its folder is allowed.
  it("tells a refused file from a refused location", () => {
    expect(
      germanServerMessage(
        "INVALID_REQUEST",
        "At least one selected file is not allowed and cannot be indexed.",
      ),
    ).toBe(
      "Mindestens eine ausgewählte Datei ist gesperrt. Keiko liest sie nicht ein. Wähle eine andere Datei.",
    );
    expect(
      germanServerMessage(
        "INVALID_REQUEST",
        "Source path is in a denied location and cannot be indexed.",
      ),
    ).toMatch(/^Dieser Ort ist gesperrt\./u);
  });

  it("says an unexpected status in German", () => {
    expect(
      germanServerMessage(
        "INTERNAL",
        "The server returned an unexpected error (HTTP 502). Try again.",
      ),
    ).toBe("Ein unerwarteter Fehler ist aufgetreten (HTTP 502). Versuche es noch einmal.");
  });

  // The table repeats the server's sentences. A sentence reworded there must not silently fall back
  // to the general German text, so every key has to exist in the server's source.
  it("knows only sentences the server still sends", () => {
    const source = readdirSync(SERVER_SOURCE, { recursive: true, encoding: "utf8" })
      .filter((file) => file.endsWith(".ts") && !file.includes(".test."))
      .map((file) => readFileSync(join(SERVER_SOURCE, file), "utf8"))
      .join("\n")
      .replaceAll(/"\s*\+\s*"/gu, "");
    const table = readFileSync(join(import.meta.dirname, "i18n-messages.server.de.ts"), "utf8");
    const entries = table.slice(table.indexOf("const SENTENCES"), table.indexOf("const PATTERNS"));
    const sentences = [...entries.matchAll(/\[\s*"([^"]+)",/gu)].map((match) => match[1] ?? "");

    expect(sentences.length).toBeGreaterThan(60);
    expect(sentences.filter((entry) => !source.includes(entry))).toEqual([]);
  });
});
