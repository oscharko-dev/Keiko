import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import {
  JIRA_DRAFT_PROBLEMS,
  JIRA_DRAFT_PARTLY_REJECTED_GUIDANCE,
  JIRA_DRAFT_REFUSALS,
  JIRA_REJECTED_GUIDANCE,
} from "@oscharko-dev/keiko-contracts/runtime/atlassian-connectors";
import { describe, expect, it } from "vitest";
import type { ChatToolExchange } from "@oscharko-dev/keiko-contracts/bff-wire";
import { JiraChatTools } from "./JiraChatTools";
import { JIRA_DRAFT_REFUSAL_MESSAGES, jiraToolOutcomeView } from "./jira-tool-outcome";
import { I18N_STORAGE_KEY, I18nProvider, loadLocaleMessages } from "@/lib/i18n";
import { loadOptionalWidgetMessages } from "@/lib/optional-widget-i18n";
import { OPTIONAL_WIDGET_DE_MESSAGES } from "@/lib/i18n-messages.optional.de";
import { OPTIONAL_WIDGET_EN_MESSAGES } from "@/lib/i18n-messages.optional.en";

function draft(
  name: string,
  data: Record<string, unknown>,
  args: Record<string, unknown> = {},
): ChatToolExchange {
  return {
    call: { id: "draft-1", name, arguments: args },
    result: {
      schemaVersion: 1,
      invocationId: "invocation-1",
      toolRef: null,
      projectionDigest: null,
      effectStarted: true,
      metrics: { inputBytes: 10, outputBytes: 10, resultCount: 1, durationMs: 20 },
      status: "completed",
      reason: "none",
      page: { truncated: false, reason: "none", cursor: null },
      data,
    } as NonNullable<ChatToolExchange["result"]>,
  };
}

async function show(exchange: ChatToolExchange): Promise<void> {
  await Promise.all([loadLocaleMessages("en"), loadOptionalWidgetMessages("en")]);
  localStorage.setItem(I18N_STORAGE_KEY, "en");
  render(
    <JiraChatTools
      transcript={{ schemaVersion: 1, exchanges: [exchange] }}
      turnState="completed"
    />,
  );
}

