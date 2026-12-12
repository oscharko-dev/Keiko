# Writing a GitHub review template

A review template tells Keiko which sections a pull request review contains and in which order, so
every review of your team looks the same, whoever writes it. A template is one Markdown file. You
do not need to read any source code to write one.

A template **guides and never blocks**. If a template is missing, cannot be read or is malformed,
the review can still be written without it. Keiko does not refuse to stage or publish a review
because of a template, and a template cannot widen what Keiko is allowed to do.

## Where templates live

Keiko looks in three places, in this order, and uses the first place that has an applicable
template:

1. **The repository itself.** The folder `.github/review-templates` on the repository's default
   branch. Every team member and every host reads the same revision. This is the place for
   templates your whole team shares. A GitHub Pod can name a different folder (a path relative to
   the repository root).
2. **The organization template repository.** One repository of the same owner that you chose as the
   template repository in the GitHub Pod (standalone: `organizationTemplateRepository`). It
   uses the same folder name on its default branch. It is read only when the pull request's own
   repository has no applicable template.
3. **Your own Markdown skills.** Templates you saved in your skill library (standalone:
   `templateDirectory`). They are read only when neither repository has an applicable template.

If a place has a template that Keiko cannot read or that is malformed, Keiko reports that and does
not fall through to the next place. The review then continues without a template.

Templates are read from the default branch, never from the pull request's own branch, so a pull
request cannot change the template that reviews it.

## What a template file looks like

Start the file with a line that contains only `---`, then the settings, then another `---`. Below
that, write one `##` heading for each section of the review. The text under a heading is guidance
for whoever writes that section.

The complete, ready-to-copy example is [`examples/review-templates/team-review.md`](examples/review-templates/team-review.md):

```markdown
---
keiko: github-review-template
name: Team Review
version: 1
language: en
repositories:
  - example-org/example-repo
baseBranches: [main]
summarySection: Summary
provenance: full
---

## Summary

Two or three sentences: what the pull request changes and whether it is ready to merge.

## Risks

List each risk in one line and link it to the file or check that shows it.

## Tests

Say which tests cover the change and what is not covered.

## Questions for the author

Ask only what you need answered before merging.
```

A repository test parses this example with the same parser Keiko uses, so it stays valid.

### Settings

| Setting          | Required | Meaning                                                                                                                                                                 |
| ---------------- | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `keiko`          | yes      | Always `github-review-template`.                                                                                                                                        |
| `name`           | yes      | The template's name. Letters, digits, spaces, `.`, `_` and `-`. If two templates share a name (ignoring upper and lower case), only the first is offered.               |
| `version`        | yes      | Always `1` today.                                                                                                                                                       |
| `language`       | yes      | `en` or `de`. See language rules below.                                                                                                                                 |
| `repositories`   | no       | Only use the template for these repositories, written `owner/name`. Without it, it applies to every repository.                                                         |
| `baseBranches`   | no       | Only use it for pull requests into these branches. Without it, any branch.                                                                                              |
| `labels`         | no       | Only use it for pull requests that carry all of these labels. Without it, any labels.                                                                                   |
| `summarySection` | no       | Which section holds the summary. Defaults to `Summary` (`Zusammenfassung` for `de`), or the first section if that heading does not exist.                               |
| `provenance`     | no       | `full` (default) records the template name, version and revision in the review's provenance line. `disclosure` only states the head and that Keiko prepared the review. |

Write a list either as `[a, b]` on one line or as lines starting with `- ` below the setting name.
Each setting may appear once. Unknown settings are an error, so a misspelled name is caught.

### Sections

- Every `##` heading becomes a section, in the order you write it. Headings of other levels are
  guidance text, not sections.
- A heading may contain letters, digits, spaces and the characters `. , : ( ) / ' + & -`. It may be
  at most 120 characters, and the same heading may not appear twice (upper and lower case, a
  trailing colon and Markdown emphasis are ignored when comparing).
- A template has at least one and at most 50 sections.
- Keiko recognises a section named `Risks` or `Risk assessment` (`Risiken`, `Risikobewertung` in
  German) and places the verified risk list there.
- Do not use raw HTML, HTML comments or hidden or control characters in a template. Keiko refuses
  them so that a template cannot hide instructions.
- A template file may be at most 24,000 bytes, and a folder may hold at most 50 template files
  (`.md`).

## Language rules

- `language` is `en` or `de`. It selects the fixed wording Keiko adds to the review (for example
  `Summary` or `Zusammenfassung` as the default summary section).
- The template's language wins over the language the connection is set to. A `de` template always
  produces a German review, even when the Pod or standalone configuration says `en`.
- Your own headings and guidance are written in any language; Keiko does not translate them.

## What happens with a malformed template

Keiko checks every template file with the same parser the skill library uses.

- **In Chat**, the review card shows "Keiko could not use this template. You can continue with a
  review without a template." Under "Templates with validation errors" it lists each problem as a
  short code that names the setting and the line where it applies (see the table below). It
  never shows the template text. Some errors may be
  omitted when there are many.
- **In the skill library**, saving or uploading a malformed personal template is refused with a
  plain explanation and the line to look at, and your text stays in the editor.
- **In a standalone MCP client**, the template read returns the same codes under `errors`.

| Code                        | What to fix                                                                                                  |
| --------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `not-a-template`            | The file does not start with `---` and the settings block.                                                   |
| `front-matter-unterminated` | The closing `---` line after the settings is missing.                                                        |
| `malformed-line`            | A settings line is not written as `name: value`.                                                             |
| `unknown-key`               | A setting name Keiko does not know. Check the spelling against the table above.                              |
| `duplicate-key`             | A setting appears twice. Keep one.                                                                           |
| `missing-key`               | One of `keiko`, `name`, `version` or `language` is missing.                                                  |
| `invalid-value`             | A value is not allowed (for example `language: fr`, a heading with unusual characters, a duplicate heading). |
| `limit-exceeded`            | The file, the list, the folder or the section count is over its limit.                                       |
| `unsafe-pattern`            | The template contains raw HTML, a comment, a hidden character or something that looks like a credential.     |
| `no-rules`                  | The file has no `##` section.                                                                                |

Fix the file on the default branch (or in your skill library) and ask for the template again.
A standalone MCP server refreshes its template list about once a minute. Keiko in the desktop app reads the current revision each time you ask.

## Team checklist

1. Copy `docs/examples/review-templates/team-review.md` to `.github/review-templates/` in your
   repository and change the name, sections and filters.
2. Merge it into the default branch. Templates are read from there.
3. Ask Keiko for a review of any pull request in that repository, or list the templates, to see
   that yours is offered by name.
4. If it is not offered, read the validation errors in the review card and fix them.
