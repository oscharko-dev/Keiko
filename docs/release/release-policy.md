# Release policy

This policy applies from Keiko 1.6.0 on (#4871). The version number follows from the changes, so
nobody has to choose it: any maintainer or agent prepares the release-cut pull request with the
derived version, and the release owner account then records the approval and presses the release
button, as before. The mechanics of preparing and publishing a release stay in the
[release / publish workflow](release-publish-workflow.md).

## Version numbers follow Semantic Versioning

Keiko uses [Semantic Versioning 2.0.0](https://semver.org/). A customer reads the risk of an
update from its number:

| Part  | Example         | May contain                                                                                                                                             |
| ----- | --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Patch | `1.6.0 → 1.6.1` | Defect fixes only. No new feature and no behaviour change beyond the fix. Dependency updates that change no behaviour.                                  |
| Minor | `1.6.1 → 1.7.0` | New features and improvements that stay backward compatible.                                                                                            |
| Major | `1.7.0 → 2.0.0` | A breaking change: configuration, stored data, a public interface or a supported platform that no longer works as before without an action by the user. |

## The version is derived, not chosen

Every squash merge into `dev` must carry a
[Conventional Commits](https://www.conventionalcommits.org/) title (`feat(scope): …`, `fix: …`,
`docs: …`, `chore: …` and so on). The next version follows from the merges since the last release
tag:

1. a breaking-change marker (`feat!:`, `fix!:` or a `BREAKING CHANGE:` footer) means a **major**;
2. otherwise, any `feat` means a **minor**;
3. otherwise, a **patch**.

A release never carries a lower bump than its content demands. When a planned patch turns out to
contain a `feat`, it becomes the next minor. When a merge title does not describe its content, the
release-cut author derives the bump from the content and corrects the catalog row. The current catalog row names the initial publication channel. Both next and latest require the same staging, approval and provenance. Pre-release
suffixes (`-beta.N`, `-rc.N`) follow the existing prerelease workflow.

The first release under this policy is 1.6.0, whatever its content; derivation applies from there.
The release-cut pull request sets the version with `npm run set-version -- <version>`; after it
merges, the release tag is assigned automatically, and nobody tags by hand.

The README shows Latest and Next side by side. Both versions come from npm, and "Download Latest"
follows GitHub. After a `next` publication, run `node scripts/update-readme-next-link.mjs` and take
the change into the next pull request: it moves "Download Next" only to a release that is public and
has its downloads. Give that GitHub Release the title `Keiko <version> (Next)`, and remove the suffix
from the release it replaces.

## Release train

- A release train leaves at most once a week from `dev`, when `dev` holds finished, reviewed work
  since the last release. It carries everything that is green on `dev` at the cut.
- Nothing waits for a train, and there is no ad-hoc freeze: work that is not finished at the cut
  takes the next train.
- During a consolidation period (AGENTS.md §11) trains keep leaving and carry what is on `dev`.

## Hotfix path

A hotfix is a patch with the smallest change that repairs one urgent defect, nothing else on
board. Every stable release is cut from `dev`, so a hotfix lands on `dev` and its release is cut at
once, outside the weekly train. A `hotfix/` pull request that carries only the fix and the version
cut takes the [hotfix lane](../qa/hotfix-lane.md): a lean CI proof with every security gate, which
the `dev` run and the release reuse instead of measuring the merged tree again. A hotfix that commits a
search-quality record does not get the lane. If `dev` already holds an unreleased `feat`, the release carries it
and becomes the next minor, because the number must describe the content. While the higher minor is on next, a maintenance cut may place a patch of
the preceding minor on latest through the protected dev procedure in the
[runbook](release-publish-workflow.md#a-patch-during-the-test). Every normal gate applies.
The version and the contents of that tree must describe just that patch.

Reverting a merge is no rollback for an installation that already ran the newer version. The local UI
database only migrates forward, and an older build refuses a newer schema (`UI_STORE_SCHEMA_NEWER`).
A release that changes the schema is therefore repaired by a new version, never by asking people to
install the previous one over the same data.

## Release criteria

A release is cut only when all of these hold:

1. Every required check is green on the exact release commit and every review conversation is
   resolved ([CONTRIBUTING.md › Pull requests](../../CONTRIBUTING.md#pull-requests)).
2. Every change on board went through the independent pre-push review (AGENTS.md §11), and no
   hard blocker is open.
3. The release-cut pull request carries the version from the rule above, the reviewed
   [`release-impact.catalog.json`](../../release-impact.catalog.json) entries for every integrated
   change since the previous release ([release-impact runbook](release-impact-runbook.md)), and the
   changelog entry below. Its `ui` job runs every check that otherwise first runs in the release
   path (`scripts/check-release-pr-evidence.mjs`), so committed performance evidence that the
   release would refuse blocks this pull request, not the tag.
4. The release owner account has recorded the catalog approval reference
   ([release-impact runbook](release-impact-runbook.md)) and presses the release button; the
   release workflow's own qualification passes. Neither step chooses the version.
5. The [macOS native boundary](../../.github/workflows/macos-native-boundary.yml) and the
   [customer-shape qualification](../../.github/workflows/coding-workbench-customer-shape.yml) are
   green on the head of the release-cut pull request before it merges. Neither is a required check,
   so auto-merge is enabled only once both are green, and the release button is pressed before
   anything else lands on `dev`: the release path then reuses the two runs for the identical tree.
   A qualification it cannot bind to such a run it runs itself, on a hosted macOS arm64 runner.

   **Where the Mac evidence of the release run comes from** is one of two routes, never a mix. By
   default the owner's Mac signs three statements. With the repository variable
   `KEIKO_RELEASE_MAC_EVIDENCE` set to `hosted`, GitHub's Macs run the checks instead. Set it before
   the tag build starts: that build reads it to decide whether the Macs admit the npm runtime. If it
   changes afterwards, run npm qualification again as a whole. Any other value is refused.

6. The release pull request, the release request and the publish job run the
   [search quality check](search-quality.md). It reports, without stopping the release, that search
   changed since the last stable version on npm and which comparison is missing. Set to block, it
   requires that committed comparison, after a waived release against the last measured one; a
   release-owner waiver is then reserved for an urgent fix of a severe customer defect and requires
   full measurement on the next release. GitHub beta prereleases publish nothing to npm and are not
   gated.

A train does not leave while a required check is red, a hard blocker is open, or a security
finding of severity `high` that the train's changes introduced is unrepaired, whether a reviewer,
CodeQL or the dependency review reported it.

## Changelog

Every release from 1.6.0 on has one curated, user-facing entry in the root `CHANGELOG.md`, written
for the people who use Keiko and suitable to send to them. The release-cut pull request writes the
entry from the release's approved catalog rows. The publisher takes the GitHub Release text from that
entry, so there is one source. Sections, in this order, each left out when empty. From 1.10.0 on
`npm run check:release-impact` fails on another heading or order, on a `## ` line that is no version,
on a line that is not a list line, and on an obvious local path or a common secret token. It also
fails when the version in `package.json` has no entry. One change is one line: the Update window of an
installed Keiko reads the text line by line and would drop the rest of a wrapped one.

| Section           | Catalog categories                                |
| ----------------- | ------------------------------------------------- |
| Before you update | `update-notes`, `state-or-compatibility-changes`  |
| Security          | `critical-security`, lines that start `Security:` |
| New               | `new-additions`                                   |
| Improved          | `improvements`, `ui-polish`                       |
| Fixed             | `fixes`                                           |
| Known limits      | `update-notes`                                    |

**Known limits** says plainly what does not work yet or works only partly in this release and
matters to users. In a section with many lines, lines about the same area stand together.

`internal-only` rows stay out unless the catalog marks them as observable for users; then they go
into the section their effect belongs to. Each line says in plain language what changed for the user and
keeps its issue or pull-request reference. Releases before 1.6.0 keep their notes in GitHub
Releases and are not rewritten.