// Result shapes are pinned against the production builder and its declared result schema in
// tests/atlassian-connectors/jira-draft-result-outcome-view.test.ts; this file tests rendering.
describe("Jira draft results as the production draft tool reports them", () => {
  it("links every created issue of a completed draft without draftProgress", async () => {
    await show(
      draft("jira_draft", {
        outcome: "succeeded",
        items: [
          {
            ref: "epic",
            state: "created",
            issueKey: "SYN-1",
            browseUrl: "https://jira.example.test/browse/SYN-1",
          },
          {
            ref: "story",
            state: "existing",
            issueKey: "SYN-2",
            browseUrl: "https://jira.example.test/browse/SYN-2",
          },
        ],
        createdCount: 1,
        existingCount: 1,
      }),
    );
    expect(screen.getByRole("link", { name: /SYN-1/u })).toHaveAttribute(
      "href",
      "https://jira.example.test/browse/SYN-1",
    );
    expect(screen.getByRole("link", { name: /SYN-2/u })).toBeVisible();
  });

  // #4355 AC3: a refused draft item is named by the summary the person reviewed, or by its place
  // in the draft. The model's own item reference ("story-7") is never shown.
  it("names Jira's field error and Keiko's validation against the item's summary", async () => {
    await show(
      draft(
        "jira_draft",
        {
          outcome: "partial",
          items: [
            { ref: "epic", state: "created", issueKey: "SYN-1" },
            {
              ref: "story-7",
              state: "failed",
              fieldErrors: [
                {
                  fieldId: "customfield_10104",
                  fieldName: "Epic Name",
                  message: "Epic Name is required.",
                },
              ],
            },
            { ref: "task-9", state: "failed", validation: "required-field" },
          ],
        },
        {
          items: [
            { ref: "epic", fields: { summary: "Checkout" } },
            { ref: "story-7", fields: { summary: "Pay by card" } },
            { ref: "task-9", fields: { summary: "Send receipt" } },
          ],
        },
      ),
    );
    const problems = screen.getByRole("list", { name: "What Jira said" });
    expect(problems).toHaveTextContent("Pay by card");
    expect(problems).toHaveTextContent("Epic Name: Epic Name is required.");
    const refused = screen.getByText(/Send receipt/u).closest("p");
    expect(refused).toHaveTextContent("A required Jira field was missing.");
    expect(within(problems).queryByText(/Send receipt/u)).toBeNull();
    expect(screen.getAllByText("Nothing was sent to Jira.")).toHaveLength(1);
    expect(document.body.textContent).not.toMatch(/story-7|task-9|\bepic\b/u);
    // A created row is named by the reviewed summary, not by the model's reference.
    expect(screen.getByText(/Checkout/u)).toBeVisible();
  });

  it("names a refused item by its place in the draft when no summary was reviewed", async () => {
    await show(
      draft("jira_draft", {
        outcome: "partial",
        items: [
          { ref: "REQOBA001A1", state: "created", issueKey: "SYN-1" },
          { ref: "bug1", state: "failed", validation: "required-field" },
        ],
      }),
    );
    expect(screen.getByText(/Item 2/u).closest("p")).toHaveTextContent(
      "A required Jira field was missing.",
    );
    expect(document.body.textContent).not.toMatch(/REQOBA001A1|bug1/u);
  });

  // Wiki text (an issue's description, a comment's body) is read; plain text (a sprint goal, a
  // version's description) is shown exactly as stored. See `itemBody` in jira-tool-outcome.ts.
  it.each([
    [
      "an issue description",
      "jira_search",
      { key: "KER-1", description: "h2. Ziel\n* *a*" },
      "Ziel\n• a",
    ],
    ["a comment body", "jira_comments", { id: "10001", body: "h2. Ziel\n* *a*" }, "Ziel\n• a"],
    ["a stored comment", "jira_get_comment", { id: "10001", body: "h2. Ziel\n* *a*" }, "Ziel\n• a"],
    [
      "a worklog comment",
      "jira_worklogs",
      { id: "10002", comment: "h2. Ziel\n* *a*" },
      "Ziel\n• a",
    ],
    ["a sprint goal", "jira_sprints", { id: 5, name: "S1", goal: "h2. Ziel *a*" }, "h2. Ziel *a*"],
    [
      "a version description",
      "jira_versions",
      { versionName: "1.0", description: "h2. Ziel *a*" },
      "h2. Ziel *a*",
    ],
  ])("shows %s as it is stored or read", (_name, tool, row, expected) => {
    const view = jiraToolOutcomeView(draft(tool, { outcome: "succeeded", items: [row] }));
    expect(view.items[0]?.body).toBe(expected);
  });

  it("marks a result item the call never listed instead of borrowing a place", async () => {
    await show(
      draft(
        "jira_draft",
        {
          outcome: "partial",
          items: [{ ref: "ghost", state: "failed", validation: "required-field" }],
        },
        { items: [{ ref: "a", fields: { summary: "A" } }] },
      ),
    );
    expect(screen.getByText(/Item not in your request/u)).toBeVisible();
    expect(document.body.textContent).not.toMatch(/Item 1/u);
  });

  it("tells refused items with the same summary apart by their place in the call", async () => {
    await show(
      draft(
        "jira_draft",
        {
          outcome: "partial",
          items: [
            { ref: "a", state: "failed", validation: "required-field" },
            { ref: "b", state: "failed", validation: "required-field" },
            { ref: "c", state: "failed", validation: "required-field" },
          ],
        },
        {
          items: [
            { ref: "a", fields: { summary: "Pay" } },
            { ref: "b", fields: { summary: "Pay" } },
            { ref: "c", fields: { summary: "Send receipt" } },
          ],
        },
      ),
    );
    expect(screen.getByText("Pay (1)")).toBeVisible();
    expect(screen.getByText("Pay (2)")).toBeVisible();
    expect(screen.getByText("Send receipt")).toBeVisible();
  });

  it("marks a reference the call lists twice with its first place", async () => {
    await show(
      draft(
        "jira_draft",
        {
          outcome: "partial",
          items: [{ ref: "x", state: "failed", validation: "required-field" }],
        },
        {
          items: [
            { ref: "x", fields: { summary: "First" } },
            { ref: "x", fields: { summary: "Second" } },
          ],
        },
      ),
    );
    expect(screen.getByText("First (1)")).toBeVisible();
    expect(document.body.textContent).not.toMatch(/Second/u);
  });

  it("takes the place from the call's order, not from the result array", async () => {
    await show(
      draft(
        "jira_draft",
        {
          outcome: "partial",
          items: [{ ref: "c", state: "failed", validation: "required-field" }],
        },
        {
          items: [
            { ref: "a", fields: { summary: "A" } },
            { ref: "b", fields: {} },
            { ref: "c", fields: {} },
          ],
        },
      ),
    );
    expect(screen.getByText(/Item 3/u)).toBeVisible();
    expect(document.body.textContent).not.toMatch(/Item 1/u);
  });

  it("shows a description written in Jira wiki markup as readable text", () => {
    const view = jiraToolOutcomeView(
      draft("jira_search", {
        outcome: "succeeded",
        items: [
          {
            key: "KER-1",
            summary: "Login",
            description: "h2. Ziel\n* Anmeldung mit *Passwort*\n{code}\nx = 1\n{code}",
          },
        ],
      }),
    );
    expect(view.items[0]?.body).toBe("Ziel\n• Anmeldung mit Passwort\nx = 1");
  });

  // #4355 AC5: a refused draft names what to change, in the person's language, for every closed
  // problem. Expressions are literals; the item is the 1-based place in the call.
  const DRAFT_PROBLEMS_EN: Readonly<Record<(typeof JIRA_DRAFT_PROBLEMS)[number], string>> = {
    "draft-shape": "The draft is not in a readable form. Ask Keiko to draft the issues again.",
    "items-missing": "The draft contains no issues. Ask Keiko to name the issues to create.",
    "item-shape": "Item 2 contains an entry Keiko cannot read. Ask Keiko to rewrite this issue.",
    "item-ref": "Item 2 has no usable name. Ask Keiko to give every issue its own short name.",
    "item-ids":
      "Item 2 has no valid project or issue type. Choose the project and the issue type again.",
    "item-fields":
      "Item 2 needs a summary and must not name another project or issue type. Ask Keiko to complete its fields.",
    "item-parent":
      "Item 2 has a parent Keiko cannot read. Ask Keiko to name the parent issue again.",
    "item-links":
      "Item 2 has a link Keiko cannot read. Ask Keiko to name the link type, its direction and its target again.",
    "item-requirements":
      "Item 2 has requirement references Keiko cannot read. Ask Keiko to list them again.",
    "ref-duplicate": "Two issues share one name. Ask Keiko to give every issue its own name.",
    "ref-self":
      "Item 2 names itself as its parent or link target. Ask Keiko to point it at another issue.",
    "ref-unknown":
      "Item 2 points to an issue that is not in this draft. Add that issue to the draft or name an existing issue key.",
    "ref-cycle":
      "The parent and link relations form a cycle. Ask Keiko to make each parent an issue that does not depend on its child.",
  };
  it.each(JIRA_DRAFT_PROBLEMS)("names what to change for the draft problem %s", async (problem) => {
    await show(
      draft("jira_draft", {
        outcome: "rejected",
        reason: "field-validation",
        draftRefusal: "draft-invalid",
        draftProblem: problem,
        draftItem: 2,
        guidance: "Model-facing guidance that the person never reads.",
        items: [],
      }),
    );
    expect(screen.getByText(DRAFT_PROBLEMS_EN[problem])).toBeVisible();
    expect(screen.getByText("Nothing was sent to Jira.")).toBeVisible();
    expect(document.body.textContent).not.toContain("Review the required Jira fields");
    expect(document.body.textContent).not.toContain("Model-facing guidance");
    expect(document.body.textContent).not.toMatch(/chat\.jira\./u);
  });

  // #4355 AC5: a draft refused for a reason that is not a field problem says so, in the person's
  // language, instead of "Review the required Jira fields". Each sentence is a literal.
  const REFUSALS_EN: Readonly<Record<string, string>> = {
    "draft-not-found":
      "The draft is no longer available, so nothing was changed. Ask Keiko to draft the issues again.",
    "draft-changed":
      "The draft changed after you reviewed it, so nothing was changed. Review the current draft and approve it again.",
    "connection-changed":
      "The Jira connection changed since this draft was made, so nothing was changed. Create the draft again for the current Jira.",
  };
  const REFUSALS_DE: Readonly<Record<string, string>> = {
    "draft-not-found":
      "Der Entwurf ist nicht mehr verfügbar, deshalb wurde nichts geändert. Bitte Keiko, die Vorgänge neu zu entwerfen.",
    "draft-changed":
      "Der Entwurf hat sich geändert, seit du ihn geprüft hast. Deshalb wurde nichts geändert. Prüfe den aktuellen Entwurf und gib ihn erneut frei.",
    "connection-changed":
      "Die Jira-Verbindung hat sich geändert, seit dieser Entwurf erstellt wurde. Deshalb wurde nichts geändert. Erstelle den Entwurf erneut für das aktuelle Jira.",
  };
  const refusedDraft = (draftRefusal: string): ChatToolExchange =>
    draft("jira_draft", {
      outcome: "rejected",
      reason: "field-validation",
      draftRefusal,
      guidance: "Model-facing guidance that the person never reads.",
      items: [],
    });

  it("has a card sentence for every draft refusal the contract declares", () => {
    for (const reason of JIRA_DRAFT_REFUSALS) {
      // draft-invalid is named by its problem; every other refusal has its own sentence.
      if (reason === "draft-invalid") continue;
      expect(Object.hasOwn(JIRA_DRAFT_REFUSAL_MESSAGES, reason), reason).toBe(true);
    }
  });

  it.each(Object.keys(REFUSALS_EN))("says what happened and what to do for %s", async (reason) => {
    await show(refusedDraft(reason));
    expect(screen.getByText(REFUSALS_EN[reason] ?? "")).toBeVisible();
    expect(document.body.textContent).not.toContain("Review the required Jira fields");
    expect(document.body.textContent).not.toContain("Model-facing guidance");
    expect(document.body.textContent).not.toMatch(/chat\.jira\./u);
  });

  it.each(Object.keys(REFUSALS_DE))(
    "says it in German for %s and passes the accessibility check",
    async (reason) => {
      await Promise.all([loadLocaleMessages("de"), loadOptionalWidgetMessages("de")]);
      localStorage.setItem(I18N_STORAGE_KEY, "de");
      const { container } = render(
        <I18nProvider>
          <JiraChatTools
            transcript={{ schemaVersion: 1, exchanges: [refusedDraft(reason)] }}
            turnState="completed"
          />
        </I18nProvider>,
      );
      expect(screen.getByText(REFUSALS_DE[reason] ?? "")).toBeVisible();
      expect(await axe(container)).toHaveNoViolations();
    },
  );

  // #4357 R07 (acceptance walk): the stage tool carries its refusal in `reason`, not in `draftRefusal`.
  // A Pod switched while a draft is open used to fall to "The Jira result is unavailable".
  const stagedRefusal = (reason: string): ChatToolExchange => {
    const exchange = draft("jira_draft_stage", {
      outcome: "failed",
      reason,
      guidance: "Model-facing guidance that the person never reads.",
    });
    // The stage tool reports a refusal as an error result, which is what makes its card appear.
    const { result } = exchange;
    if (result === undefined) return exchange;
    return {
      ...exchange,
      result: { ...result, status: "failed", reason: "provider-reported-error" } as NonNullable<
        ChatToolExchange["result"]
      >,
    };
  };
  it.each(Object.keys(REFUSALS_EN))(
    "says the same sentence when the stage tool refused with the reason %s",
    async (reason) => {
      await show(stagedRefusal(reason));
      expect(screen.getByText(REFUSALS_EN[reason] ?? "")).toBeVisible();
      expect(document.body.textContent).not.toContain("The Jira result is unavailable");
      expect(document.body.textContent).not.toContain("Model-facing guidance");
    },
  );
  it("keeps the generic text for a stage reason that has no sentence of its own", async () => {
    await show(stagedRefusal("conflict"));
    expect(document.body.textContent).not.toContain(REFUSALS_EN["connection-changed"] ?? "");
  });

  it("keeps the generic field advice for a refusal it has no sentence for", async () => {
    await show(refusedDraft("draft-invalid"));
    expect(
      screen.getByText(
        "Review the required Jira fields and template rules before requesting the change again.",
      ),
    ).toBeVisible();
  });

  it("never says Item 0: without a position the sentence says An item", async () => {
    await show(
      draft("jira_draft", {
        outcome: "rejected",
        reason: "field-validation",
        draftProblem: "item-ids",
        items: [],
      }),
    );
    expect(
      screen.getByText(
        "An item has no valid project or issue type. Choose the project and the issue type again.",
      ),
    ).toBeVisible();
    expect(document.body.textContent).not.toMatch(/Item 0|Eintrag 0/u);
  });

  it("shows the draft problem in German and passes the accessibility check", async () => {
    await Promise.all([loadLocaleMessages("de"), loadOptionalWidgetMessages("de")]);
    localStorage.setItem(I18N_STORAGE_KEY, "de");
    const { container } = render(
      <I18nProvider>
        <JiraChatTools
          transcript={{
            schemaVersion: 1,
            exchanges: [
              draft("jira_draft", {
                outcome: "rejected",
                reason: "field-validation",
                draftRefusal: "draft-invalid",
                draftProblem: "item-ids",
                draftItem: 3,
                items: [],
              }),
            ],
          }}
          turnState="completed"
        />
      </I18nProvider>,
    );
    expect(
      screen.getByText(
        "Eintrag 3 hat kein gültiges Projekt oder keinen gültigen Vorgangstyp. Wähle Projekt und Vorgangstyp erneut aus.",
      ),
    ).toBeVisible();
    expect(await axe(container)).toHaveNoViolations();
  });

  // The expired and revoked approvals, the missing template, the template notices of an edit and the
  // release switch's refusal are proven in JiraChatTools.dependent-texts.test.tsx (#4354 texts).

  // #4355 AC6: every text added for the results exists in both languages with the same placeholders.
  it("has an English and a German text, with the same placeholders, for every added result text", () => {
    const keys = [
      "chat.jira.outcome.itemOrdinal",
      "chat.jira.outcome.itemUnlisted",
      "chat.jira.outcome.notCreated",
      "chat.jira.outcome.moreResultsOne",
      "chat.jira.outcome.draftItem",
      "chat.jira.outcome.draftItemUnknown",
      ...Object.values(JIRA_DRAFT_REFUSAL_MESSAGES),
      ...JIRA_DRAFT_PROBLEMS.map((problem) => `chat.jira.outcome.draftProblem.${problem}`),
    ] as const;
    const placeholders = (text: string): string[] => text.match(/\{\w+\}/gu)?.sort() ?? [];
    for (const key of keys) {
      const en = (OPTIONAL_WIDGET_EN_MESSAGES as Readonly<Record<string, string>>)[key];
      const de = (OPTIONAL_WIDGET_DE_MESSAGES as Readonly<Record<string, string>>)[key];
      expect(en, key).toBeTruthy();
      expect(de, key).toBeTruthy();
      expect(de, key).not.toBe(en);
      expect(placeholders(de ?? ""), key).toEqual(placeholders(en ?? ""));
    }
  });

  it.each(["en", "de"] as const)(
    "passes the accessibility check with item names in %s",
    async (locale) => {
      await Promise.all([loadLocaleMessages(locale), loadOptionalWidgetMessages(locale)]);
      localStorage.setItem(I18N_STORAGE_KEY, locale);
      const { container } = render(
        <I18nProvider>
          <JiraChatTools
            transcript={{
              schemaVersion: 1,
              exchanges: [
                draft(
                  "jira_draft",
                  {
                    outcome: "partial",
                    items: [
                      { ref: "a", state: "failed", validation: "required-field" },
                      { ref: "b", state: "failed", validation: "required-field" },
                      { ref: "ghost", state: "failed", validation: "required-field" },
                    ],
                  },
                  {
                    items: [
                      { ref: "a", fields: { summary: "Pay" } },
                      { ref: "b", fields: {} },
                    ],
                  },
                ),
              ],
            }}
            turnState="completed"
          />
        </I18nProvider>,
      );
      expect(container.textContent).not.toMatch(/chat\.jira\./u);
      expect(await axe(container)).toHaveNoViolations();
    },
  );

  it("ignores a draft problem code outside the closed vocabulary", async () => {
    await show(
      draft("jira_draft", {
        outcome: "rejected",
        reason: "field-validation",
        draftProblem: "made-up",
        items: [],
      }),
    );
    expect(
      screen.getByText(
        "Review the required Jira fields and template rules before requesting the change again.",
      ),
    ).toBeVisible();
  });

  // #4355 AC1: the card lists every created key with its link, from the stored result alone, so it
  // does not depend on the model repeating the keys and survives a reload (a remount).
  const BROWSE = "https://jira.example.test/browse/";
  const keysOf = (count: number): string[] =>
    Array.from({ length: count }, (_, index) => `SYN-${String(index + 1)}`);
  // A key is "listed with its link" when a link opens under the browse prefix and names that key.
  const linkedKeys = (): string[] =>
    screen.getAllByRole("link", { hidden: true }).flatMap((link) => {
      const href = link.getAttribute("href") ?? "";
      const key = href.startsWith(BROWSE) ? href.slice(BROWSE.length) : "";
      return /^SYN-\d+$/u.test(key) && (link.textContent ?? "").includes(key) ? [key] : [];
    });

  it("lists all 25 created keys with their links, not only the first few", async () => {
    await show(
      draft("jira_draft", {
        outcome: "succeeded",
        items: keysOf(25).map((key, index) => ({
          ref: `r${String(index)}`,
          state: "created",
          issueKey: key,
          browseUrl: `${BROWSE}${key}`,
        })),
        createdCount: 25,
      }),
    );
    expect(linkedKeys()).toEqual(keysOf(25));
  });

  const openMore = async (): Promise<void> => {
    await userEvent.click(screen.getByText(/^Show \d+ more results?$/u));
  };
  const createdRows = (count: number): Record<string, unknown>[] =>
    keysOf(count).map((key, index) => ({
      ref: `r${String(index)}`,
      state: "created",
      issueKey: key,
      browseUrl: `${BROWSE}${key}`,
    }));

  it("mounts 60 rows while the disclosure is closed and all 200 once it is opened", async () => {
    await show(
      draft("jira_draft", { outcome: "succeeded", items: createdRows(200), createdCount: 200 }),
    );
    expect(linkedKeys()).toEqual(keysOf(60));
    await openMore();
    await waitFor(() => {
      expect(linkedKeys()).toEqual(keysOf(200));
    });
  });

  // The listing follows the shape of the result (rows by state, or key ranges), not a tool name.
  it("lists every created row of another tool that reports draft rows by state", () => {
    const view = jiraToolOutcomeView(
      draft("jira_bulk_import", {
        outcome: "partial",
        items: [...createdRows(70), { ref: "x", state: "failed" }],
      }),
    );
    expect(view.items.filter((item) => item.key !== undefined)).toHaveLength(70);
    expect(view.visibleItems).toBe(60);
    expect(view.notCreatedCount).toBe(1);
  });

  it("keeps the counted five-row card for a read that reports no draft rows", () => {
    const view = jiraToolOutcomeView(
      draft("jira_search", { outcome: "succeeded", items: keysOf(70).map((key) => ({ key })) }),
    );
    expect(view.visibleItems).toBeUndefined();
    expect(view.overflow).toBe("count");
  });

  it("says Show 1 more result for a single row past the open ones", async () => {
    await show(
      draft("jira_draft", { outcome: "succeeded", items: createdRows(61), createdCount: 61 }),
    );
    expect(screen.getByText("Show 1 more result")).toBeVisible();
    expect(linkedKeys()).toEqual(keysOf(60));
  });

  it("lists every key of a compact large-draft result with its link", async () => {
    await show(
      draft("jira_draft", {
        outcome: "succeeded",
        compact: true,
        items: [],
        createdRanges: ["SYN-1..SYN-25"],
        createdCount: 25,
        browseUrlPrefix: BROWSE,
      }),
    );
    expect(linkedKeys()).toEqual(keysOf(25));
  });

  it("shows the same keys after a remount from the stored result", async () => {
    const exchange = draft("jira_draft", {
      outcome: "succeeded",
      compact: true,
      items: [],
      createdRanges: ["SYN-1..SYN-12,SYN-20"],
      createdCount: 13,
      browseUrlPrefix: BROWSE,
    });
    await show(exchange);
    const first = linkedKeys();
    document.body.innerHTML = "";
    await show(exchange);
    expect(linkedKeys()).toEqual(first);
    expect(first).toEqual([...keysOf(12), "SYN-20"]);
  });

  it("lists exactly the created keys of a partial draft and names the rest as not created", async () => {
    await show(
      draft(
        "jira_draft",
        {
          outcome: "partial",
          items: [
            ...keysOf(7).map((key, index) => ({
              ref: `r${String(index)}`,
              state: "created",
              issueKey: key,
              browseUrl: `${BROWSE}${key}`,
            })),
            { ref: "r7", state: "failed", validation: "required-field" },
            { ref: "r8", state: "skipped", blockedBy: ["r7"] },
            { ref: "r9", state: "skipped", blockedBy: ["r7"] },
          ],
          createdCount: 7,
          failedCount: 1,
          skippedCount: 2,
        },
        {
          items: Array.from({ length: 10 }, (_, index) => ({
            ref: `r${String(index)}`,
            fields: { summary: `Issue ${String(index + 1)}` },
          })),
        },
      ),
    );
    expect(linkedKeys()).toEqual(keysOf(7));
    expect(screen.getByText("Not created: 3")).toBeVisible();
  });

  it("lists the keys of a compact large-draft result and counts the keys its ranges could not carry", async () => {
    await show(
      draft("jira_draft", {
        outcome: "succeeded",
        compact: true,
        browseUrlPrefix: "https://jira.example.test/browse/",
        omittedRowCount: 0,
        createdRanges: ["SYN-1..SYN-40", "SYN-50"],
        existingRanges: ["SYN-60..SYN-62"],
        rangesTruncated: true,
        unlistedKeyCount: 7,
        items: [],
      }),
    );
    const list = screen.getByRole("list", { name: "Jira issues" });
    expect(within(list).getByRole("link", { name: /^SYN-1\b/u })).toHaveAttribute(
      "href",
      "https://jira.example.test/browse/SYN-1",
    );
    // 40 + 1 + 3 listed keys all stand in the list; the 7 the result could not carry are counted.
    expect(within(list).getAllByRole("link")).toHaveLength(44);
    expect(within(list).getByRole("link", { name: /^SYN-62\b/u })).toBeVisible();
    expect(screen.getByText("and 7 more")).toBeVisible();
  });

  it("keeps the read-result schema (items[].key) working", () => {
    const view = jiraToolOutcomeView(
      draft("jira_search", { outcome: "succeeded", items: [{ key: "KER-1" }, { key: "KER-2" }] }),
    );
    expect(view.items.map((item) => item.key)).toEqual(["KER-1", "KER-2"]);
  });

  it("counts the requirements a draft batch could not draft", async () => {
    await show(
      draft("jira_draft_batch", {
        outcome: "succeeded",
        draftId: "d-1",
        itemCount: 37,
        plannedCount: 40,
        draftedCount: 37,
        failedCount: 3,
        requirementCount: 131,
        coveredRequirementCount: 128,
        failedRequirementRefs: ["R-1", "R-2", "R-3"],
      }),
    );
    expect(screen.getByText("Requirements that could not be drafted: 3")).toBeVisible();
    expect(screen.queryByRole("list", { name: "Jira issues" })).toBeNull();
  });
});

