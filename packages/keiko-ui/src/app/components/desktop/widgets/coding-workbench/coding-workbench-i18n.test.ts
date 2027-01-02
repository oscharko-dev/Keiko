import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

import { DE_MESSAGES } from "@/lib/i18n-messages.de";
import { EN_MESSAGES } from "@/lib/i18n-messages.en";
import { OPTIONAL_WIDGET_DE_MESSAGES } from "@/lib/i18n-messages.optional.de";
import { OPTIONAL_WIDGET_EN_MESSAGES } from "@/lib/i18n-messages.optional.en";
import { translateCodingWorkbench } from "./coding-workbench-i18n";
import { DE_CODING_WORKBENCH_MESSAGES } from "./coding-workbench-i18n.de";
import {
  EN_CODING_WORKBENCH_MESSAGES,
  type CodingWorkbenchMessageKey,
} from "./coding-workbench-i18n.en";

const DESIGN_PAGE = "../../../../../../../../design-system/coding-workbench-frame.html";

function designPageText(): string {
  const page = readFileSync(resolve(__dirname, DESIGN_PAGE), "utf8");
  const body = new DOMParser().parseFromString(page, "text/html").body.textContent;
  return body.replaceAll(/\s+/gu, " ");
}

describe("Coding Workbench translations", () => {
  it.each([EN_CODING_WORKBENCH_MESSAGES, DE_CODING_WORKBENCH_MESSAGES])(
    "keeps the repository action and blocked reason without a standalone setup title",
    (messages) => {
      expect(messages).not.toHaveProperty(["codingWorkbench.setupHint.choose-repository.title"]);
      expect(messages).not.toHaveProperty(["codingWorkbench.setupHint.choose-repository.body"]);
      expect(messages["codingWorkbench.setupHint.action.choose-repository"]).toBeTruthy();
      expect(messages["codingWorkbench.composer.blocked.workspaceUnbound"]).toBeTruthy();
    },
  );

  // FU-1222-04.25: one name per action, the one the design page's task menu uses.
  it("calls forking and scheduled continuations by one name in German and English", () => {
    const de = Object.values(DE_CODING_WORKBENCH_MESSAGES).join("\n");
    expect(de).not.toMatch(/verzweig/iu);
    expect(de).not.toContain("Zeitpläne dieser Aufgabe");
    expect(
      EN_CODING_WORKBENCH_MESSAGES["codingWorkbench.composer.taskBranchActiveSchedules"],
    ).toContain("scheduled continuations");
  });

  // FU-1225-02.12: a broken project configuration withholds every agent with this same reason.
  it.each([EN_CODING_WORKBENCH_MESSAGES, DE_CODING_WORKBENCH_MESSAGES])(
    "names the project's OpenCode configuration beside an unreadable agent",
    (messages) => {
      expect(messages["codingWorkbench.projectAgents.unreadable"]).toContain("opencode.json");
    },
  );

  // The design page leads: a reason of the result card is written there first, then here.
  it.each([
    ["en", EN_CODING_WORKBENCH_MESSAGES],
    ["de", DE_CODING_WORKBENCH_MESSAGES],
  ])("says every reason of the result card as the design page does: %s", (_locale, messages) => {
    const page = designPageText();
    const reasons = Object.entries(messages).filter(([key]) =>
      /\.turnSummary\.(?:check|missed)(?:Why|Help)\./u.test(key),
    );
    expect(reasons.length).toBeGreaterThan(30);
    expect(reasons.filter(([, text]) => !page.includes(text))).toEqual([]);
  });

  // A GitHub review approval shows the review's own disclosure above the approval's details.
  it.each([
    [OPTIONAL_WIDGET_EN_MESSAGES, EN_CODING_WORKBENCH_MESSAGES],
    [OPTIONAL_WIDGET_DE_MESSAGES, DE_CODING_WORKBENCH_MESSAGES],
  ])("names the review details apart from the approval details", (widget, workbench) => {
    expect(widget["githubReview.details"]).not.toBe(workbench["codingWorkbench.approval.details"]);
  });

  // #4068: the Workbench names the installation kind the server found and the one step for it.
  it.each([
    ["codingWorkbench.runtime.npmRuntimePackageMissing", "npm"],
    ["codingWorkbench.runtime.portableRuntimeUnverified", "keiko-windows-x64-setup.exe"],
  ] as const)("%s names the installation kind and its step", (key, fact) => {
    for (const language of ["en", "de"] as const) {
      const sentence = translateCodingWorkbench(language, key);
      expect(sentence).toContain(fact);
      expect(sentence).toContain("keiko-windows-x64-setup.exe");
    }
  });

  // An installation managed outside the app (a folder package, an IT-managed deployment) installs
  // and updates nothing itself: its sentences name the administrator and never an installer, an
  // in-app update or npm.
  it.each([
    "codingWorkbench.runtime.managedRuntimePackageMissing",
    "codingWorkbench.runtime.managedRuntimeUnverified",
  ] as const)("%s points to the administrator and suggests no installation", (key) => {
    const en = translateCodingWorkbench("en", key);
    const de = translateCodingWorkbench("de", key);
    expect(en).toContain("Your administrator");
    // The German catalogs say "deine Administration" throughout.
    expect(de).toContain("Deine Administration");
    for (const sentence of [en, de]) {
      expect(sentence).not.toMatch(/setup\.exe|npm install|Review updates|Updates prüfen/u);
    }
  });

  // The German Workbench addresses the person informally, like "Deine Administration" above. A
  // formal "Sie" or "Ihr…" inside a sentence mixes both forms; a sentence-initial "Sie" is the third
  // person (a message, the runtime) and stays.
  it("addresses the person informally in every German sentence", () => {
    const formal = /[^.!?—\s]\s+(?:Sie|Ihnen|Ihre?[mnrs]?)\b|^(?:Ihnen|Ihre?[mnrs]?)\b/u;
    // Controls: the pattern still flags a formal address and spares the third person.
    for (const sentence of [
      "Starten Sie Keiko neu.",
      "Sie benötigt Ihre Eingabe.",
      "bis Sie antworten",
    ])
      expect(formal.test(sentence), sentence).toBe(true);
    for (const sentence of [
      "Nachricht gesendet. Sie erreicht die Aufgabe.",
      "Sie trägt keine Signatur.",
    ])
      expect(formal.test(sentence), sentence).toBe(false);
    const mixed = Object.entries(DE_CODING_WORKBENCH_MESSAGES)
      .filter(([, sentence]) => formal.test(sentence))
      .map(([key]) => key);
    expect(mixed).toEqual([]);
  });

  // No command repairs this, so none may be suggested: `keiko gateway-service install` refuses a
  // runtime that is not release-qualified.
  it("says an unqualified Windows runtime cannot start coding runs, offering no command", () => {
    const key = "codingWorkbench.gatewayService.unqualified";
    const en = translateCodingWorkbench("en", key);
    const de = translateCodingWorkbench("de", key);
    expect(en).toContain("cannot start coding runs");
    expect(de).toContain("keine Coding-Läufe starten");
    for (const text of [en, de]) expect(text).not.toContain("keiko gateway-service");
  });

  it.each([
    "codingWorkbench.setup.runtimeUnavailable",
    "codingWorkbench.alert.runtimeUnqualified",
  ] as const)(
    "keeps an unknown runtime cause actionable without guessing an OS or installation lane in %s",
    (key) => {
      const en = translateCodingWorkbench("en", key);
      const de = translateCodingWorkbench("de", key);
      expect(en).toContain("Activity Log");
      expect(de).toContain("Aktivitätsprotokoll");
      for (const text of [en, de]) {
        expect(text).not.toMatch(/not implemented|nicht implementiert/iu);
        expect(text).not.toMatch(/npm install|darwin|Windows|Mac/u);
      }
    },
  );

  // The notice shows whenever the offered locations exclude Local, on any platform.
  it("words the folder notice without naming a platform", () => {
    const key = "codingWorkbench.repository.folderModeUnsupported";
    for (const text of [translateCodingWorkbench("en", key), translateCodingWorkbench("de", key)]) {
      expect(text).not.toMatch(/windows/iu);
    }
  });

  it("localizes English and German feature labels", () => {
    expect(translateCodingWorkbench("en", "codingWorkbench.header.summary")).toBe(
      "Start and supervise one governed coding run. Authority and outcomes remain server-owned.",
    );
    expect(translateCodingWorkbench("de", "codingWorkbench.header.summary")).toBe(
      "Starte und beaufsichtige einen gesteuerten Coding-Lauf. Autorität und Ergebnisse bleiben serverseitig.",
    );
  });

  it("describes scoped Full delivery without advertising approval-free merge", () => {
    const en = translateCodingWorkbench(
      "en",
      "codingWorkbench.mode.autonomous-delivery.description",
    );
    const de = translateCodingWorkbench(
      "de",
      "codingWorkbench.mode.autonomous-delivery.description",
    );
    for (const text of [en, de]) {
      expect(text).toMatch(/commit/iu);
      expect(text).toMatch(/push/iu);
      expect(text).toMatch(/merge/iu);
    }
    expect(en).toContain("draft pull request");
    expect(en).toContain("Merge requires separate approval");
    expect(de).toContain("Pull-Request-Entwurf");
    expect(de).toContain("Für einen Merge ist eine separate Genehmigung erforderlich");
    expect(translateCodingWorkbench("en", "codingWorkbench.controls.help")).toContain(
      "server-confirmed mode",
    );
    expect(translateCodingWorkbench("de", "codingWorkbench.controls.help")).toContain(
      "serverbestätigten Modus",
    );
  });

  // Notarization exists only on macOS; the same label also names a verified Windows runtime.
  it.each(["en", "de"] as const)(
    "names no platform's own step for a verified runtime (%s)",
    (locale) => {
      const label = translateCodingWorkbench(locale, "codingWorkbench.readiness.runtime.verified");
      expect(label).not.toMatch(/notari|Apple|macOS|Windows|Authenticode/iu);
    },
  );

  // ADR-0163 D9: every new key resolves non-empty in BOTH catalogs and the two strings differ, so
  // a German entry copied from the English one cannot pass as a translation. The wording must never
  // present the evaluation runtime with an unqualified "ready", "verified" or "confirmed".
  it.each([
    "codingWorkbench.readiness.runtime.label",
    "codingWorkbench.readiness.runtime.verified",
    "codingWorkbench.readiness.runtime.evaluation",
    "codingWorkbench.header.readyEvaluation",
    "codingWorkbench.announcement.runtime.evaluation",
    "codingWorkbench.setup.runtimeEvaluation",
  ] as const)("localizes %s in both catalogs", (key) => {
    const en = translateCodingWorkbench("en", key);
    const de = translateCodingWorkbench("de", key);
    expect(en.length).toBeGreaterThan(0);
    expect(de.length).toBeGreaterThan(0);
    expect(de).not.toBe(en);
  });

  it.each([
    "codingWorkbench.readiness.runtime.evaluation",
    "codingWorkbench.header.readyEvaluation",
    "codingWorkbench.announcement.runtime.evaluation",
    "codingWorkbench.setup.runtimeEvaluation",
  ] as const)("names %s as unverified rather than ready or verified", (key) => {
    const en = translateCodingWorkbench("en", key);
    expect(en.toLowerCase()).toContain("unverified");
    expect(en).not.toMatch(/\bverified\b(?!\s*evaluation)/u);
  });

  it("explains evaluation status without promising release-only process protection", () => {
    const key = "codingWorkbench.setup.runtimeEvaluation";
    const en = translateCodingWorkbench("en", key);
    const de = translateCodingWorkbench("de", key);
    expect(en).toContain("unverified evaluation runtime");
    expect(de).toContain("ungeprüfte Evaluations-Runtime");
    for (const message of [en, de]) {
      expect(message).not.toMatch(/Endpoint[ -]Security|release|byte for byte|Byte für Byte/iu);
    }
    expect(en).toContain("No Apple or Microsoft code signature has been confirmed");
    expect(de).toContain("Keiko hat keine Apple- oder Microsoft-Codesignatur bestätigt");
    expect(en).toContain("against the expected hashes");
    expect(de).toContain("anhand der erwarteten Hashwerte");
  });

  it.each([
    "codingWorkbench.readiness.runtime.evaluation",
    "codingWorkbench.announcement.runtime.evaluation",
  ] as const)("distinguishes missing signature evidence from unsigned files in %s", (key) => {
    expect(translateCodingWorkbench("en", key)).toMatch(/platform signature unconfirmed/iu);
    expect(translateCodingWorkbench("de", key)).toMatch(/Plattformsignatur unbestätigt/iu);
  });

  // #3878: the timeline shows the model's reasoning now, so its boundary copy says what is shown
  // instead of promising that reasoning is never exposed, and the reasoning is called unverified.
  it("describes the timeline's model reasoning as unverified in both catalogs", () => {
    const en = translateCodingWorkbench("en", "codingWorkbench.activity.reasoningBoundary");
    const de = translateCodingWorkbench("de", "codingWorkbench.activity.reasoningBoundary");
    expect(en).not.toContain("never exposes private reasoning");
    expect(en).toContain("model's own reasoning");
    expect(en).toContain("unverified");
    expect(de).not.toContain("niemals offengelegt");
    expect(de).toContain("ungeprüft");
  });

  it.each([
    "codingWorkbench.activity.reasoning.title",
    "codingWorkbench.activity.toolState.waiting-for-trust",
    "codingWorkbench.activity.toolState.no-runnable-steps",
    "codingWorkbench.activity.toolState.not-run",
    "codingWorkbench.activity.toolState.isolation-unavailable",
    "codingWorkbench.activity.toolState.scripts-refused",
    "codingWorkbench.activity.verification.passed",
    "codingWorkbench.activity.verification.failed-check",
    "codingWorkbench.activity.toolState.not-done",
    "codingWorkbench.activity.toolState.waiting-for-approval",
    "codingWorkbench.activity.git.waiting-for-approval",
    "codingWorkbench.activity.git.verification-failed",
    "codingWorkbench.activity.git.verification-missing",
    "codingWorkbench.activity.git.not-staged",
    "codingWorkbench.activity.git.unsaved-changes",
    "codingWorkbench.activity.git.blocked",
    "codingWorkbench.activity.git.commit-protected-branch",
    "codingWorkbench.activity.git.branch-invalid-name",
    "codingWorkbench.activity.git.branch-protected-name",
    "codingWorkbench.activity.git.branch-exists",
    "codingWorkbench.activity.git.branch-not-on-base",
    "codingWorkbench.activity.git.branch-not-local-checkout",
    "codingWorkbench.activity.git.branch-executable-filters",
    "codingWorkbench.activity.git.branch-preflight",
    "codingWorkbench.activity.git.verified-commit-required",
    "codingWorkbench.activity.git.remote-required",
    "codingWorkbench.activity.git.github-origin-required",
    "codingWorkbench.activity.git.github-connection-required",
    "codingWorkbench.activity.git.changed",
    "codingWorkbench.activity.git.not-done",
  ] as const)("localizes the reasoning label %s in both catalogs", (key) => {
    const en = translateCodingWorkbench("en", key);
    const de = translateCodingWorkbench("de", key);
    expect(en.length).toBeGreaterThan(0);
    expect(de.length).toBeGreaterThan(0);
    expect(de).not.toBe(en);
  });

  // ADR-0137 D10: the `/` command menu, the sentence that holds a send until the run's commands are
  // known, and the refusal of a start whose files or command were not accepted. Both catalogs
  // carry every key, the German one translated rather than copied, in the informal du-form.
  it.each([
    "codingWorkbench.composer.commands.title",
    "codingWorkbench.composer.commands.results",
    "codingWorkbench.composer.commands.option",
    "codingWorkbench.composer.commands.active",
    "codingWorkbench.composer.commands.loading",
    "codingWorkbench.composer.commands.found",
    "codingWorkbench.composer.commands.empty",
    "codingWorkbench.composer.commands.none",
    "codingWorkbench.composer.commands.error",
    "codingWorkbench.composer.commands.retry",
    "codingWorkbench.composer.commands.init.description",
    "codingWorkbench.composer.commands.review.description",
    "codingWorkbench.composer.blocked.commandsLoading",
    "codingWorkbench.composer.enterIgnored",
    "codingWorkbench.event.failure.invalid-intent",
    "codingWorkbench.event.failure.workspace-unqualified",
    "codingWorkbench.event.failure.runtime-supervisor-grants-acl",
    "codingWorkbench.event.failure.runtime-supervisor-grants-directory",
    "codingWorkbench.event.failure.runtime-supervisor-grants-capability",
    "codingWorkbench.event.failure.runtime-supervisor-gateway-connect",
    "codingWorkbench.event.failure.runtime-supervisor-gateway-admit",
    "codingWorkbench.event.failure.runtime-supervisor-no-desktop",
    "codingWorkbench.event.failure.runtime-supervisor-image-path",
    "codingWorkbench.event.failure.runtime-supervisor-refused",
    "codingWorkbench.event.failure.runtime-path-lookup-denied",
    "codingWorkbench.repository.folderModeUnsupported",
  ] as const)("localizes %s in both catalogs", (key) => {
    const en = translateCodingWorkbench("en", key, { name: "n", count: 1, position: 1, total: 1 });
    const de = translateCodingWorkbench("de", key, { name: "n", count: 1, position: 1, total: 1 });
    expect(en.length).toBeGreaterThan(0);
    expect(de.length).toBeGreaterThan(0);
    // Only the position announcement `/{name}, {position} of {total}` shares its words with German.
    if (key !== "codingWorkbench.composer.commands.active") expect(de).not.toBe(en);
    expect(de).not.toMatch(/\b(?:Sie|Ihre?[mnrs]?)\b/u);
    expect(de).not.toMatch(/\{\w+\}/u);
  });

  // Starting the same task again in the same folder can never help here, so the sentence must
  // name a folder outside the Keiko installation before it mentions starting again.
  it("tells the operator to choose a folder outside the installation when it holds the runtime", () => {
    const key = "codingWorkbench.event.failure.workspace-unqualified";
    expect(translateCodingWorkbench("en", key)).toContain(
      "Choose a project folder outside the Keiko installation",
    );
    expect(translateCodingWorkbench("de", key)).toContain(
      "Wähle einen Projektordner außerhalb der Keiko-Installation",
    );
  });

  // #4068, #4495: the Windows start refusals are plain words for a non-technical reader: no "install"
  // (a folder package installs nothing) and no internal jargon.
  it.each([
    "codingWorkbench.event.failure.runtime-supervisor-grants-acl",
    "codingWorkbench.event.failure.runtime-supervisor-grants-directory",
    "codingWorkbench.event.failure.runtime-supervisor-grants-capability",
    "codingWorkbench.event.failure.runtime-supervisor-gateway-connect",
    "codingWorkbench.event.failure.runtime-supervisor-gateway-admit",
    "codingWorkbench.event.failure.runtime-supervisor-no-desktop",
    "codingWorkbench.event.failure.runtime-supervisor-image-path",
    "codingWorkbench.event.failure.runtime-supervisor-refused",
    "codingWorkbench.event.failure.runtime-path-lookup-denied",
  ] as const)("words %s in plain language without install or jargon", (key) => {
    for (const locale of ["en", "de"] as const) {
      const text = translateCodingWorkbench(locale, key);
      expect(text).not.toMatch(/install/iu);
      expect(text).not.toMatch(/\b(?:ACL|AppContainer|supervisor|capability)\b/iu);
      expect(text).not.toMatch(/[A-Za-z]:\\|0x[0-9a-f]+/iu);
    }
    expect(translateCodingWorkbench("en", key)).toContain("on this Windows computer");
    expect(translateCodingWorkbench("de", key)).toContain("auf diesem Windows-Computer");
  });

  it("gives a standard Windows user a next step without diagnosing policy", () => {
    const key = "codingWorkbench.event.failure.runtime-supervisor-refused";
    expect(translateCodingWorkbench("en", key)).toContain("Ask your IT team to check whether");
    expect(translateCodingWorkbench("de", key)).toContain("Bitte dein IT-Team zu prüfen, ob");
  });

  it("describes a refused Windows lookup on either process backend", () => {
    const key = "codingWorkbench.event.failure.runtime-path-lookup-denied";
    expect(translateCodingWorkbench("en", key)).not.toContain("protected coding environment");
    expect(translateCodingWorkbench("de", key)).not.toContain("geschützten Coding-Umgebung");
  });

  it("points a refused folder grant at a folder that belongs to the person", () => {
    const acl = "codingWorkbench.event.failure.runtime-supervisor-grants-acl";
    expect(translateCodingWorkbench("en", acl)).toContain("your own user folder");
    expect(translateCodingWorkbench("de", acl)).toContain("deinen eigenen Benutzerordner");
  });

  // #4068: a start the Windows broker cannot confine must name what to change, never "try again".
  it("names the work location or the state drive when Windows refuses a start", () => {
    for (const locale of ["en", "de"] as const) {
      const location = translateCodingWorkbench(
        locale,
        "codingWorkbench.alert.startRefusedWorkspaceLocation",
        { code: "C" },
      );
      expect(location).toContain(
        translateCodingWorkbench(locale, "codingWorkbench.repository.locationWorktree"),
      );
      expect(location).toContain("(C)");
      const volume = translateCodingWorkbench(
        locale,
        "codingWorkbench.alert.startRefusedWorkspaceVolume",
        { code: "C" },
      );
      expect(volume).toContain("KEIKO_STATE_DIR");
      expect(volume).toContain("(C)");
    }
  });

  it("keeps the placeholders the command menu fills in both languages", () => {
    for (const locale of ["en", "de"] as const) {
      expect(
        translateCodingWorkbench(locale, "codingWorkbench.composer.commands.option"),
      ).toContain("{name}");
      expect(translateCodingWorkbench(locale, "codingWorkbench.composer.commands.found")).toContain(
        "{count}",
      );
      expect(translateCodingWorkbench(locale, "codingWorkbench.composer.commands.active")).toMatch(
        /\{name\}.*\{position\}.*\{total\}/u,
      );
    }
  });

  // #3907 (owner: less is more): the approval card's native help is one short sentence about what
  // Approve does, never a second sentence explaining Deny.
  it.each([
    "codingWorkbench.approval.native.help",
    "codingWorkbench.approval.native.help.shell",
    "codingWorkbench.approval.native.help.worktreeRemove",
    "codingWorkbench.approval.native.help.execute",
    "codingWorkbench.approval.native.help.worktree",
  ] as const)("keeps the native approval help %s to one short sentence", (key) => {
    for (const locale of ["en", "de"] as const) {
      const help = translateCodingWorkbench(locale, key);
      expect(help.length).toBeLessThanOrEqual(90);
      expect(help).not.toMatch(/\b(?:deny|Ablehnen)\b/iu);
    }
  });
  it("falls back instead of crashing when a feature catalog is momentarily stale", () => {
    const key = "codingWorkbench.activity.toolCount";
    const messages = DE_CODING_WORKBENCH_MESSAGES as Partial<
      Record<CodingWorkbenchMessageKey, string>
    >;
    const previous = messages[key];
    expect(previous).toBeDefined();
    if (previous === undefined) {
      throw new TypeError(`${key} must exist before the stale-catalog regression runs`);
    }
    delete messages[key];

    try {
      expect(translateCodingWorkbench("de", key, { count: 3 })).toBe("3 calls");
    } finally {
      messages[key] = previous;
    }
  });

  it("returns the key instead of throwing when no catalog contains a runtime key", () => {
    const key = "codingWorkbench.runtime.missing" as CodingWorkbenchMessageKey;
    expect(translateCodingWorkbench("en", key)).toBe(key);
  });

  it("localizes the authenticated run-changes surface", () => {
    expect(translateCodingWorkbench("en", "codingWorkbench.changes.asOf", { head: "abc123" })).toBe(
      "As of abc123",
    );
    expect(translateCodingWorkbench("de", "codingWorkbench.changes.asOf", { head: "abc123" })).toBe(
      "Stand abc123",
    );
    expect(translateCodingWorkbench("de", "codingWorkbench.changes.diff.addedLine")).toBe(
      "Hinzugefügte Zeile",
    );
  });

  it("localizes the task-branch conflict with actionable copy", () => {
    expect(translateCodingWorkbench("en", "codingWorkbench.setup.branchConflict")).toBe(
      "The task branch for this coding run already exists. Remove the previous branch or its managed workspace. Alternatively, choose a different target branch.",
    );
    expect(translateCodingWorkbench("de", "codingWorkbench.setup.branchConflict")).toBe(
      "Der Aufgabenbranch für diesen Coding-Lauf existiert bereits. Entferne den früheren Branch oder den zugehörigen verwalteten Arbeitsbereich. Alternativ kannst du einen anderen Zielbranch wählen.",
    );
  });

  // #3873 F1: a repository whose location the server's read surface excludes is a policy decision,
  // and both catalogs say so instead of suggesting the folder is not a Git repository.
  it("names a read-surface refusal as a policy decision in both catalogs", () => {
    const en = translateCodingWorkbench("en", "codingWorkbench.repository.deniedHelp");
    const de = translateCodingWorkbench("de", "codingWorkbench.repository.deniedHelp");
    expect(en).toContain("excluded from the read surface");
    expect(en).toContain("not a missing Git repository");
    expect(en).not.toMatch(/may not be a Git repository/iu);
    expect(de).toContain("von der Leseoberfläche ausgeschlossen");
    expect(de).toContain("kein fehlendes Git-Repository");
    expect(de).not.toMatch(/möglicherweise ist er kein Git-Repository/iu);
    expect(de).not.toMatch(/\b(?:Sie|Ihre?[mnrs]?)\b/u);
  });

  // F5 (#3873): a run its repeated edit refusals ended names the refusal class with a next step in
  // both catalogs, German in the informal du-form, and never as an internal error.
  it.each([
    "codingWorkbench.event.failure.edits-blocked",
    "codingWorkbench.event.failure.edit-retries-exhausted",
  ] as const)("explains %s with a next step and never as an internal error", (key) => {
    const en = translateCodingWorkbench("en", key);
    const de = translateCodingWorkbench("de", key);
    expect(en).not.toBe(key);
    expect(de).not.toBe(key);
    expect(en).toMatch(/refused several times in a row/iu);
    expect(de).toMatch(/mehrmals hintereinander/iu);
    expect(en).toMatch(/start the task again/iu);
    expect(de).toMatch(/starte die Aufgabe/iu);
    expect(en).not.toMatch(/internal error/iu);
    expect(de).not.toMatch(/interne[nr]? Fehler/iu);
    expect(de).not.toMatch(/\b(?:Sie|Ihre?[mnrs]?)\b/u);
  });

  // FU-1220-01.1: a run that only asked for more after its budget was used up names the limit.
  it("explains a used-up budget as a limit with a next step", () => {
    const key = "codingWorkbench.event.failure.authority-budget-exceeded";
    const en = translateCodingWorkbench("en", key);
    const de = translateCodingWorkbench("de", key);
    expect(en).toMatch(/budget .* was used up.*limit, not an error.*start the task again/iu);
    expect(de).toMatch(/Budget .* verbraucht.*Limit, kein Fehler.*Starte die Aufgabe/u);
    expect(de).not.toMatch(/\b(?:Sie|Ihre?[mnrs]?)\b/u);
  });

  it("explains who can edit, why editing stopped and what to do when a check cannot run", () => {
    const edits = "codingWorkbench.event.failure.edits-blocked";
    expect(translateCodingWorkbench("en", edits)).toMatch(
      /^Keiko stopped this run because it could not safely apply an edit\./u,
    );
    expect(translateCodingWorkbench("de", edits)).toMatch(
      /^Keiko hat diesen Lauf beendet, weil sich eine Änderung nicht sicher anwenden ließ\./u,
    );
    const tools = "codingWorkbench.info.toolProfile.mapped";
    expect(translateCodingWorkbench("en", tools)).toContain(
      "Keiko can edit files when the selected mode allows it.",
    );
    expect(translateCodingWorkbench("de", tools)).toContain(
      "Keiko kann Dateien ändern, wenn der gewählte Modus es erlaubt.",
    );
    const guard = "codingWorkbench.protection.macos.body";
    expect(translateCodingWorkbench("en", guard)).toContain("You don’t need to do anything.");
    expect(translateCodingWorkbench("de", guard)).toContain("Du musst nichts tun.");
    const check = "codingWorkbench.turnSummary.checkHelp.isolation-unavailable";
    expect(translateCodingWorkbench("en", check)).toContain("Ask your IT");
    expect(translateCodingWorkbench("de", check)).toContain("Bitte deine IT");
    for (const locale of ["en", "de"] as const) {
      expect(translateCodingWorkbench(locale, check)).not.toMatch(/Windows|macOS/iu);
      expect(translateCodingWorkbench(locale, guard)).not.toMatch(/Endpoint Security/iu);
    }
  });

  it("names the Windows account and the mode that controls approvals in both languages", () => {
    for (const [locale, account, mode, approval] of [
      ["en", "Windows account", "mode", "approval"],
      ["de", "Windows-Kontos", "Modus", "Freigabe"],
    ] as const) {
      const title = translateCodingWorkbench(locale, "codingWorkbench.protection.commands.title");
      const body = translateCodingWorkbench(locale, "codingWorkbench.protection.commands.body");
      expect(title).toMatch(/(?:without a sandbox|ohne Sandbox)/u);
      for (const fact of [account, mode, approval]) expect(body).toContain(fact);
      expect(body.match(/[.!?](?:\s|$)/gu)).toHaveLength(2);
      expect(body.length).toBeLessThan(160);
    }
  });

  it("says what a run without the Windows sandbox lacks, what holds and who can change it", () => {
    // The closable notice stays at two short sentences; the run's details give the full explanation.
    // Both name the exact file, so the person can hand it on (follow-up of 2026-12-21, #4931).
    const HELPER = "keiko-runtime-supervisor.exe";
    const short = "codingWorkbench.protection.windows.body";
    for (const [locale, rights, still, who] of [
      [
        "en",
        "your account’s file and network access",
        "the mode you chose still applies",
        "your IT team",
      ],
      [
        "de",
        "Datei- und Netzwerkrechte deines Kontos",
        "der gewählte Modus gilt weiter",
        "deine IT",
      ],
    ] as const) {
      const notice = translateCodingWorkbench(locale, short);
      for (const part of [rights, still, who, HELPER]) expect(notice).toContain(part);
      expect(notice.match(/[.!?](?:\s|$)/gu)).toHaveLength(2);
      expect(notice.length).toBeLessThan(160);
    }
    const key = "codingWorkbench.protection.windows.detail";
    const en = translateCodingWorkbench("en", key);
    const de = translateCodingWorkbench("de", key);
    expect(en).toContain("the file and network access of your account");
    expect(en).toContain("Your mode, approvals and the audit trail still apply.");
    expect(en).toContain("your IT team can allow it by the hash of the file");
    for (const text of [en, de]) {
      expect(text).toContain(HELPER);
      expect(text).toContain(String.raw`runtime\native`);
      // Keiko does not sign the file, so nobody is sent to look for a publisher.
      expect(text).not.toMatch(/publisher|signature|signatur|herausgeber/iu);
    }
    expect(en).toContain("You don’t need to do anything.");
    expect(de).toContain("Du musst nichts tun.");
    expect(de).toContain("die Datei- und Netzwerkrechte deines Kontos");
    expect(de).toContain("Modus, Freigaben und Prüfprotokoll gelten weiter.");
    expect(de).toContain("kann deine IT es über den Hash der Datei freigeben");
  });

  it.each(["en", "de"] as const)(
    "explains retained new folders on either side of publication in %s",
    (locale) => {
      const keys = [
        "codingWorkbench.activity.editRefusal.CANCELLED",
        "codingWorkbench.activity.editRefusal.EDIT_CANCELLED_ROLLED_BACK",
        "codingWorkbench.event.failure.edits-blocked",
        "codingWorkbench.alert.startRefusedEditsBlocked",
      ] as const;
      for (const key of keys) {
        const guidance = translateCodingWorkbench(locale, key, {
          code: "CODING_RUNTIME_EDITS_BLOCKED",
        });
        expect(guidance).toContain(
          locale === "en"
            ? "Keiko removes only empty folders it created for this edit"
            : "Keiko entfernt nur leere Ordner, die es für diese Änderung angelegt hat",
        );
        expect(guidance).toContain(
          locale === "en"
            ? "Keep any files added in the meantime."
            : "Behalte Dateien, die inzwischen dazugekommen sind.",
        );
        expect(guidance).not.toMatch(/delete the folder|Ordner löschen/iu);
      }
      expect(
        translateCodingWorkbench(locale, "codingWorkbench.activity.editRead.cancelled"),
      ).not.toMatch(/folders|Ordner/u);
    },
  );

  it("distinguishes a single incomplete rollback from repeated refusals before any retry", () => {
    const key = "codingWorkbench.event.failure.edits-blocked";
    const en = translateCodingWorkbench("en", key);
    const de = translateCodingWorkbench("de", key);
    expect(en).toContain("If a rollback was incomplete, review the workspace before trying again");
    expect(en).toContain("Edits may be refused several times in a row");
    expect(de).toContain("Wenn eine Änderung nicht vollständig rückgängig gemacht wurde");
    expect(de).toContain("prüfe den Arbeitsbereich vor jedem neuen Versuch");
    expect(de).toContain("Änderungen können mehrmals hintereinander abgelehnt werden");
  });

  it.each(["en", "de"] as const)(
    "keeps the single incomplete rollback guidance on a refused start in %s",
    (locale) => {
      const code = "CODING_RUNTIME_EDITS_BLOCKED";
      const alert = translateCodingWorkbench(
        locale,
        "codingWorkbench.alert.startRefusedEditsBlocked",
        { code },
      );
      expect(alert).toContain(
        translateCodingWorkbench(locale, "codingWorkbench.event.failure.edits-blocked"),
      );
      expect(alert).toContain(code);
    },
  );

  it("names the missing Workbench among the causes an edit block has", () => {
    expect(translateCodingWorkbench("en", "codingWorkbench.event.failure.edits-blocked")).toContain(
      "no Coding Workbench is connected for this workspace",
    );
    expect(translateCodingWorkbench("de", "codingWorkbench.event.failure.edits-blocked")).toContain(
      "keine Coding Workbench für diesen Arbeitsbereich verbunden",
    );
  });

  // The retired identity bound only the inode, so a same-path replacement reproduces it exactly:
  // the operator's approval — not a proof Keiko holds — is what re-registers the tree. The card is
  // the only place that judgement is made, so both catalogs must state the caveat the
  // task-workspace-identity-rule-retired troubleshooting entry already carries (#3381 review).
  it.each(["en", "de"] as const)(
    "states in %s that repairing re-registers whatever is on disk at that path",
    (locale) => {
      const text = translateCodingWorkbench(locale, "codingWorkbench.setup.repairRequired", {
        finding: "F",
        effect: "E",
      });
      expect(text).toContain(locale === "en" ? "at the same path" : "am selben Pfad");
      expect(text).toContain(
        locale === "en" ? "whatever is on disk" : "was dort auf der Festplatte",
      );
      expect(text).toContain(locale === "en" ? "Task workspaces" : "Task Workspaces");
    },
  );

  it("localizes the #2387 research grant, revoke, and auxiliary-outcome vocabulary", () => {
    const keys = [
      "codingWorkbench.research.chipLabel",
      "codingWorkbench.research.revoke",
      "codingWorkbench.research.revokeLabel",
      "codingWorkbench.announcement.researchActive",
      "codingWorkbench.event.child-run-completed",
      "codingWorkbench.outcomeLabel.denied",
      "codingWorkbench.outcomeLabel.limit-reached",
    ] as const;
    for (const key of keys) {
      const en = translateCodingWorkbench("en", key);
      const de = translateCodingWorkbench("de", key);
      expect(en.length).toBeGreaterThan(0);
      expect(de.length).toBeGreaterThan(0);
      expect(en).not.toBe(de);
    }
    expect(translateCodingWorkbench("en", "codingWorkbench.research.chipLabel")).toBe(
      "Internet · Research only",
    );
  });

  // #3381 review: both new governance strings — the one that explains why a run's chips no longer
  // follow the active workspace, and the one that explains a disabled Approve — must exist in both
  // catalogs, since either shown blank leaves an operator with an unexplained blocked control.
  it.each([
    "codingWorkbench.composer.workspaceMismatch",
    "codingWorkbench.approval.evidenceRequired",
    "codingWorkbench.questions.answerRejected",
  ] as const)("localizes %s in both catalogs", (key) => {
    const en = translateCodingWorkbench("en", key);
    const de = translateCodingWorkbench("de", key);
    expect(en.length).toBeGreaterThan(0);
    expect(de.length).toBeGreaterThan(0);
    expect(de).not.toBe(en);
  });

  // #3390 wave: the trust affordance's strings — restated in both catalogs, not copied verbatim
  // from one to the other. The drift notice (ADR-0147 D3, 2026-09-10) and the run-waiting notice
  // (the pauseReason "workspace-script-trust" branch, 2026-09-10) join them.
  it.each([
    "codingWorkbench.trust.restrictedNotice",
    "codingWorkbench.trust.driftNotice",
    "codingWorkbench.trust.runWaitingNotice",
    "codingWorkbench.trust.allow",
    "codingWorkbench.trust.allowing",
  ] as const)("localizes %s in both catalogs", (key) => {
    const en = translateCodingWorkbench("en", key);
    const de = translateCodingWorkbench("de", key);
    expect(en.length).toBeGreaterThan(0);
    expect(de.length).toBeGreaterThan(0);
    expect(de).not.toBe(en);
  });

  // #3390 wave: the workbench's own event-label catalog (`codingWorkbench.event.${eventKind}`,
  // read by codingWorkbenchLabels.ts) restates a distinct string for the operator-decision runtime
  // event kind — separate from the desktop-shell activity-bus label
  // ("activity.event.operatorDecision" in i18n-messages.en.ts / .de.ts, covered where that catalog
  // is tested).
  it("localizes codingWorkbench.event.operator-decision in both catalogs", () => {
    const en = translateCodingWorkbench("en", "codingWorkbench.event.operator-decision");
    const de = translateCodingWorkbench("de", "codingWorkbench.event.operator-decision");
    expect(en.length).toBeGreaterThan(0);
    expect(de.length).toBeGreaterThan(0);
    expect(de).not.toBe(en);
  });

  // F9 (#3873, live Gemma qualification): a budget-exhausted run read "The coding run ended with an
  // internal error". Each terminal model-call cause is plain language with a next step in both
  // catalogs, German in the informal du-form, and only `runtime-failed` speaks of an internal error.
  it.each([
    "codingWorkbench.event.failure.envelope-duration-exhausted",
    "codingWorkbench.event.failure.output-exhausted-repeated",
    "codingWorkbench.event.failure.provider-unavailable",
    "codingWorkbench.event.failure.model-turn-failed",
  ] as const)("explains %s with a next step and never as an internal error", (key) => {
    const en = translateCodingWorkbench("en", key);
    const de = translateCodingWorkbench("de", key);
    expect(en).not.toBe(key);
    expect(de).not.toBe(key);
    expect(de).not.toBe(en);
    expect(en).not.toMatch(/internal error/iu);
    expect(de).not.toMatch(/interne[nr]? Fehler/iu);
    expect(en).toMatch(/start the task again/iu);
    expect(de).toMatch(/starte die Aufgabe/iu);
    expect(de).not.toMatch(/\b(?:Sie|Ihre?[mnrs]?)\b/u);
  });

  it("names the time limit and the outage window an operator can raise", () => {
    for (const locale of ["en", "de"] as const) {
      expect(
        translateCodingWorkbench(
          locale,
          "codingWorkbench.event.failure.envelope-duration-exhausted",
        ),
      ).toContain("KEIKO_CODING_RUNTIME_MAX_DURATION_MINUTES");
      expect(
        translateCodingWorkbench(locale, "codingWorkbench.event.failure.provider-unavailable"),
      ).toContain("codingOutageWindowMs");
      expect(
        translateCodingWorkbench(locale, "codingWorkbench.event.failure.output-exhausted-repeated"),
      ).toContain("max_output_tokens");
    }
    expect(
      translateCodingWorkbench("en", "codingWorkbench.event.failure.provider-unavailable"),
    ).toMatch(/could not be reached/iu);
  });

  // #3873 review: both settings are read once when Keiko starts and both have a hard cap, so an
  // operator who sets the variable in a running Keiko, or past its cap, saw the same limit again.
  // Each message states the cap and that Keiko must be restarted, in both languages. The caps are
  // pinned against the server's own constants by tests/qa/coding-limit-message-parity.test.ts.
  it.each([
    ["codingWorkbench.event.failure.envelope-duration-exhausted", "480 minutes", "480 Minuten"],
  ] as const)("states the cap and the restart in %s", (key, enCap, deCap) => {
    const en = translateCodingWorkbench("en", key);
    const de = translateCodingWorkbench("de", key);
    expect(en).toContain(`up to ${enCap}`);
    expect(en).toMatch(/reads the setting only when it starts/iu);
    expect(en).toMatch(/restart Keiko after changing it/iu);
    expect(de).toContain(`bis höchstens ${deCap}`);
    expect(de).toMatch(/liest die Einstellung nur beim Start/iu);
    expect(de).toMatch(/muss Keiko neu gestartet werden/iu);
  });

  // #3873 review: a `cancelled` run does not record who stopped it — the operator's Stop and a
  // Keiko shutdown (an update, a restart, a machine shutdown) settle identically — so the sentence
  // says the run was stopped and that nothing failed, in both catalogs, and never attributes the
  // stop to the operator.
  it("says a stopped run was stopped and that nothing failed, without attributing the stop", () => {
    const en = translateCodingWorkbench("en", "codingWorkbench.event.stopped");
    const de = translateCodingWorkbench("de", "codingWorkbench.event.stopped");
    expect(en).not.toBe("codingWorkbench.event.stopped");
    expect(de).not.toBe("codingWorkbench.event.stopped");
    expect(de).not.toBe(en);
    expect(en).toMatch(/this run was stopped/iu);
    expect(en).toMatch(/nothing failed/iu);
    expect(en).not.toMatch(/internal error/iu);
    expect(en).not.toMatch(/\byou stopped\b|\bstopped by you\b|\boperator\b/iu);
    expect(de).toMatch(/dieser Lauf wurde angehalten/iu);
    expect(de).not.toMatch(/interne[nr]? Fehler/iu);
    expect(de).not.toMatch(/\bdu hast\b|\bvon dir\b|\bBetreiber\b/iu);
    expect(de).not.toMatch(/\b(?:Sie|Ihre?[mnrs]?)\b/u);
  });

  it("no longer carries the operator-attributed stop key", () => {
    for (const catalog of [EN_CODING_WORKBENCH_MESSAGES, DE_CODING_WORKBENCH_MESSAGES]) {
      expect(Object.keys(catalog)).not.toContain("codingWorkbench.event.stopped.operator");
    }
  });

  it("says after a run that ended unexpectedly that the changes stay and how to go on (#4944)", () => {
    expect(translateCodingWorkbench("en", "codingWorkbench.event.failure.runtime")).toMatch(
      /ended unexpectedly.*changes so far are still there.*next message/iu,
    );
    expect(translateCodingWorkbench("de", "codingWorkbench.event.failure.runtime")).toMatch(
      /unerwartet beendet.*Änderungen.*nächste Nachricht/iu,
    );
  });

  it.each([
    "codingWorkbench.event.failure.runtime",
    "codingWorkbench.event.failure.generic",
  ] as const)(
    "sends a failed run's reader to the error report, not the Activity Log, in %s",
    (key) => {
      expect(translateCodingWorkbench("en", key)).not.toMatch(/Activity Log/u);
      expect(translateCodingWorkbench("en", key)).toMatch(/error report/iu);
      expect(translateCodingWorkbench("de", key)).not.toMatch(/Activity Log|Aktivitätsprotokoll/u);
      expect(translateCodingWorkbench("de", key)).toMatch(/Fehlerbericht/u);
    },
  );

  it("keeps every Coding Workbench key out of eager locale catalogs", () => {
    expect(Object.keys(EN_MESSAGES)).not.toContainEqual(
      expect.stringMatching(/^codingWorkbench\./u),
    );
    expect(Object.keys(DE_MESSAGES)).not.toContainEqual(
      expect.stringMatching(/^codingWorkbench\./u),
    );
  });
});

