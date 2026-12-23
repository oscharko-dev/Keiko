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
release-cut author derives the bump from the content and corrects the catalog row. Pre-release
suffixes (`-beta.N`, `-rc.N`) follow the existing prerelease workflow.

The first release under this policy is 1.6.0, whatever its content; derivation applies from there.
The release-cut pull request sets the version with `npm run set-version -- <version>`; after it
merges, the release tag is assigned automatically, and nobody tags by hand.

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
the `dev` run and the release reuse instead of measuring the merged tree again. If `dev` already holds an unreleased `feat`, the release carries it
and becomes the next minor, because the number must describe the content. A patch of an older
released line is not available until a maintenance-branch procedure exists in the release
workflow.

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

A train does not leave while a required check is red, a hard blocker is open, or a security
finding of severity `high` that the train's changes introduced is unrepaired, whether a reviewer,
CodeQL or the dependency review reported it.

## Customer environment qualification

The stable npm workflow requires the [customer environment release gate](customer-environment-gate.md)
on the exact staged npm tarball before publishing. Release review covers each executable, download
and installation Keiko introduces on a customer machine. Record the managed path or publisher an IT
operator can permit, the behavior under a standard account and enforced application control, and
the user-visible outcome if IT policy refuses it. Add the corresponding case to the existing release
lab when the gate cannot already prove the new behavior.

## Changelog

Every release from 1.6.0 on has one curated, user-facing entry in the root `CHANGELOG.md`, written
for the people who use Keiko and suitable to send to them. The release-cut pull request writes the
entry from the release's approved catalog rows, and the GitHub Release must carry the same text, so
there is one source. Until the release tooling renders the GitHub Release notes in these sections
itself (#4871), the release-cut pull request checks that both say the same. Sections, in this order, each left out when empty:

| Section           | Catalog categories                               |
| ----------------- | ------------------------------------------------ |
| Before you update | `update-notes`, `state-or-compatibility-changes` |
| Security          | `critical-security`                              |
| New               | `new-additions`                                  |
| Improved          | `improvements`, `ui-polish`                      |
| Fixed             | `fixes`                                          |
| Known limits      | `update-notes`                                   |

**Known limits** says plainly what does not work yet or works only partly in this release and
matters to users. In a section with many lines, lines about the same area stand together.

`internal-only` rows stay out unless the catalog marks them as observable for users; then they go
into the section their effect belongs to. Each line says in plain language what changed for the user and
keeps its issue or pull-request reference. Releases before 1.6.0 keep their notes in GitHub
Releases and are not rewritten.