// A write that left issues out is never announced as confirmed: what was created and what was not
// are both facts, and the person has to look before asking for the rest.
describe("a draft that was only partly created", () => {
  const rows = [
    { ref: "epic", state: "created", issueKey: "SYN-1" },
    { ref: "bug", state: "failed", validation: "invalid-field" },
  ];
  it("says so in the headline instead of confirming the change", async () => {
    await show({
      ...draft("jira_draft", { outcome: "partial", items: rows }),
      mutationOutcome: "succeeded",
    });
    expect(screen.getByText("Not everything was created in Jira")).toBeVisible();
    expect(screen.queryByText("Jira change confirmed")).toBeNull();
  });

  // An interrupted run has no result data: its rows are the stored draft progress.
  it("says so for an interrupted run that kept only its progress", async () => {
    const stopped = draft("jira_draft", {});
    await show({
      ...stopped,
      result: { ...stopped.result, status: "cancelled", data: null } as ChatToolExchange["result"],
      draftProgress: {
        createdCount: 1,
        pendingCount: 1,
        items: [rows[0], { ref: "bug", state: "pending" }],
      },
      mutationOutcome: "succeeded",
    });
    expect(screen.getByText("Not everything was created in Jira")).toBeVisible();
    expect(screen.queryByText("Jira change confirmed")).toBeNull();
  });

  it.each(["rejected", "not-dispatched"] as const)(
    "says so when issues exist and the rest was %s",
    async (mutationOutcome) => {
      await show({
        ...draft("jira_draft", {
          outcome: mutationOutcome,
          items: [{ ...rows[0], state: "existing" }, rows[1]],
        }),
        mutationOutcome,
      });
      expect(screen.getByText("Not everything was created in Jira")).toBeVisible();
    },
  );

  // Jira acknowledged an item and its read-back was lost: the outcome is unconfirmed, and that
  // warning must not give way to "partly created".
  it("keeps an unconfirmed write unconfirmed", async () => {
    await show({
      ...draft("jira_draft", {
        outcome: "succeeded-unconfirmed",
        items: [rows[0], { ref: "bug", state: "uncertain" }, { ref: "late", state: "skipped" }],
      }),
      mutationOutcome: "succeeded-unconfirmed",
    });
    expect(screen.queryByText("Not everything was created in Jira")).toBeNull();
    expect(screen.getByText("Jira accepted the change; confirmation incomplete")).toBeVisible();
  });

  it("counts a compact result's pending issues", async () => {
    await show({
      ...draft("jira_draft", {
        outcome: "partial",
        compact: true,
        createdCount: 40,
        pendingCount: 2,
        items: [],
      }),
      mutationOutcome: "succeeded",
    });
    expect(screen.getByText("Not everything was created in Jira")).toBeVisible();
  });

  it("keeps the confirmation when only the person left issues out", async () => {
    await show({
      ...draft("jira_draft", {
        outcome: "succeeded",
        items: [rows[0], { ref: "off", state: "excluded" }],
      }),
      mutationOutcome: "succeeded",
    });
    expect(screen.getByText("Jira change confirmed")).toBeVisible();
  });

  it("keeps the confirmation when every issue was created", async () => {
    await show({
      ...draft("jira_draft", { outcome: "succeeded", items: [rows[0]] }),
      mutationOutcome: "succeeded",
    });
    expect(screen.getByText("Jira change confirmed")).toBeVisible();
    expect(screen.queryByText("Not everything was created in Jira")).toBeNull();
  });
});