// #3897 review: the native OpenCode profile's approval card, tool names, plan progress and mode
// texts. Every key resolves in both catalogs with a distinct German text, and the German product
// wording addresses nobody (neither "Sie" nor "du"), like the approval strings around it.
describe("Coding Workbench native profile copy", () => {
  const NATIVE_KEYS = [
    "codingWorkbench.approval.native.help",
    "codingWorkbench.approval.native.help.shell",
    "codingWorkbench.approval.native.help.worktreeRemove",
    "codingWorkbench.approval.native.help.internet",
    "codingWorkbench.approval.native.noResources",
    "codingWorkbench.approval.native.nothingNamed",
    "codingWorkbench.approval.native.resources",
    "codingWorkbench.approval.native.unavailable",
    "codingWorkbench.activity.plan.progress",
    "codingWorkbench.timeline.tool.read",
    "codingWorkbench.timeline.tool.glob",
    "codingWorkbench.timeline.tool.grep",
    "codingWorkbench.timeline.tool.list",
    "codingWorkbench.timeline.tool.edit",
    "codingWorkbench.timeline.tool.write",
    "codingWorkbench.timeline.tool.patch",
    "codingWorkbench.timeline.tool.shell",
    "codingWorkbench.timeline.tool.webfetch",
    "codingWorkbench.timeline.tool.websearch",
    "codingWorkbench.timeline.tool.skill",
    "codingWorkbench.timeline.tool.subagent",
    "codingWorkbench.timeline.tool.todo",
    "codingWorkbench.timeline.tool.question",
    "codingWorkbench.mode.governed-assist.short",
    "codingWorkbench.mode.supervised-coding.short",
    "codingWorkbench.mode.autonomous-delivery.short",
    "codingWorkbench.mode.governed-assist.description",
    "codingWorkbench.mode.supervised-coding.description",
    "codingWorkbench.mode.autonomous-delivery.description",
  ] as const;

  it.each(NATIVE_KEYS)("localizes %s in both catalogs without addressing the reader", (key) => {
    const en = translateCodingWorkbench("en", key, { completed: 1, total: 2 });
    const de = translateCodingWorkbench("de", key, { completed: 1, total: 2 });
    expect(en.length).toBeGreaterThan(0);
    expect(de.length).toBeGreaterThan(0);
    // "Skill", "Subagent" and the plan counter are the same word or number in both languages.
    if (!/\.tool\.(?:skill|subagent)$|plan\.progress$/u.test(key)) expect(de).not.toBe(en);
    expect(de).not.toMatch(/\b(?:Sie|Ihre?[mnrs]?|du|dich|dir|dein\w*)\b/u);
  });

  it("states grammatically correct German when a native ask names nothing", () => {
    expect(translateCodingWorkbench("de", "codingWorkbench.approval.native.noResources")).toBe(
      "Weder Befehl noch Pfad noch Adresse wurde genannt.",
    );
    expect(translateCodingWorkbench("de", "codingWorkbench.approval.native.unavailable")).toBe(
      "Die angeforderte Aktion ist nicht abrufbar. Ist dieser Browser nicht verbunden, wähle „Browser verbinden“, um sie vor der Entscheidung zu sehen.",
    );
  });

  it("counts completed plan steps in both catalogs", () => {
    expect(
      translateCodingWorkbench("en", "codingWorkbench.activity.plan.progress", {
        completed: 2,
        total: 5,
      }),
    ).toBe("2/5 completed");
    expect(
      translateCodingWorkbench("de", "codingWorkbench.activity.plan.progress", {
        completed: 2,
        total: 5,
      }),
    ).toBe("2/5 abgeschlossen");
  });

  it("limits the internet help to Full access and the shell help to the task workspace", () => {
    for (const locale of ["en", "de"] as const) {
      const internet = translateCodingWorkbench(
        locale,
        "codingWorkbench.approval.native.help.internet",
      );
      const shell = translateCodingWorkbench(locale, "codingWorkbench.approval.native.help.shell");
      expect(internet).toMatch(locale === "en" ? /Full access/u : /Vollzugriff/u);
      expect(internet).not.toMatch(/workspace|Workspace|Arbeitsbereich/u);
      expect(shell).toMatch(locale === "en" ? /task workspace/u : /Aufgaben-Workspace/u);
    }
  });

  it("describes agent authority and distinguishes Windows project checks in both languages", () => {
    const modes = ["governed-assist", "supervised-coding", "autonomous-delivery"] as const;
    for (const locale of ["en", "de"] as const) {
      for (const mode of modes) {
        const text = translateCodingWorkbench(locale, `codingWorkbench.mode.${mode}.description`);
        expect(text).toContain(".env");
        expect(text).toMatch(
          locale === "en" ? /Keiko’s direct file access/u : /direkten Dateizugriff von Keiko/u,
        );
        expect(text).toContain("Keiko");
        expect(text).not.toMatch(
          /shell|no internet access|internet only here|never accessible|Internetzugriff gibt es nicht|Internet nur hier|nie zugänglich/iu,
        );
      }
      const full = translateCodingWorkbench(
        locale,
        "codingWorkbench.mode.autonomous-delivery.description",
      );
      expect(full).toContain(
        locale === "en"
          ? "Merge requires separate approval"
          : "Für einen Merge ist eine separate Genehmigung erforderlich",
      );
      const profile = translateCodingWorkbench(
        locale,
        "codingWorkbench.info.toolProfile.mappedPlan",
      );
      expect(profile).not.toMatch(/shell/iu);
      expect(profile).toContain(
        locale === "en"
          ? "account’s file and network access"
          : "Datei- und Netzwerkrechten deines Kontos",
      );
    }
  });

  // #4108: the windowed diff view names its totals, position and controls in both languages.
  it.each([
    "codingWorkbench.diffWindow.preview",
    "codingWorkbench.diffWindow.notice",
    "codingWorkbench.diffWindow.files",
    "codingWorkbench.diffWindow.previewMeta",
    "codingWorkbench.diffWindow.fileMeta",
    "codingWorkbench.diffWindow.fileMetaBinary",
    "codingWorkbench.diffWindow.position",
    "codingWorkbench.diffWindow.positionEmpty",
    "codingWorkbench.diffWindow.pages",
    "codingWorkbench.diffWindow.previous",
    "codingWorkbench.diffWindow.next",
    "codingWorkbench.diffWindow.pageOf",
  ] as const)("localizes %s in both catalogs with the same placeholders", (key) => {
    const en = translateCodingWorkbench("en", key);
    const de = translateCodingWorkbench("de", key);
    expect(de.length).toBeGreaterThan(0);
    expect(de).not.toBe(en);
    const placeholders = (text: string): string[] =>
      [...text.matchAll(/\{(\w+)\}/gu)].map((m) => m[1] ?? "").sort();
    expect(placeholders(de)).toEqual(placeholders(en));
  });

  // FU-1222-04.23: the control says "anhalten", so every other German text does too.
  it("names stopping with the verb of its control", () => {
    const memoryNotes = Object.entries(OPTIONAL_WIDGET_DE_MESSAGES).filter(([key]) =>
      key.startsWith("memory.liveCodingSession"),
    );
    const stoppen = [...Object.entries(DE_CODING_WORKBENCH_MESSAGES), ...memoryNotes].filter(
      ([, text]) => /stopp/iu.test(text),
    );
    expect(stoppen.map(([key]) => key)).toEqual([]);
  });
});
