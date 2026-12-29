# Release-Impact Runbook

This runbook explains how maintainers and agents produce the structured release-impact metadata required by [ADR-0099](../adr/ADR-0099-governed-in-app-updates-and-release-impact-contract.md).

The source of truth is [`release-impact.catalog.json`](../../release-impact.catalog.json). The catalog is validated by [`scripts/check-release-impact.mjs`](../../scripts/check-release-impact.mjs) and is bundled in the root npm package.

## Publication channel

For each new stable cut record exactly one `publicationChannel` of `latest` or `next` in the
primary entry. Leave the stable update record's `distTag` at `latest` for compatibility with
existing installations. The initial channel is immutable. A correction cannot change it.
The release workflow verifies the exact version, tag and declaration at every live entry
point. See [the owner procedure](release-publish-workflow.md#keiko-1140-on-next).

## When To Fill Metadata

Fill release-impact metadata for any change that affects observable UX, reliability, performance, security, installation, update behavior, compatibility, local state, evidence semantics, or user-facing workflow behavior.

Use `internal-only` only when the change is genuinely hidden from default patch notes. Internal-only entries may appear in default patch notes only when they affect observable UX, reliability, performance, security, installation, update behavior, or compatibility.

## Required Fields

Every release-impacting issue and PR must record:

- User-visible change.
- Release-note category and priority.
- Release-note bullet.
- Supported-from versions.
- Affected state stores.
- User action required and remediation.
- Release-owner review evidence, including an `approvalReference` that points to the issue, PR, or
  release decision record.

For compatibility with installed updater readers, published reviewed entries use a real
`github-issue-comment:owner/repository#issue-or-pr-number#comment-id` or
`github-pr-review:owner/repository#pr-number#review-id` reference. Record an already authorized
release decision in an actual comment when needed and use its returned identifier. A bare PR URL
does not satisfy those readers; never invent a comment or review id. The reference records the
decision and does not independently grant publication authority.

The catalog gate validates that every current-version entry is structurally reviewed and carries a
non-empty durable approval reference; for a stable current version that reference must have one of
the two forms above, because the update preflight admits no other. It does not call GitHub or infer authorization from a comment
phrase. Publication authority comes from the protected signed merge and, for the Actions path, the
exact allowlisted non-bot dispatch guarded by `.github/workflows/release.yml`. Keep the reference
useful for audit reconstruction; do not invent a review id or approval comment.

User findings stay reporter-simple. Reporters provide reproduction and impact; maintainers or agents fill the normalized release-impact triage block after confirming the defect and intended fix.

### Feature PRs and release-cut PRs

A feature or fix PR records the normalized fields above in its PR body or linked issue. Until both
its target package version and release-owner approval reference exist, do not invent them and do not
append the change to an already published package version. The PR must state that catalog insertion
is deferred and preserve the prepared metadata for release planning.

The release-cut or release-metadata PR appends the prepared record to
`release-impact.catalog.json` after the target package version is derived under the
[release policy](release-policy.md) and the release owner has reviewed it. That PR owns catalog deduplication, version/tag binding, and the durable approval
reference. This lifecycle split keeps feature review complete without mutating an append-only release
artifact prematurely. A feature or fix PR may also serve as the release-cut PR when the owner has already chosen and approved the target version. In that case the same PR carries the canonical version update, append-only approved metadata and version-bound evidence through all normal checks and reviews; publication still starts only through the governed release workflow after merge. A second version-only PR is not required.

## Taxonomy

Use these release-note categories:

| Category                         | Use                                                                                                 |
| -------------------------------- | --------------------------------------------------------------------------------------------------- |
| `critical-security`              | Security or supply-chain fixes that materially affect trust, update eligibility, or safe execution. |
| `update-notes`                   | Update behavior, packaging, release metadata, or operator workflow changes.                         |
| `state-or-compatibility-changes` | Local state, schema, compatibility, migration, or remediation changes.                              |
| `new-additions`                  | New user-visible capabilities.                                                                      |
| `improvements`                   | User-visible capability improvements that are not defect fixes.                                     |
| `fixes`                          | Bug fixes and corrected behavior.                                                                   |
| `ui-polish`                      | Visual, accessibility, copy, or interaction refinements.                                            |
| `internal-only`                  | Changes hidden from default patch notes unless they create observable impact.                       |

Use these priorities: `critical`, `high`, `normal`, `low`, and `internal`.

Use only the ADR-0099 remediation values: `no-action-required`, `restart-required`, `repair-required`, `local-knowledge-reindex-required`, `migration-required`, and `manual-review-required`.

## Catalog Rules

Published catalog entries are append-only. Do not edit a published entry to change meaning after release.

For corrections:

- Add a new entry with a new `id`.
- Set `correctionOf` or `supersedes`.
- Provide `correctionRationale`.
- Keep the original entry in the catalog for audit history.
- Re-run `npm run check:release-impact`.

The current root package version must have at least one reviewed `latest` entry tied to `package.json` and `v<package.json version>`. A release may contain multiple reviewed entries when one package version carries several user-relevant impact records. Each current entry must include `supportedFrom: ["0.2.0"]` or a broader reviewed baseline path that explicitly includes `0.2.0`.

When a previous stable tag contains a bundled release-impact catalog, `npm run check:release-impact` compares published rows from that tag against the current catalog. Published rows must remain byte-for-byte equivalent after JSON normalization; corrections and superseding records are additive and must reference retained catalog entry ids.

An npm installation reads this catalog out of the version it is about to install (ADR-0099, npm updates). The update is
refused when the target version has no reviewed entry, when any stable entry is invalid or duplicated, or when one names
a version above the target. A version between the installed one and the target that has no entry is not noticed there:
its changes would be missing from what the person reads, so every published stable version needs its entry. A release that migrates a
store must say in `stateImpact` that the previous version cannot open that store afterwards: the update window shows it
before the update, and Keiko does not go back to the old version once a store was migrated.

## Deduplication

Before adding a release-note bullet:

1. Search the current issue, child issues, PR body, and catalog for an equivalent bullet.
2. Keep one concise customer-readable bullet per product change.
3. Prefer the broadest accurate issue/PR as the source when several implementation slices support one outcome.
4. Mark narrow implementation details as `internal-only` unless they create observable impact.

Duplicate default patch-note bullets fail `npm run check:release-impact`. During release-note generation, issue or PR references are stripped from default user-facing bullets, so duplicate human-facing notes are collapsed; the references stay in the catalog. Non-observable `internal-only` entries and entries with `defaultPatchNotes: false` stay out of the rendered notes. The GitHub Release body itself is the version's `CHANGELOG.md` entry, which the release cut writes from these rows ([release policy](release-policy.md#changelog)).

## Exceptions

Critical security or emergency breaking exceptions require release-owner review before publish metadata can be used.

Breaking exceptions must record:

- Rationale.
- User-visible warning text.
- Whether the carry-forward path is verified.
- The named carry-forward path when one-click update eligibility is allowed.

If carry-forward is not verified, the update remains manual and `oneClickEligible` must be `false`.

## Verification

Run:

```sh
npm run check:release-impact
```

`npm run release:plan -- --tag next` and `npm run release:publish -- --tag <tag>` also run the release-impact gate. The release plan prints the GitHub Release text, the version's `CHANGELOG.md` entry, between `BEGIN KEIKO RELEASE NOTES` and `END KEIKO RELEASE NOTES` markers without publishing a live release. Both the rendered catalog notes and that entry fail closed when they contain obvious local filesystem paths, private key material, or common secret-token patterns. The gate fails when metadata is missing, invalid, contradictory, duplicated, not reviewed, not bundled, or not tied to the current package version.