// Jira answers a missing right on a comment with 400 and its own sentence, naming no field. The
// advice must then point at that sentence, not at fields and template rules. Only Jira's own
// refusal carries the producer's Jira sentence; a refusal Keiko made reached nobody.
describe("the advice after a refusal that names no field", () => {
  const FIELD_ADVICE = /required Jira fields/u;
  const ITS_REASON = /Jira declined the change and gives the reason above/u;
  const jiras = ["Synthetic user, you do not have the permission to comment."];
  const refused = (data: Record<string, unknown>, tool = "jira_comment"): ChatToolExchange => ({
    ...draft(tool, {
      outcome: "rejected",
      reason: "field-validation",
      ...data,
    }),
    mutationOutcome: "rejected",
  });

  // A draft carries Jira's words on its rows, and its guidance says whose refusal it was.
  it.each([
    ["every item", JIRA_REJECTED_GUIDANCE, []],
    [
      "some items",
      JIRA_DRAFT_PARTLY_REJECTED_GUIDANCE,
      [{ ref: "done", state: "created", issueKey: "SYN-1" }],
    ],
  ])("points at Jira's reason when Jira refused %s of a draft", async (_case, guidance, made) => {
    await show(
      refused(
        {
          guidance,
          items: [
            ...made,
            { ref: "a", state: "failed", reason: "field-validation", messages: jiras },
          ],
        },
        "jira_draft",
      ),
    );
    expect(screen.getByText(ITS_REASON)).toBeVisible();
    expect(screen.queryByText(FIELD_ADVICE)).toBeNull();
  });

  it("points at Jira's own reason", async () => {
    await show(refused({ messages: jiras, guidance: JIRA_REJECTED_GUIDANCE }));
    expect(screen.getByText(ITS_REASON)).toBeVisible();
    expect(screen.queryByText(FIELD_ADVICE)).toBeNull();
  });

  it.each([
    [
      "Jira names a field",
      {
        fieldErrors: [{ fieldId: "summary", message: "Summary is required." }],
        guidance: JIRA_REJECTED_GUIDANCE,
      },
      "jira_comment",
    ],
    ["Jira gives no words", {}, "jira_comment"],
    ["Keiko refused before Jira was asked", { messages: ["Review the exact ID."] }, "jira_comment"],
    [
      "the card shows no words",
      { messages: jiras, guidance: JIRA_REJECTED_GUIDANCE },
      "jira_update_myself",
    ],
  ])("does not claim Jira's reason when %s", async (_case, data, tool) => {
    await show(refused(data, tool));
    expect(screen.queryByText(ITS_REASON)).toBeNull();
  });
});
