# Release / Publish Workflow

This repository has a dedicated, human-authorized release workflow at
[`.github/workflows/release.yml`](../../.github/workflows/release.yml). It is the release button.

## Standalone connector package

The Jira and GitHub stdio servers have a separate npm distribution,
`@oscharko-dev/keiko-mcp-connectors`. Build the qualification tarball with
`npm run package:standalone-mcp`. The output under `.keiko/standalone-mcp` contains both
entry points and their install instructions. The build neither starts Keiko nor publishes
the package. The release owner decides how to bootstrap its first npm publication.
See the [installation and configuration guide](../standalone-connector-mcp.md).

## Operator contract

A stable release starts from a reviewed, unpublished version already integrated into `dev`
(ADR-0177 D9). Version preparation and publication use the existing protected workflow:

1. Prepare the chosen product version with `npm run set-version -- <version>` on a feature or
   release-preparation branch. The same pull request carries append-only, reviewed
   `release-impact.catalog.json` entries, current public API and README documentation, and any
   evidence that must be regenerated from the actual release source. Account for every integrated
   change since the previous stable release, not only the last feature PR. Published catalog rows,
   historical release notes and independent platform-runtime versions are not rewritten.
   It also carries the version's `CHANGELOG.md` entry; without it the pull request's release checks
   fail. A [search quality result](search-quality.md) belongs to it when search changed; a missing
   one is reported and does not fail the checks.
2. Land that signed pull request through the protected `dev` delivery path, with the required
   checks passing on its exact head and every review conversation resolved. A feature PR may carry
   the release preparation; an additional version-only PR is not required. The catalog's durable
   approval reference records the owner's decision, but a merged PR is not itself a publication
   request. On each eligible `dev` push whose version is approved and not yet published,
   `release-candidate.yml` assigns `v<version>` to that commit through the release tag GitHub App;
   the tag push starts npm qualification and the independent portable build beside CI.
3. An allowlisted, non-bot owner presses the button: `npm run release`, or **Actions → Release →
   Run workflow** on `dev`. No inputs are supplied. The `request` job authorizes exactly the commit
   it started on and binds `v<version>` to it. It refuses an already-published version, missing
   approval, or a competing publish. It never changes package versions or opens a version-bump PR.
4. The tag starts two builds. `npm-qualification.yml` admits the independently attested
   PR root from the exact release tree. Windows installs that root. The publisher checks the
   owner's three Mac statements against the tree, measured inputs, expiry and product bytes.
   `release-advance.yml` dispatches the authorized release as soon as that build and the
   required checks are green. `portable-assets.yml` waits for the reviewed native files and
   attests the complete set separately. The tag refuses replacement npm bytes.
   Repeat the Mac measurements when the tree, inputs or package change or the evidence expires.

   Merges that land on `dev` after the button was pressed do not move the tag; they belong to the next
   release. A failed tag build or required check stops the release; re-running the failed workflow
   continues it (for a failed tag build "Re-run failed jobs" is enough when the tagged commit holds
   `scripts/lib/portable-stage-attempt.mjs`; a tag cut earlier is re-run whole. The assembly and the
   publisher accept targets staged in an earlier attempt of the same run, never a newer one, and each
   stays bound to the run, the commit, the tag and its digest; a tag build whose
   failed jobs all executed zero steps under a pinned runner-failure annotation has them re-run automatically,
   up to three attempts at once and eight through the scheduled sweep, ADR-0161), and a fix that needs a new `dev` commit needs a new press. A failed publish is never
   retried automatically: press the button again. The only exception is a failed first publish attempt whose
   failed jobs all executed zero steps under a pinned runner-failure annotation (ADR-0161): the
   advance re-runs its failed jobs once (#4804). For an interrupted portable delivery,
   use the same protected run as described below. The `npm-publish` environment scopes credentials but
   has no reviewer rule; the owner's request is the authorization. An allowlisted owner may still
   dispatch `release.yml` directly on a tag, and cutting the tag by hand (`git tag -s v<version>` on the
   reviewed commit) remains the fallback while the App is unavailable. Do not publish packages and then
   manually remember the rest of the cleanup.

5. After the product release is published and npm reports its version, publish the npm folder
   packages. An allowlisted, non-bot owner runs **Actions → npm folder packages → Run workflow** on
   `dev` with the version (`.github/workflows/npm-folder-publish.yml`). The workflow refuses a
   version whose product release or npm package does not exist and a version that already has its
   prerelease. It qualifies `keiko-macos-arm64.npm.zip`, `keiko-macos-x64.npm.zip` and
   `keiko-windows-x64.npm.zip` by starting each on its own platform (`macos-26`, `macos-15-intel`,
   `windows-2025`), and only when all three pass and each ZIP is byte for byte the one its leg
   tested, attests their build provenance and publishes them with their `.sha256` files as the
   GitHub prerelease `npm-folder-<version>` (tag on the commit of `v<version>`, never marked latest).
   The prerelease is a transport for the tested ZIPs and grants no update trust. No product release
   workflow reads this one, so a failure here never blocks or alters a release; a failed run is
   repeated by running it again, since nothing is published before every check passed. The tag
   ruleset lets only the release-tag App and the owner create tags, so after the three legs pass
   the `reserve-tag` job, in the `release-tagging` environment that holds the App credentials,
   creates `npm-folder-<version>` at the commit of `v<version>`; it handles no downloaded artifact.
   A tag with no release at exactly that commit is this publication's reservation: a repeated run
   keeps it, and a tag at another commit is refused. The publish job runs in the deployment
   environment `npm-folder-publish`, which holds no secrets (the job uses only `github.token` and
   publishes on the existing tag). The owner can add deployment protection rules to it (deployment
   branch `dev`, required reviewer); the actor allowlist is the gate the workflow itself enforces. A
   draft left by a failed run is deleted by the owner (`gh release delete npm-folder-<version> --yes`)
   before the run is repeated; the run names it.
   [npm Folder Package: Download From GitHub](standalone-npm-package.md#download-from-github)
   has the verification commands.

The stable release has three phases on the protected runner. Each invocation of
`scripts/release-publish.mjs` independently checks the selected root, workflow authority,
governed inputs and signed Mac evidence.

1. `--reserve-draft` reserves a private GitHub draft and signs its identity with the
   existing release key. The job must retain the immutable ownership statement before
   any registry mutation. An ambiguous draft stops the release. The registry step requires this retained ownership evidence.
2. `--npm-first` verifies that reservation and publishes the measured archive. It checks
   exact registry integrity and runs installation smokes. A retry of the same protected run
   repeats the checks and smoke on an existing version without a second registry write.
   The publisher signs a separate, time-limited statement for the observer. A recovery statement can only finish the original draft. It grants no fresh wait. npm customers
   receive the measured package immediately. Portable installations continue to see the last
   complete public release.
3. `--complete-portable` requires the existing npm version with that integrity, the same draft,
   the portable run for the same repository, tag and SHA and the signed handoff. It verifies
   the complete set in private, rechecks npm, tag, draft identity, receipt and remote asset
   digests before promotion and checks public downloads and alignment afterwards.
   The separate prerelease path keeps its existing registry-first sequence.

Release-impact metadata is governed by the [release-impact runbook](release-impact-runbook.md) and
validated from [`release-impact.catalog.json`](../../release-impact.catalog.json). Publish metadata
must be reviewed by a release owner before it is used for a stable package release. The text of the
GitHub Release is the version's `CHANGELOG.md` entry, written from that catalog. The updater shows
up to 512 list lines of that text as its patch notes (earlier versions show the first 12) and takes update decisions from the
structured metadata only.

Portable archive layout, launcher, and manifest rules are documented in
[Portable Runtime Artifact Contract](portable-runtime-artifact-contract.md).
Platform-neutral release trust is governed by ADR-0121 D7. The protected `npm-publish` environment
holds `KEIKO_PORTABLE_RELEASE_SIGNING_KEY`; the corresponding public key is bundled with Keiko.
Optional native provider signing is documented in the
[Optional Native Platform Signing Contract](portable-production-signing-contract.md).
The user/operator launch and first-run setup journey is documented in
[Portable Launch And Setup Guide](portable-launch-setup-guide.md).
Optional native signing verification remains owned by
`scripts/verify-portable-runtime-signing.mjs`. Stable installability is instead established when
`scripts/release-publish.mjs` signs the final API-bound manifest with Ed25519 and immediately
revalidates it through the same trust module the installed updater uses.
Before its first side effect the publisher signs and verifies a probe with the configured key
through that same trust module, so a key the bundled trust roots reject stops the run before a
GitHub release, an upload, or an npm publication exists.

Portable GitHub Release Assets are published by the same `scripts/release-publish.mjs` path, not by
a second release process. The repository has GitHub immutable releases enabled, which refuses every
asset change once a release is published and never lets a deleted immutable release's tag name be
reused. The publisher therefore creates the release as a draft, uploads the archives, API-binds and
signs the evidence, uploads it, and checks every asset by name, size, and GitHub's SHA-256 digest
while it is still a draft; it re-reads the tag and publishes the draft only then. An already
published release is verified, never uploaded into; one that lacks its downloads stops the run,
because only the next patch version can repair it (v1.0.0 was lost to a create-then-upload publish
on 2026-09-14). A stable release on either channel must end with all four downloads
(`keiko-windows-x64.zip`, `keiko-macos-arm64.zip`, `keiko-macos-x64.zip`, and
`keiko-windows-x64-setup.exe`; no Linux archive since #4851) present on the GitHub Release; the publisher
verifies the draft before promotion. The completion step supplies
`--portable-assets-manifest` or `KEIKO_PORTABLE_ASSETS_MANIFEST`. A single-phase run that
supplies a manifest validates it before writing to npm. For both stable channels,
the publisher creates or updates the GitHub Release, uploads and verifies the four zero-id portable
candidates, binds the uploaded manifest copies to the actual GitHub release id and archive asset
ids, signs that final binding with the protected Keiko release key, uploads the evidence assets,
and verifies unauthenticated full-download bytes by size and SHA-256.

The evaluation prerelease command remains available for testing and release rehearsal, but its
output cannot be promoted to stable `latest` without a fresh portable release-trust bundle. Run it
from a clean checkout AT the built commit, and dispatch the evaluation build from the ACTIVE release source
branch — `RELEASE_BASE_BRANCH` from `release.yml` when that branch exists, otherwise the
repository default branch (`dev` today, which is why the example says `dev`):

```sh
node scripts/release-portable-prerelease.mjs --ref dev --public-release
```

Once release-only fixes land on a live `RELEASE_BASE_BRANCH`, pass that branch as `--ref`
instead; a `dev` build would then either fail the containment check below or build the wrong
commit. It refuses before minting anything unless the checkout is the built commit and clean, the
commit is contained in that same resolved release source branch, every required check has passed
on that exact commit, and the structured review metadata names a release owner from the resolved
allowlist. It runs the [search quality check](search-quality.md), which refuses only when it is set to block. This evaluation
command validates no release approval comment and does not require the stable workflow's owner
dispatch; only a search-quality waiver has its approval checked. The normal stable workflow follows signed delivery into protected
`dev` and an allowlisted owner's release-button request. The evaluation command then publishes the
four downloads plus
`keiko-portable-evaluation-manifest.json` at `v<version>` with the Latest badge only for the approved `latest` channel. Its body is
exactly the version's `CHANGELOG.md` entry at the built commit. The entry must include the line below for a stable
evaluation build. The [first-launch guide](portable-launch-setup-guide.md) gives the setup steps.

```markdown
- This unsigned evaluation build requires first-launch approval on macOS and may show a SmartScreen warning on Windows.
```

Evaluation beta bodies include the built commit's changelog entry alongside their signing status,
setup instructions and asset checksums. The supersession edit adds a pointer to a previous beta's
existing body. The separate `npm-folder-<version>` transport lists its own component archives.

Stable npm publication happens only after the supplied bundle has been validated, uploaded, signed,
and re-downloaded over the same unauthenticated URL a customer uses. A broken or unevidenced
portable asset set therefore cannot produce a stable package release.

The portable assets manifest is a content-free operator input:

```json
{
  "schemaVersion": 1,
  "artifacts": [
    {
      "platformTarget": "windows-x64",
      "archivePath": "artifacts/windows-x64/keiko-windows-x64.zip",
      "manifestPath": "artifacts/windows-x64/manifest/portable-manifest.json",
      "setupPath": "artifacts/windows-x64/keiko-windows-x64-setup.exe",
      "setupSha256": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
      "setupSizeBytes": 48234496
    },
    {
      "platformTarget": "macos-arm64",
      "archivePath": "artifacts/macos-arm64/keiko-macos-arm64.zip",
      "manifestPath": "artifacts/macos-arm64/manifest/portable-manifest.json"
    },
    {
      "platformTarget": "macos-x64",
      "archivePath": "artifacts/macos-x64/keiko-macos-x64.zip",
      "manifestPath": "artifacts/macos-x64/manifest/portable-manifest.json"
    }
  ]
}
```

The publisher requires exactly those four platform targets. For each target it validates the
release-trust-required portable manifest, archive name, archive size, SHA-256 digest,
manifest/evidence file containment, checksums binding, honest native-verification state, and optional
`sidecarRuntimes[]` through the portable manifest contract. Archive, manifest, and evidence paths
must resolve to regular non-symlink files under the target's portable stage root. After the GitHub
Release exists, it uploads the four archives plus target-prefixed manifest/checksum/SBOM/license/
provenance/signing evidence assets with `gh release upload --clobber`, verifies GitHub reports
non-zero asset ids and HTTPS `browser_download_url` values, and performs unauthenticated full-byte
digest checks for every uploaded portable asset. Generated archives and evidence remain
release artifacts; they are not committed to Git.

The Windows entry also requires `setupPath`, `setupSha256`, and `setupSizeBytes` from the generated
reviewed release bundle. The digest and size values above illustrate the required JSON shape; an
operator must use the values emitted for the exact setup companion bytes rather than copying the
example values. Before upload, the publisher also verifies the setup companion's GitHub build-
provenance attestation against this repository, the portable-assets workflow, and the exact source
commit. It then binds the uploaded setup asset's GitHub identity, digest, and size into the
published Windows manifest. Changing both the local setup bytes and their bundle metadata therefore
cannot substitute an unqualified executable at the final publish boundary.

Optional coding sidecar runtime payloads are release inputs, not customer-installed tools.
`scripts/stage-portable-runtime.mjs` may receive controlled local sidecar specs through
`--sidecar-runtime-spec`; those specs can name a local `sourceRoot`, but only contained relative
payload paths, digests, size, license/SBOM evidence, immutable upstream and raw protocol-schema
provenance, adapter compatibility, release approval, platform target, and signing/notarization
status are written to portable manifests/evidence. A sidecar refresh requires a Keiko release
decision and regenerated Windows x64, macOS arm64, and macOS x64 artifacts. It must not be
implemented as a customer-side download during install, first run, app launch, or update, or as a
global install, self-update, or independently promoted sidecar. Whole-product crash-safe promotion
is the only promotion path and preserves the current complete install on failure.
Sidecar execution authority is owned by the Coding Workbench runtime manager under ADR-0124: the
manager launches only manifest-verified sidecar payloads from the attested managed install root.

The schema-v2 OpenCode approval binds version `2.6.7` to commit
`e78283a2217c8c7501c5b45a4687ab1781f8e8c2` and HTTP/SSE compatibility to the raw bytes of
`packages/protocol/openapi.json` at that commit (SHA-256
`f0d02ab75d577579af5a3311ca7770df27b24939174509d291845501af306856`). Reformatted JSON does not
satisfy this provenance. Codex is not an approved payload or support claim: pending redistribution
or subscription-auth approval yields `redistribution-unapproved`, with no global-install fallback.

### Keiko 1.14.0 on next

The primary entry for this package and version in `release-impact.catalog.json` declares
`"publicationChannel": "next"`. A release for everyone declares `"latest"`. The checked-out
version and its one reviewed decision determine npm and GitHub visibility. The owner button has
no channel input. An absent, duplicate or contradictory choice stops publication. The CLI's
`--tag` must agree.

The catalog's historical `distTag` stays `latest` on all stable entries. It describes the update
contract that already installed clients can read. A stable row with another value would keep
1.13.0 from reading the catalog when the owner promotes 1.14.0. Both channels require the qualified
package, attestations, trusted publishing with provenance, owner request, signed delivery handoff,
checks and complete public download set. A release to next is a public stable release with the Latest
badge off. An exact install, a range, or a direct download can select those bytes. The channels
control default installs and update offers. Customers who require only approved builds should pin versions.

The 1.14.0 upgrade requires a stopped backup before its first start. The primary row disables
one-click installation and tells the person how to prepare. After promotion a client on an older
version can see 1.14.0 and follow the manual procedure.

#### Cut, verify and test

1. Merge the reviewed build changes first. Obtain the release owner's actual catalog review
   and record it on the 1.14.0 primary row. The approval reference must identify that review.
   In the release PR run `npm run release:plan -- --tag next`. Verify signed Mac evidence,
   the release-specific checks and the exact tree on the completed PR. Only the normal
   authorized integrator may admit it through native auto-merge after all checks and discussions.
2. On the approved `dev` push, CI and Release candidate run automatically. The candidate App
   points `v1.14.0` at that unpublished commit. The tag starts npm qualification and the independent
   portable build. Confirm `gh run list --workflow release-candidate.yml --branch dev` and
   `gh api repos/oscharko-dev/Keiko/git/ref/tags/v1.14.0 --jq .object.sha` against the merged
   commit. A pending catalog makes the candidate ineligible.
3. Before dispatch record both Latest pointers and the old next tag. Expect npm latest 1.13.0,
   GitHub Latest v1.13.0 and next 0.3.3 on the first cut. Between tagging and publication the
   alignment check will fail because the candidate has no public package and release yet.

```sh
npm view @oscharko-dev/keiko dist-tags --json --prefer-online --registry=https://registry.npmjs.org/
gh api repos/oscharko-dev/Keiko/releases/latest --jq .tag_name
```

4. Before another merge, the allowlisted human owner runs `npm run release` once from this
   repository. Confirm the request on the approved SHA. Release advance dispatches Release on the
   tag after authorization, qualification and required checks. In the protected job the draft is
   reserved first, npm receives the qualified root on next with provenance, then the job finishes
   the verified downloads and publishes the draft with `--latest=false`. Check
   `gh run list --workflow release.yml --branch v1.14.0`. Use the recovery section below for an
   interrupted job. Trusted publishing does not grant manual tag repair.
5. After delivery repeat both pointer reads and verify the public release from a full tag checkout.

```sh
gh release view v1.14.0 --repo oscharko-dev/Keiko --json tagName,isDraft,isPrerelease,assets
npm view @oscharko-dev/keiko@1.14.0 dist.integrity dist.attestations --json --registry=https://registry.npmjs.org/
npm run check:release-alignment
```

After delivery expect npm latest 1.13.0, GitHub Latest v1.13.0 and next 1.14.0. Confirm the
v1.14.0 release is public and stable. Verify the provenance against the publish run, SHA and
approved digest. Record the archive and setup digests, the release id, the integrity of the
qualified root and the exact two predecessor pointers. After a maintenance cut, substitute the
currently verified patch for 1.13.0. Verify an exact install from each customer gateway.

#### Owner promotion of the existing bytes

Stop concurrent releases. Review the tester's receipts, rerun the reads above and record the owner
decision in the release record. Then an allowlisted owner runs the promotion workflow on `dev`, once
per promotion, with the version that is on npm `next`:

```sh
gh workflow run promote-latest.yml --repo oscharko-dev/Keiko --ref dev -f version=1.14.0
```

The job refuses before its first write unless the version is npm `next`, neither Latest would move
backwards, the GitHub release is public with its downloads, and the registry's provenance names those
package bytes, `release.yml`, the tag and the tagged commit. It then moves npm `latest`, makes the
release GitHub Latest, removes "(Next)" from its title and reads both back. It publishes nothing and
holds no secret. A second run does only what is left. Run it before the next publication: a release
on `next` while `latest` still trails two versions turns the release run's alignment check red.

npm must trust the workflow for dist-tags, set once on npmjs.com (package settings, Trusted
Publisher, a second configuration): GitHub Actions, `oscharko-dev` / `Keiko`, workflow filename
`promote-latest.yml`, environment `release-tagging`, allowed action **Allow npm dist-tag** only. The
publishing configuration for `release.yml` stays as it is.

**Fallback by hand**, only when the workflow cannot run. Compare the exact version's
`dist.integrity`, provenance, release id, tag commit, asset digests and required checks with the
release run. The two Latest surfaces must agree on the same older version. Refuse a downgrade or an
incomplete handoff. Only an authorized package maintainer acting on the owner decision, using their
own interactive npm session and completing npm's second factor, may change the tag. Use the public
registry, never a customer's proxy. The owner performs the GitHub step. Both steps reuse the
published bytes.

```sh
npm whoami --registry=https://registry.npmjs.org/
npm dist-tag add @oscharko-dev/keiko@1.14.0 latest --registry=https://registry.npmjs.org/
npm view @oscharko-dev/keiko dist-tags --json --prefer-online --registry=https://registry.npmjs.org/
gh release edit v1.14.0 --repo oscharko-dev/Keiko --latest
gh api repos/oscharko-dev/Keiko/releases/latest --jq .tag_name
```

If a 1.13.x maintenance deployment was made after v1.14.0, first bring the reviewed
integration checkout back to the promoted version or its permitted successor. Confirm that
the existing v1.14.0 deployment succeeded on the exact tag SHA. After both pointer changes,
the authorized owner records the promotion of that verified deployment. Use the existing
deployment environment and its required checks. Keep the returned id and the original run URL.
If review or environment protection blocks the request, stop and complete the required review.

```sh
repo=$(gh repo view --json nameWithOwner -q .nameWithOwner)
gh api "repos/$repo/deployments?environment=npm-publish&per_page=1" --jq '.[0] | {ref,sha}'
# Only when the newest deployment still names the intervening verified maintenance release
id=$(gh api --method POST "repos/$repo/deployments" -f ref=v1.14.0 -f environment=npm-publish -F auto_merge=false -f description='Owner promotion of verified v1.14.0' --jq '.id')
gh api "repos/$repo/deployments/$id" --jq '{ref,sha,environment}'
# Compare with the receipts and verify the two public pointers and unchanged bytes again.
gh api --method POST "repos/$repo/deployments/$id/statuses" -f state=success -f description='Existing verified version promoted by owner'
npm run check:release-alignment
```

Verify alignment on the confirmed checkout after promotion even if no maintenance release intervened.
Leave next on 1.14.0. Both npm pointers should now show 1.14.0 and GitHub Latest must show
v1.14.0. Verify the same integrity, attestation and asset ids. The writes are separate. If
one fails, freeze further publication, inspect both endpoints and finish only the outstanding
verified operation. An existing 1.14.0 install stays current. A 1.13.x install can now offer the upgrade.

#### A patch during the test

Keep integration and the release button on `dev`. Obtain owner authorization to temporarily
service the previous line. Prepare a normal full-check PR against dev from the 1.13.0 product tree,
with the reviewed delivery tooling, an isolated reviewed patch and the cut to 1.13.1. Use the
previous line's complete append-only catalog plus the newly approved 1.13.1 row with
`publicationChannel: "latest"`. Exclude 1.14 features and future catalog rows. The prebuild planner
reads both PR SHAs and requires ordinary full attestation for this specific transition. Preserve
the earlier version's rollout and support history. Qualify, review, merge and press Release through
the same procedure. Confirm the npm next pointer and public v1.14.0 assets separately. Both Latest
pointers must now name 1.13.1. Return through a reviewed PR that restores all published records
verbatim, includes the fix, and cuts a fresh successor when bytes change. Never reuse v1.14.0.

## Automated portable asset staging

The `Portable assets` workflow (`.github/workflows/portable-assets.yml`) automates the
build-and-test half of the portable release path. On every `v*` tag push (and on manual dispatch)
it does the following. A tag push whose release pull request built the files of the identical tree takes
those files after verifying their attestation, in place of steps 2 to 4 (ADR-0178 D10).

1. Judges `npm run check:portable-approvals` and `npm run check:release-required-workflows` once
   per event (#4810) in its `release-inputs` job: a `v*` tag judges both, a manual dispatch
   `check:portable-approvals` only, and a dev push neither, because Core quality judged that
   pull-request-proven tree.
2. Downloads and digest-verifies the approved coding sidecar payloads with
   `npm run portable:prepare-sidecars` on each native target runner.
3. Stages the three released portable targets from those approvals with
   `scripts/run-portable-assets-stage.mjs` (Windows x64 on Windows and both macOS targets on native
   runners, with each native launcher compiled in place; `linux-x64` is no longer released, #4851). The Windows
   payload also carries the patched step Node.js `runtime/step-node/node.exe` (#4492): the stage
   downloads the reviewed `win32-x64` runtime package of the newest catalog release for the approved
   OpenCode from its transport prerelease `coding-runtime-<version>` (public, unauthenticated, no
   token), verifies it against `docs/release/coding-runtime-npm-packages.json`, extracts that one
   file and verifies it against `npmLaneRuntimeApprovals.ts`. That release must therefore be
   published before a Windows payload can be staged; for an offline build pass the same tarball with
   `--step-node-package <path>` to `run-portable-assets-stage.mjs`. Manual dispatch
   can smoke the same targets but cannot reach assembly or publication.
4. Runs the real launch/setup, USearch, ripgrep, and secure-read smoke on each native target. The
   ripgrep smoke starts the staged `runtime/native/rg` (`rg.exe` on Windows) outside `PATH` and the
   user's configuration and makes it find text in a fixture tree. Linux binds an
   OIDC-attested qualification receipt and reruns the namespace-gateway proof on a fresh runner
   without token authority. The Windows job builds `keiko-windows-x64-setup.exe` from the finalized
   ZIP and verifies its embedded script and ZIP digest. No Apple or Microsoft signing service is
   required or contacted.
5. Validates each complete staged tree, then assembles a compact exact-four,
   digest-cross-checked `portable-release-assets` bundle (with `portable-assets.json`) containing
   only the archives, setup companion, manifests, and publish-required evidence. Expanded payload
   trees and the downloaded `portable-stage-*` inputs stay outside the handoff artifact. GitHub
   attestations are supplementary provenance; the publisher later adds mandatory Keiko release
   trust.

Every `dev` push builds and smokes Windows x64 and runs its secure-read harness. The run
summary states that macOS was **not measured on this commit**. The project Mac supplies the
reviewed proofs described below. Keep the two measurements distinct.

At 01:37 UTC the default branch `dev` runs the same native stage and smoke commands on
Windows, Apple silicon and Intel. Find the scheduled **Portable assets** run for the commit in
Actions. Open that attempt and read **Report nightly portable Mac measurements** in the
Infrastructure failure re-run workflow. Use the source run's SHA and attempt number. The
Linux report lists the two architectures and their results. The observer may itself start
on a later default-branch commit.

A missing Mac is **not measured** and fails the report. An actual staging or smoke failure
fails the build. The schedule never re-runs a measurement automatically. A missing approved
release-impact catalog entry for the current version and platform is a build error.

The shared [release planner](../adr/ADR-0177-rehearse-the-stable-release-on-every-dev-push.md) decides
whether this nightly run may assemble a complete rehearsal. Only `dev-rehearsal` can do that.
Its bundle is uploaded as `portable-rehearsal-assets`, which the publisher refuses. Release pull
requests and stable tags retain all three targets and the required provenance. Each push, schedule,
tag and manual run has an independent concurrency group.

Version approval is a pull request: [`portable-runtime-approvals.json`](../../portable-runtime-approvals.json)
pins the Node.js runtime version and each coding sidecar's immutable upstream commit, raw protocol
schema, archive, executable-tree, license, redistribution, and subscription-auth evidence.
`npm run portable:approve-runtimes -- --node-version <v> --opencode-version <v>` may regenerate
mechanical archive inputs, but it cannot independently approve new OpenCode protocol provenance or
Codex redistribution. Reviewing and merging the complete approval diff is the release approval act.
The staging pipeline never downloads unpinned or `latest` inputs.

Publishing remains a human decision. Secret-free `workflow_dispatch`, prerelease, development, and
pull-request staging never selects `portable-release-signing`, requests Azure OIDC, or receives Apple
secrets; those artifacts intentionally remain staging/non-production, do not emit the canonical
`portable-release-assets` bundle, and cannot be promoted. The `dev` release rehearsal builds the
stable lanes but cannot be promoted either: it signs only under its own identity and never emits
the canonical bundle. Production signing is restricted to
protected native-runner jobs triggered by a reviewed stable tag, with separate event, tag-shape,
exact `v<package.json.version>`, digest, and signing-identity guards. Only their
`verified-production` outputs may enter the reviewed-candidate bundle. The Ubuntu assembler
validates those outputs but cannot generate or upgrade signing-verification booleans. `release.yml`
requires a successful independent `Portable assets` run on the exact tag and commit to
promote the draft. `release-advance.yml` dispatches the npm publish with the workflow token after an allowlisted
owner requested the commit with the release button, and `authorize` accepts the resulting
`github-actions[bot]` dispatch only because that owner's request run exists for exactly this commit.

## Moving the version

`npm run set-version -- <version>` moves the product version everywhere it lives mechanically: the
root and every workspace `package.json`, every dependency pin one workspace package holds on
another, the exported `KEIKO_*_VERSION` constants, the lockfile through
`npm install --package-lock-only --ignore-scripts`, and the support registry history: every stable release tag from
1.1.9 up to the new version is captured, so `keiko support analyze` keeps validating reports and
incidents from each older supported release (it needs the release tags locally). It then runs
`npm run fix:generated`, which regenerates every value derived from the tree, among them the support
code inventory of the same releases, so a report from the previous release keeps its server frames
after the update, and runs the freshness checks (see `docs/qa/generated-values.md`). It ends by
running `check:version-consistency`, which also
refuses a lockfile entry or pin left behind: the 1.0.0 cut was written by hand and left
`package-lock.json`'s 26 workspace entries at 0.3.17 while every manifest said 1.0.0. The
release-impact catalog entries, README, `docs/PUBLIC_API_SURFACE.md` and regenerated evidence
remain reviewed work. `set-version` does not replace historical version references or update the
independently published optional coding-runtime packages. Their pinned versions change only when
those runtimes change.

### Preparing an optional npm coding-runtime update

The product publisher is root-only. It does not publish
`@oscharko-dev/keiko-coding-runtime-darwin-arm64`, `-darwin-x64` or `-win32-x64`, and the portable asset build
does not publish them either. They have their own publisher, `coding-runtime-publish.yml`, below.
Keep the root manifest and lockfile on the existing public runtime versions until the replacement
packages of every target have been published and verified.

The required Windows job runs one Workbench journey with the runtime package the manifest selects.
While that package still carries the previous OpenCode, which this build refuses, the job takes the
reviewed `win32-x64` package of the approved OpenCode from its transport prerelease
`coding-runtime-<version>` instead and verifies its size, SHA-256 and integrity against
`docs/release/coding-runtime-npm-packages.json`
(`scripts/testing/qualify-opencode-windows-candidate.mjs`). A change that moves the approved
OpenCode can therefore merge only once that prerelease holds the reviewed tarball. A missing or
differing tarball fails the job; nothing is published to npm by this step.

The job needs only the `win32-x64` tarball, but the prerelease is immutable once published: create it
with the tarball and receipt of **every** target of the version, as "Attach the bytes" below
describes. When it has to exist before the change is merged, run that section's `--verify-only`
pre-flight from a built checkout of the change's head, because `dev` does not hold the new pins yet.

Use `scripts/build-coding-runtime-npm-package.mjs` to build the approved payload, native helper and
the pinned ripgrep (#3897, #4064) into an empty absolute package directory. The build provisions the
TARGET's ripgrep release through `provision-ripgrep` if `.ripgrep/` lacks it (a build-time download of
the one digest-verified upstream archive, like the OpenCode archive; one Mac builds both
architectures) and stages it through the portable `stageRipgrepTool`. Installed Keiko verifies
`runtime/native/rg` against the digest compiled into its own `ripgrepRuntime.ts` at every run launch;
a package without it still activates and only degrades search. After the usual workspace build, its `--pack` mode
checks an existing candidate against the server's compiled npm-lane approvals and the canonical
helper source-tree digest, produces a real `npm pack --ignore-scripts` tarball, and writes a
separate `receipt.json`. It checks the package name, version, architecture, nine-file inventory (the
original six plus the pinned ripgrep executable, its MIT text and its component SBOM; ten on
Windows, which adds `runtime/native/keiko-runtime-supervisor.exe`), executable permissions (macOS
only: a Windows package carries none), helper, supervisor, OpenCode and ripgrep bytes, licenses and
SBOMs before sealing the artifacts. A package signed for a newer OpenCode release (#4679,
[opencode-upgrade.md](../coding-runtime/opencode-upgrade.md)) carries
`runtime/opencode-runtime-approval.json` as its one extra file; `--pack` and `--verify` then run
the shipping build's own admission (`judgeNpmLaneRuntimePackage`) on it, take the OpenCode identity
from the signed approval that held, keep every helper pin compiled, and record the signing key as
`signedApproval.keyId` in the receipt. An approval that does not hold refuses the candidate.
It verifies the actual archive's ordinary-file inventory, permissions and bounded file bodies
without extracting files into the filesystem. Changing both a tarball and its receipt's integrity
cannot authorize unapproved bytes. The artifact directory must be empty; prepared candidates are
never overwritten.

For example, prepare and independently recheck each private 1.1.4 candidate:

```sh
node scripts/build-coding-runtime-npm-package.mjs macos-arm64 1.1.4 /tmp/keiko-runtime-1.1.4/macos-arm64
node scripts/build-coding-runtime-npm-package.mjs --pack macos-arm64 1.1.4 /tmp/keiko-runtime-1.1.4/macos-arm64 /tmp/keiko-runtime-1.1.4/artifacts-arm64
node scripts/build-coding-runtime-npm-package.mjs --verify macos-arm64 1.1.4 /tmp/keiko-runtime-1.1.4/macos-arm64 /tmp/keiko-runtime-1.1.4/artifacts-arm64
node scripts/build-coding-runtime-npm-package.mjs macos-x64 1.1.4 /tmp/keiko-runtime-1.1.4/macos-x64
node scripts/build-coding-runtime-npm-package.mjs --pack macos-x64 1.1.4 /tmp/keiko-runtime-1.1.4/macos-x64 /tmp/keiko-runtime-1.1.4/artifacts-x64
node scripts/build-coding-runtime-npm-package.mjs --verify macos-x64 1.1.4 /tmp/keiko-runtime-1.1.4/macos-x64 /tmp/keiko-runtime-1.1.4/artifacts-x64
```

The Windows package (#4068, owner decision 2026-11-09) is built on a Windows host with MSVC. Both
native executables are linked with `/Brepro`, so identical sources reproduce the bytes pinned in
`npmLaneRuntimeApprovals.ts`; the supervisor is pinned to the source tree of
`native/runtime-supervisor/windows` as the helper is to its own. A Windows npm installation needs no
separate step and no administrator: each run is confined by the pipe-relayed AppContainer of
ADR-0043 D21, which the supervisor sets up for the signed-in user alone. Until the package is
published, a Windows npm installation reports `npm-runtime-package-missing`.

**One set of Windows native bytes (owner decision 2026-11-17, "Ja, umstellen").** The npm package
carries exactly the Windows helper and supervisor of the portable release. The secure-read helper
`8699612e…` (128,512 bytes) is the helper the 1.5.4 release build shipped at `d88ac1cb8…` (runner
image `windows-2025-vs2026` 20261116, `/Brepro`). The supervisor was first built by the
`relay-confinement` job of `windows-gateway-confinement.yml` (#4068); its step mode (#4496) changed
its source, and so did its profile sweep and session check (#4495) and the step that ends with its
root (#4496): the pin `88dfffdc…` (255,488 bytes, source tree `02e4e49b…`) is the byte set the
`relay-confinement` job compiled at `75d78002a` (run 45790698055) and again, byte for byte, at
`a8a47112a` (run 45773380160). A Windows runtime package that
carries it must be published before an npm installation can use it. `npmLaneRuntimeApprovals.ts`
pins the npm lane and the desktop package to those bytes, and `npmLaneRuntimeApprovals.test.ts`
fails when the npm and portable Windows pins diverge.

**A runner image update can change the bytes; the release build now stops instead (#4068).** The
earlier pin `65cc98c3…` (129,024 bytes, built at `1906b6a5f28a…` on image 20261103) matched every
release up to 1.5.3. The 1.5.4 build compiled the unchanged helper source on image 20261116 into
`8699612e…`, the server still pinned `65cc98c3…`, and every Windows installation of 1.5.4 refused
to start a Coding run (`gateway-service-unqualified`) while every gate stayed green. Since then
`scripts/stage-portable-runtime.mjs` compares both built Windows helpers with
`WINDOWS_PORTABLE_RUNTIME_APPROVAL` and stops the stage on a difference, naming the built and the
pinned digest. When that happens, the change that pins the new bytes also builds a new Windows
runtime package from them (below), so both install kinds keep one set of bytes.

Why: a from-source build with Visual Studio 2022 BuildTools 17.14 (MSVC 14.44) reproduces neither
release binary (it gives helper `1318171b…`, the former npm pin, and supervisor `3277f6da…`,
235,008 bytes), and the former pins mixed a 14.44 helper with a 14.51 supervisor, so no single
compiler could produce a candidate. A build host therefore needs the release runner image's
toolchain to reproduce both from source. Without it, build the package directory as usual and replace
`runtime/native/keiko-secure-workspace-read.exe` and `runtime/native/keiko-runtime-supervisor.exe`
with the bytes of a release archive whose checksum matches its `windows-x64-SHA256SUMS.txt`; `--pack`
and `--verify` then check them against the pins. Such a 1.1.5 candidate passed `--pack` and
`--verify` on 2026-11-17 (10 files; tarball SHA-256 `3f74a03a…`); it was never attached to a
release.

**The Windows package is published: 1.1.6 for Keiko 1.5.4 (2026-11-20) and 1.1.7, which Keiko 1.5.5 declares.** The transport
prerelease `coding-runtime-1.1.5` was published with the two macOS tarballs only, and a published
release is immutable, so no Windows tarball can be added to it. The Windows package was first
reviewed as 1.1.6 with its own transport prerelease `coding-runtime-1.1.6`; that package carries the
secure-read helper `65cc98c3…`, the bytes Keiko 1.5.4 approves. It was published to npm on
2026-11-20 for 1.5.4, whose manifest names no Windows runtime package: a Windows npm installation of
1.5.4 gets its Coding Workbench with `npm install @oscharko-dev/keiko-coding-runtime-win32-x64@1.1.6`
beside Keiko. From 1.5.5 on the server approves the
bytes a release ships (see above) and refuses 1.1.6. The Windows package for 1.5.5 therefore takes
1.1.7, with its own transport prerelease `coding-runtime-1.1.7`; it carries the same OpenCode 2.2.5
and the same native bytes as the 1.5.5 portable release. The two macOS packages stay at 1.1.5: the
root manifest pins each runtime package on its own, and `selectedCodingRuntimeFailures` checks each
pin against its own reviewed entry. Because `coding-runtime-1.1.6` and `coding-runtime-1.1.7` are
immutable Windows-only transports, neither version can ever carry a macOS package, and the next
runtime version for every target is 1.1.8 or higher. Keiko 1.5.5 declares
`@oscharko-dev/keiko-coding-runtime-win32-x64` 1.1.7 in the root `optionalDependencies` beside the
two darwin packages, so a Windows npm installation gets its runtime like a macOS one (#4068).

**1.1.8 carries OpenCode 2.4.1 for every target (#4491).** All three packages were published to
npm on 2026-11-26 from the transport prerelease `coding-runtime-1.1.8`. Each npm `dist.integrity`
equals the SHA-512 of the reviewed tarball pinned in `docs/release/coding-runtime-npm-packages.json`.
The root `optionalDependencies` declare 1.1.8 for `darwin-arm64`, `darwin-x64` and `win32-x64`, so
the macOS packages leave 1.1.5 and the Windows package leaves 1.1.7 in the same change.

**1.1.9 carries OpenCode 2.4.2 for every target (#4546, #4492, #4496).** Besides the upgrade, the
Windows package carries the supervisor whose step ends with its root (`88dfffdc…`, the
`relay-confinement` build) and the patched step Node.js `runtime/step-node/node.exe` (`761112ae…`,
`windows-step-node.yml` run 45788444328), both checked against `npmLaneRuntimeApprovals.ts` before
they are staged. The reviewed tarballs are pinned in `docs/release/coding-runtime-npm-packages.json`;
two independent builds of each target on a macOS host (Node.js 26.13.1, npm 11.20.0) produced the
same tarballs and byte-identical receipts on 2026-11-26. All three were published to npm on
2026-11-26 from the transport prerelease `coding-runtime-1.1.9`, each npm `dist.integrity` equal to
the SHA-512 of its pinned tarball. The root `optionalDependencies` declare 1.1.9 for
`darwin-arm64`, `darwin-x64` and `win32-x64` from Keiko 1.5.9 on.

**1.1.10 carries OpenCode 2.5.1 for every target (#4698, #4679).** Besides the upgrade, the
Windows package carries the resource-bounded relay supervisor from #4688 (`b5a1fc8c…`, 257,024
bytes, CI run 49164660964), replacing the 1.1.9 supervisor `88dfffdc…`; the helper (`8699612e…`)
and the step Node.js (`761112ae…`) are unchanged from 1.1.9, and every native file is checked
against `npmLaneRuntimeApprovals.ts` before it is staged. Each pinned entry in
`docs/release/coding-runtime-npm-packages.json` records the `compiledPinSha256` taken from the
builder's `--pack` output, so the register names the compiled runtime pin it was qualified under.
Two independent builds of each target on a macOS host (Node.js 26.13.1, npm 11.20.0) produced the
same tarballs and byte-identical receipts on 2026-12-15, and `--verify` passed on each. The immutable
`coding-runtime-1.1.10` prerelease preserves those artifacts. Version 1.1.11 supersedes it for npm
publication after #4698.

**1.1.11 carries OpenCode 2.5.1 for every target (#4698).** The Windows package carries the
supervisor that requires host admission for verification steps (`aea85853…`, 258,048 bytes).
The `relay-confinement` job built it from `27cc4f19f` in CI run 49596134207, artifact 16906092916.
The secure-read helper, patched step Node.js, ripgrep and both macOS runtime payloads retain their
approved bytes. Two independent candidate preparations produced byte-identical tarballs and receipts
for every target. The release owner published 1.1.11 from `dev` on 2026-12-16. Run
[49697976594](https://github.com/oscharko-dev/Keiko/actions/runs/49697976594) verified and published
all three packages. #4707 selects them together in the root `optionalDependencies` and lockfile.
The product release still requires fresh native installs and successful runtime admission on both
macOS targets and Windows x64.

For the historical trusted publication, the allowlisted release owner ran:

```sh
gh workflow run coding-runtime-publish.yml --repo oscharko-dev/Keiko --ref dev -f version=1.1.11
```

The command superseded the 1.1.10 publication handoff in #4698. The npm `dist.integrity` values for
all three targets match the release register. The 1.1.11 qualification invocation for the
OpenCode 2.5.1 candidate used its exact Git ref in `CANDIDATE_REF`.

```sh
gh workflow run coding-workbench-customer-shape.yml --repo oscharko-dev/Keiko \
  --ref "$CANDIDATE_REF" -f npm_runtime_candidate=1.1.11
```

The workflow sets the candidate pins and resolves its lockfile in a temporary checkout. Each native
runner (macOS arm64, Intel macOS and Windows x64) packs the unpublished root, installs it with npm
against the public registry, and requires the verified npm runtime to admit and complete a synthetic
Coding Workbench run. Download the three receipts once the qualification run finishes successfully.

```sh
gh run download "$QUALIFICATION_RUN_ID" --repo oscharko-dev/Keiko \
  --pattern 'npm-runtime-qualification-*'
```

Record the run with the three target receipts in #4707. Each receipt names the candidate commit,
manifest and lockfile digests, the packed root digest, the target, and that target's exact selected
package identity, registry integrity, and successful admission. The tagged product publish workflow
independently requires the same native matrix on the exact release checkout before the publish job
can access release credentials.

For OpenCode 2.6.7, the manifest selects runtime package 1.1.12 for all three targets. Repeat native
qualification on the exact release candidate ref with `-f npm_runtime_candidate=1.1.12`, so the
receipts name these packages and the integrity the registry records for them.

### Reproducing the Windows runtime helpers

| Runner image     | Visual Studio build | MSVC toolset folder | Compiler        | Linker          | Windows SDK    |
| ---------------- | ------------------- | ------------------- | --------------- | --------------- | -------------- |
| `20261207.335.1` | `18.12.12412.261`   | `14.52.37025`       | `19.52.37029.0` | `14.52.37029.0` | `10.0.26100.0` |
| `20261213.340.1` | `18.13.12503.80`    | `14.52.37025`       | `19.52.37032.0` | `14.52.37032.0` | `10.0.26100.0` |

The compiler and linker versions come from the checksummed Microsoft tool payloads for each fixed
Visual Studio release. The runner inventories record the SDK and IDE versions. The last green
Portable assets run checked the current secure-read pin and the supervisor pin then in force. The
current supervisor pin comes from the Windows confinement run for `27cc4f19f` on the same runner
image. [Green portable run](https://github.com/oscharko-dev/Keiko/actions/runs/49494656393/job/152369731336)
[Approved supervisor build](https://github.com/oscharko-dev/Keiko/actions/runs/49596134207/job/152726551710)
[Green runner inventory](https://github.com/actions/runner-images/blob/win25-vs2026/20261207.335/images/windows/Windows2025-VS2026-Readme.md)
[Fixed 18.12.1 channel](https://aka.ms/vs/18/stable/1eb1d4b3723574ad_-558830371/channel)
[Fixed 18.13.0 channel](https://aka.ms/vs/18/stable/1c88b9217df60755_762474685/channel)

The failing run's unpinned compiler selection built secure-read `2e748551…` and the supervisor
`e11480aa…`. The pins are `8699612e…` and `aea85853…`. MSVC servicing can replace the
compiler and linker inside the same toolset directory. `/Brepro` makes repeated builds from
the same inputs reproducible, so the build also checks the actual compiler and linker builds.
[Failing portable run](https://github.com/oscharko-dev/Keiko/actions/runs/49658944545/job/152952260818#step:14:1)
[Failing runner inventory](https://github.com/actions/runner-images/blob/win25-vs2026/20261213.340/images/windows/Windows2025-VS2026-Readme.md)

`scripts/install-windows-runtime-toolchain.ps1` uses the pinned Visual Studio Build Tools 18.12.1
bootstrapper when the approved installation is absent. It checks Microsoft's Authenticode signature
and the bootstrapper digest before a side-by-side installation. Both helper builders resolve that
installation through `scripts/lib/windows-msvc.mjs`, which requests x64, the exact toolset and SDK
and verifies the compiler and linker before compiling. An active Developer Command Prompt does not
replace that resolution: its toolset can differ from the approved one and then builds other bytes.
Portable staging still compares both
unsigned helpers with the existing server pins. [Microsoft release history](https://learn.microsoft.com/en-us/visualstudio/releases/2026/release-history)
[MSVC command-line toolchain selection](https://learn.microsoft.com/en-us/cpp/build/building-on-the-command-line?view=msvc-170)

The Windows native quality check selects MSBuild from the same pinned Visual Studio version. The
18.12.1 Build Tools installation includes the reviewed Roslyn compiler distribution by default.
The Authenticode verifier check validates that distribution and the .NET Framework 4.8.1 references,
then regenerates the committed assembly twice. The restricted-token loader test uses the same
verified compiler and references. [Reviewed Roslyn build](https://github.com/oscharko-dev/Keiko/actions/jobs/135186129481)

The Windows native toolchain workflow runs the two shipping builders and checks their byte digests
and source identity on pull requests that touch those inputs and once a day on `dev`. A toolchain
installation, version or hash failure stops that run. Use the existing Portable assets workflow on
the same head to verify the staged Windows artifact.

_Reproducing the pinned bytes._ The reviewed 1.1.7 candidate has 10 files, every file mode 0644
(`--pack` fixes the modes of a `windows-x64` package by target, so a POSIX host cannot change the
tarball), and the tarball SHA-256 `2c322007c9693ed6e198b0337f71b4a37adb3d845a7cb275f892f825fbcb401f`
(123,467,464 bytes). The two MSVC-built executables are not rebuilt outside the release workflow's
runner image; `--prebuilt-native-dir` names a directory holding `keiko-secure-workspace-read.exe`
and `keiko-runtime-supervisor.exe` from the release archive. The builder checks each against the digest
and size pinned in `npmLaneRuntimeApprovals.ts` before anything is staged and stops on any
mismatch; OpenCode and ripgrep are staged from their own digest-verified archives on any host.
Use the historical checkout for the 1.1.7 candidate.
With Node.js 26.13.1 and npm 11.20.0, from a built checkout (`npm run build:packages`):

```sh
node scripts/build-coding-runtime-npm-package.mjs windows-x64 1.1.7 /abs/runtime-1.1.7/pkg --prebuilt-native-dir /abs/runtime-1.1.7/native
node scripts/build-coding-runtime-npm-package.mjs --pack windows-x64 1.1.7 /abs/runtime-1.1.7/pkg /abs/runtime-1.1.7/artifacts
node scripts/build-coding-runtime-npm-package.mjs --verify windows-x64 1.1.7 /abs/runtime-1.1.7/pkg /abs/runtime-1.1.7/artifacts
```

Checked on 2026-11-20 on a macOS host: with the two executables of the 1.5.4 release archive's
`runtime/native/` as `native/`, two independent runs of these commands produced the same tarball
(SHA-256 `2c322007…`) and byte-identical `receipt.json` files. The candidate tarball and its receipt
are kept, owner-held, in the owner's lab folder `keiko-standalone-lab/win-153/runtime-1.1.7/artifacts/`
until they are uploaded; if they are lost, the commands above regenerate them from the release's
executables.

_What the Windows evidence covers._ On a Windows test guest a plain npm installation of Keiko 1.5.3
with a 1.1.5-versioned candidate beside it activated the `npm-runtime-package` lane and completed
Workbench runs (a read-only run, and a reviewed edit in a managed worktree). That candidate is not
the pinned tarball: it carried the earlier secure-read helper and the service-brokered supervisor.
On 2026-11-19 the same guest ran Workbench runs as a standard user through the pipe relay of
ADR-0043 D21, with no service installed and nothing elevated, using the CI-built relay supervisor
and the then-current server build. The pinned 1.1.7 tarball itself has not yet been installed by
npm on Windows, and the guest is ARM64 and ran the x64 build under
emulation, so real x64 hardware is not covered.

For a later Windows package (here 1.2.0), prepare `C:\keiko-runtime-1.2.0\native` with
`keiko-secure-workspace-read.exe` and `keiko-runtime-supervisor.exe` from the matching release archive
and the patched `node.exe` from the approved Windows step Node.js artifact. Since 1.1.9 even a host
with MSVC needs the prebuilt step runtime. The builder checks the size and digest of each file
against `npmLaneRuntimeApprovals.ts` before staging. Run these commands in PowerShell.

```powershell
node scripts/build-coding-runtime-npm-package.mjs windows-x64 1.2.0 C:\keiko-runtime-1.2.0\windows-x64 --prebuilt-native-dir C:\keiko-runtime-1.2.0\native
node scripts/build-coding-runtime-npm-package.mjs --pack windows-x64 1.2.0 C:\keiko-runtime-1.2.0\windows-x64 C:\keiko-runtime-1.2.0\artifacts-windows
node scripts/build-coding-runtime-npm-package.mjs --verify windows-x64 1.2.0 C:\keiko-runtime-1.2.0\windows-x64 C:\keiko-runtime-1.2.0\artifacts-windows
```

The main package cannot declare a runtime package before its first version exists on the registry,
because the root lockfile must resolve it. A target that waits for its first publication carries
`firstPublication: "pending"` in `scripts/release-workspace-policy.mjs`, and the publish-manifest gate
omits it until the registry holds the package. `windows-x64` waited this way until its first
publication on 2026-11-20; no target is pending now, and the gate requires all three packages.

The first publication of a platform package is an owner-only step. This is how the Windows
package's first publication went (recorded as the procedure for a future target), in this order:

1. Build, `--pack` and `--verify` the `windows-x64` candidate at a runtime version whose transport
   prerelease does not exist yet (1.1.7 for OpenCode 2.2.5, see above), with the verified release
   binaries for that target. For Windows packages from 1.1.9 onward, supply the three verified files
   with `--prebuilt-native-dir` as in the PowerShell example above.
2. Add the `windows-x64` entry to `docs/release/coding-runtime-npm-packages.json` under that
   version through a reviewed change to `dev`. Then create the transport prerelease
   `coding-runtime-<version>` with the pre-flight of step 2 of "Publishing the npm coding-runtime
   packages" below. Both the release tag and the npm version number can never be reused.
3. Bootstrap, bind, publish. `npm trust` cannot bind a package that does not exist on the registry
   (`npm view @oscharko-dev/keiko-coding-runtime-win32-x64` answers `E404` until a first version
   exists; the darwin packages predate their binding), so the name is reserved once. This is an
   reviewed exception to "never from a workstation", limited to an empty placeholder that carries
   no runtime bytes: the package owner publishes `0.0.0-name-reservation` by hand from an
   authenticated workstation. Its files are `package.json` and `README.md` only:

   ```json
   {
     "name": "@oscharko-dev/keiko-coding-runtime-win32-x64",
     "version": "0.0.0-name-reservation",
     "description": "Name reservation; install a released version",
     "license": "Apache-2.0 AND MIT",
     "os": ["win32"],
     "cpu": ["x64"]
   }
   ```

   `README.md` holds one line, "Name reservation; install a released version." Then, from that
   directory:

   ```sh
   npm publish --access public --tag name-reservation
   ```

   Immediately before the dispatch, bind the trusted publisher (the full command; `--allow-publish`
   is required for a configuration created after 2026-09-03, which otherwise allows only
   `npm stage publish`):

   ```sh
   npm trust github @oscharko-dev/keiko-coding-runtime-win32-x64 --file coding-runtime-publish.yml --repo oscharko-dev/Keiko --env npm-runtime-publish --allow-publish
   ```

   A new binding must complete its first successful publish within two days; after that it expires
   and cannot be used or edited. If it expired: `npm trust list @oscharko-dev/keiko-coding-runtime-win32-x64`,
   `npm trust revoke @oscharko-dev/keiko-coding-runtime-win32-x64 --id <id>`, then bind again. Then
   run "Coding runtime packages" on `dev` with the version: the workflow publishes the version with
   provenance and `--tag latest`. The placeholder may hold `latest` until that publish moves the tag;
   it stays on the registry and is never selected, because the root pin is exact. Deprecate it
   afterwards:

   ```sh
   npm deprecate @oscharko-dev/keiko-coding-runtime-win32-x64@0.0.0-name-reservation "Name reservation; install a released version"
   ```

   Only the placeholder is published from a workstation; the 1.1.7 package itself carries
   provenance from the trusted-publishing workflow.

4. In one change (done for Windows on 2026-11-20): remove `firstPublication: "pending"`, add
   `"@oscharko-dev/keiko-coding-runtime-win32-x64": "<version>"` to the root
   `optionalDependencies` beside the two darwin packages, regenerate `package-lock.json` against
   the registry, and run `npm run check:version-consistency` and `npm run check:release-impact`.
   The same change revisits what turns false with it: `CODING_RUNTIME_BY_TARGET` in
   `scripts/build-standalone-npm-package.mjs` (otherwise the npm folder package keeps shipping the
   platform without the runtime), the statements in `AGENTS.md`,
   `docs/troubleshooting/coding-workbench-npm-installation-runtime.md` and
   `docs/coding-runtime/dev-lane.md`, the pending list pinned in
   `scripts/__tests__/check-publish-manifests.test.mjs`, and the wording of this guide.
5. On Windows, as a standard user: `npm install -g @oscharko-dev/keiko`, then `keiko start`; the
   Workbench must report the runtime as available without any prompt and complete a run. This is
   the acceptance check.

The receipt records SHA-256 file hashes, exact helper and upstream OpenCode source commits,
helper source-tree identity, native byte capability, and the actual tarball's SHA-256 and SHA-512
integrity. The helper commit is its verified approved source binding, not the current preparation
HEAD: an earlier binary must never acquire a fabricated latest-commit build history. The receipt
is outside the published package and grants no runtime trust; installed Keiko still checks bytes
against its independently compiled approvals. `--verify` rejects a missing or changed tarball,
receipt, source binding or candidate. Read-only files and integrity checks preserve the exact
prepared artifacts; changing a source or package requires a fresh artifact directory.

Publication order is explicit:

1. Qualify the private native candidates with the staged product, including a bounded read beyond
   64 KiB, the existing `init` → project start script → authenticated browser journey, cold model
   discovery and reload. No earlier package stays approved: Keiko runs exactly one OpenCode (#4359).
2. Publish the exact native tarballs of every target through npm Trusted Publishing (#3898 AC8), as
   described in "Publishing the npm coding-runtime packages" below. The root package's binding does
   not cover these package names; each has its own binding to `coding-runtime-publish.yml`.
3. Only then change every target's optional dependency pin and `package-lock.json` together. Run the
   assembled npm and Yarn installation qualification against the resulting product and native
   artifacts, then publish the corrected product under a new unpublished version through the
   existing release workflow. A published product version cannot be replaced. `release:publish`
   enforces this order: it refuses a product release while a selected runtime package carries
   another OpenCode than `portable-runtime-approvals.json` approves (#4271).

### Publishing the npm coding-runtime packages

`.github/workflows/coding-runtime-publish.yml` publishes the runtime packages the way `release.yml`
publishes the product: through npm Trusted Publishing with provenance, without a registry token. It
publishes only reviewed bytes.

1. Pin the release. A reviewed change adds the version to
   `docs/release/coding-runtime-npm-packages.json`: for each target, the package name, the OpenCode
   version it carries (`opencodeVersion`), its `provenance` (`compiled`, or `signed` when the receipt
   names a `signedApproval`), the tarball name, its size, SHA-256 and npm integrity, all from the
   `--pack` receipt. A `compiled` entry also records `compiledPinSha256`, which `--pack` prints: the
   identity of the helper, supervisor, step Node.js, OpenCode payload and ripgrep pins the package
   was built against. The publisher refuses a receipt built against other pins, and a product
   release selects the package only when it equals the pins its own build compiles in. A `signed` entry also names `shippingCommit`, the Keiko release commit whose
   checkout qualified, signed and packed it; every target of one version shares one provenance and
   one shipping commit. Only a change merged to `dev` extends this file. The publisher refuses a
   tarball whose verified receipt names another OpenCode than its pin or another provenance than
   its entry. A signed version is verified by its shipping build, and only in the workflow's
   `verify` job, which holds no OIDC token: it checks `shippingCommit` out beside `dev`
   (`git worktree`, `npm ci --ignore-scripts`, `npm run build:packages`) and runs
   `--verify-only … --shipping-root <dir> --evidence-out <file>`; the publisher requires that
   checkout to be exactly that commit, unmodified and an ancestor of `dev`, runs that build's
   verifier, and writes body-free evidence (per target the pinned tarball SHA-256 and the judged
   receipt's SHA-256). The `publish` job, the only one with OIDC, imports no shipping code: it
   downloads the tarballs again and publishes with `--evidence <file>` only when each tarball is
   the pinned one, each receipt is the one the verify job judged, and the receipt's signing key is
   one `dev` still trusts. Locally, `--verify-only <version> <asset-dir> --shipping-root <dir>`
   runs the same checks.
2. Attach the bytes. Create the GitHub prerelease `coding-runtime-<version>` (never marked latest)
   and upload the tarball of every target of the version and its receipt, each receipt renamed to
   `<tarball without .tgz>.receipt.json` (the name the publisher's `receiptAssetName` resolves).
   The prerelease is a transport only and grants no trust. **Every target of a version must be
   attached before the release is published, because a published release and its tag are
   immutable** (`gh api repos/oscharko-dev/Keiko/immutable-releases` answers `enabled: true`): a
   target missing from it can never be added, and needs a new runtime version. Since
   `coding-runtime-1.1.6` and `coding-runtime-1.1.7` are Windows-only, the next runtime version for
   every target is 1.1.8 or higher. One reviewed transport per version keeps one approval. The tag and the npm version number
   can never be reused, so a wrong tarball, a missing receipt or a receipt not named as above can
   only be repaired by a new version and another reviewed catalog change. `--verify-only` runs `provideApprovedSourceCommits`, which needs
   each approved helper source commit in the checkout: run `git fetch origin <helperSourceCommit>`
   first (the commit `helperSourceCommit` names in `NPM_LANE_RUNTIME_APPROVALS`). Run this
   pre-flight first:

   ```sh
   shasum -a 256 <asset-dir>/<tarball>
   node scripts/publish-coding-runtime-npm-packages.mjs --verify-only <version> <asset-dir>
   gh release create coding-runtime-<version> --draft --prerelease --target dev --title "coding-runtime-<version>" --notes "Transport only." <asset-dir>/<tarball> <asset-dir>/<tarball without .tgz>.receipt.json
   gh release view coding-runtime-<version> --json assets
   gh release edit coding-runtime-<version> --draft=false --prerelease --latest=false
   ```

   The SHA-256 must equal the `sha256` pinned in `docs/release/coding-runtime-npm-packages.json`.
   `--verify-only` (run from a built `dev` checkout, `npm run build:packages`) needs no OIDC and
   publishes nothing: it runs the publisher's own pre-publish checks on the local assets (the
   reviewed pins, the approved helper source commits, the tarball and receipt against their pins and
   the compiled approvals) and rejects a flipped byte or an edited receipt. Check the draft's asset
   names and digests against the tarball and receipt before the last command publishes it. Where the
   receipt exists as `receipt.json`, copy it to its renamed asset name in `<asset-dir>` first.

3. Only a package without a binding is bound to the workflow, once. Both darwin packages are
   already bound, and re-binding an existing package is not part of a publication. The package
   must already exist on the registry (a first publication of a new package needs the placeholder
   of the first Windows publication above), and a new binding must complete its first publish
   within two days, so bind immediately before the dispatch. The package owner runs, logged in to
   npm, for the package that has no binding (the existing bindings of the darwin packages were
   made with the same command, for `-darwin-arm64` and `-darwin-x64`):

   ```sh
   npm trust github @oscharko-dev/keiko-coding-runtime-win32-x64 --file coding-runtime-publish.yml --repo oscharko-dev/Keiko --env npm-runtime-publish --allow-publish
   ```

   The `npm-runtime-publish` environment admits `dev` only and holds no secret.

4. Run the workflow. An owner in `KEIKO_RELEASE_OWNER_GITHUB_LOGINS` runs "Coding runtime packages"
   on `dev` with the version. `scripts/publish-coding-runtime-npm-packages.mjs` refuses to run
   without OIDC. It checks each downloaded tarball against its pin, extracts it, and verifies it
   again with the builder's `--verify` against the approvals compiled into that commit; nothing is
   published unless every target passes. It accepts a version npm already holds only with the
   pinned integrity, so a re-run is idempotent and a foreign upload fails. After publishing, it
   waits until npm serves the pinned integrity.

A runtime package published before the ripgrep amendment carries no `rg`: it stays active, search
reports `missing` on `coding-runtime.ripgrep.resolved`, and a clean npm installation only gains
search from the republished packages. Republish every target with the pinned ripgrep, then change the pins
as in step 3 of the publication order; the customer-shape qualifier drops its `KEIKO_RIPGREP_BINARY_PATH` hand-off in that
same change.

The 1.1.5 runtime packages (#4359) carry OpenCode 2.2.5, which was then the one OpenCode every Keiko
channel ran (2.4.1 with the 1.1.8 packages, 2.4.2 with the 1.1.9 packages since #4546).
Their reviewed entry is in `docs/release/coding-runtime-npm-packages.json` for `macos-arm64` and
`macos-x64`. The Windows package's reviewed entry is under 1.1.7 (see "The Windows package is
published" above); the registry holds it since 2026-11-20, and the root manifest selected it
until the 1.1.8 change. Build each macOS
target as above at 1.1.5 from a clean `dev` checkout: first the three-argument build, which writes
the package directory (`node scripts/build-coding-runtime-npm-package.mjs <target> 1.1.5 <package dir>`),
then `--pack`, then `--verify`; `--pack` and `--verify` only inspect an existing package directory.
A fresh clone must `git fetch origin <helperSourceCommit>` first (the commit named by `helperSourceCommit` in
`NPM_LANE_RUNTIME_APPROVALS`): `--pack` compares `native/secure-workspace-read` with it and stops with
a bare exit 128 when the object is missing. The prerelease `coding-runtime-1.1.5` carries each
tarball under its pinned name and each `receipt.json` renamed `<tarball without .tgz>.receipt.json`.
Both macOS 1.1.5 packages are published, and the root manifest and lockfile selected 1.1.5 until
the 1.1.8 change.
`release-publish.mjs` refuses a product release while a root runtime pin carries another OpenCode
than `portable-runtime-approvals.json` approves, so a retired package carrying OpenCode 2.1.4
cannot ship by accident.

The 1.1.4 runtime packages carry OpenCode 2.1.4 and address F18's one-MiB secure-read helper.
`coding-runtime-publish.yml` published both on 2026-10-26 (#3898 AC8); the root optional dependencies
and `package-lock.json` selected them until the move to 1.1.5 (step 3). Public 1.1.3 stays capped
at 64 KiB and has left the approvals with the OpenCode 2.2.5 bump (#4271): an installation that still
holds it reports `payload-unapproved` until it updates. The 1.1.4 packages are retired the same way
(#4359): the change that selects the runtime packages built from the current pin also removes the
previous pin and approval, and an installation still holding 1.1.4 is refused with `runtime-outdated`
and told to update Keiko (never run silently). The "Coding Workbench customer-shape qualification" workflow passed on the root pin to 1.1.5
(run 43665484824, ref `child/4359-one-opencode-2-2-5` at 50b3dce, job "Qualify staged Coding Workbench
on macOS 15"): a staged Yarn install (node-modules linker) on macOS arm64 against a local model twin
installed the 1.1.5 package from the registry and completed a governed tool round trip. It does not
cover the published-install matrix (Windows x64, Intel macOS, npm and npx), which runs only for a
published product and remains open (#3898 AC9); the x64 package was verified by digest and by the
publisher, never executed on Intel hardware or under Rosetta. The existing Yarn qualification uses the `node-modules`
linker and does not prove Plug'n'Play support. Linux npm runtime availability is unchanged; its
coding engine remains on the packaged lane described by ADR-0140. The Windows package is published
since 2026-11-20 and completes coding runs on Windows 11 as a standard user.

The text of the GitHub Release is the `CHANGELOG.md` entry of the released version, read from the
tagged commit and published without its `## x.y.z` line. The release-cut pull request writes that
entry from the current version's approved catalog rows ([release policy](release-policy.md)).
Publishing stops when the entry is missing or empty. Preview the text with
`npm run release:plan -- --tag next`. Preserve source issue/PR references, deduplicate equivalent
user outcomes, and exclude unfinished work. Describe platform and update eligibility only as far as
the release evidence supports.

## Triggering

- The release button (ADR-0177 D9): an allowlisted owner runs `release.yml` on `dev`
  (`npm run release`). Its `request` job runs only when `github.triggering_actor` is not a bot and
  that exact login is in the JSON-array repository variable `KEIKO_RELEASE_OWNER_GITHUB_LOGINS`.
- On a `dev` push whose version is approved for every portable target and not yet published,
  `release-candidate.yml` points `v<version>` at that commit through the release tag GitHub App
  (ADR-0177 D8), unless an owner's release request holds the tag at the commit it was pressed on.
  The tag push runs the stable portable build beside the commit's CI.
- Stable tag pushes build portable assets but do not trigger `release.yml` directly;
  `release-advance.yml` dispatches it on the tag once the requested commit is built and green.
- Governed portable beta tags remain owned by `scripts/release-portable-prerelease.mjs`; they are not
  accepted by the stable publish.
- `release.yml` has no inputs. On a tag, `authorize` accepts a dispatch by an allowlisted owner, or by
  `github-actions[bot]` for a commit an owner requested with the button, and refuses every other
  actor before any job with credentials starts. The publish job then re-verifies the
  release-required checks for that tag's commit.
- The stable channel comes from the approved version row in the catalog.
- Stable releases on either channel require the four archives plus the Windows setup companion
  to be present on the GitHub Release when the run finishes; a reviewed portable asset bundle is how
  this run uploads them. Evaluation artifacts are never release-trust inputs. After npm publication
  the publisher identifies the unique independent stable push to `.github/workflows/portable-assets.yml`
  for the exact tag and commit, with its attempt and artifact `portable-release-assets`. The
  workflow verifies that the run is a successful stable-tag push for the exact repository, SHA, tag,
  and attempt and contains one nonexpired canonical artifact, then downloads it with
  `gh run download` and resolves `.portable-release-assets/portable-assets.json`. Absolute paths,
  parent traversal, symlinked manifests, and non-file manifests are rejected before publish starts.

### One-time setup for the release candidate

The candidate workflow needs a credential that may change tags. Only the repository owner can create
it, because each step is a security setting:

1. Create a GitHub App owned by the repository owner, with no webhook, installable only on that
   account, and exactly one repository permission: **Contents: Read and write**.
2. Install it on `oscharko-dev/Keiko` only, and generate a private key.
3. Create the environment `release-tagging` with a deployment branch policy that allows `dev` only.
   Add the environment secret `KEIKO_RELEASE_TAG_APP_PRIVATE_KEY` (the private key) and the environment
   variable `KEIKO_RELEASE_TAG_APP_CLIENT_ID` (the App's client ID). Do not add a custom deployment
   protection rule: the jobs reference it with `deployment: false`, which GitHub documents as
   [not compatible with such a rule](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax).
4. Add the App to the bypass list of the tag ruleset "Owner-only tag changes".

Until then, `release-candidate.yml` still decides every candidate; an eligible one fails in its tag
job, and a tag can be cut by the owner as before.

## Release-branch workflow

The following records the `1.0` stabilization flow. The current stable release button described
above is explicitly bound to `dev`; the existence of `release/1.0` does not move that button to a
different branch or prove that the branch contains a later `dev` commit. Separate prerelease paths
retain their own source-containment checks.

The `1.0` stabilization flow uses a dedicated branch for release-only hardening:

- Freeze features for `1.0` on `dev` and cut or update `release/1.0` from that point.
- Keep feature development open on `dev`.
- Land all beta/RC fixes through pull requests targeting `release/1.0`; direct commits to the
  release branch are blocked by branch protection.
- Require the same protected-branch quality gates as `dev` before release PRs can merge: strict
  status checks, CodeQL, dependency review, pinned-action verification, UI/build/smoke gates, signed
  commits, conversation resolution, and linear history.
- Run beta and RC validation from that branch and tag prereleases as `v1.0.0-beta.N`.
- When final verification is complete, merge `release/1.0` to the appropriate stable branch and
  tag `v<version>`.
- Immediately back-merge `release/1.0` into `dev` so next-cycle work can continue with stable
  fixes included.

`release/1.0` branch protection is an operational part of that contract. Its required checks are
`ci`, `workflow hygiene`, `Analyze (actions)`, `Analyze (javascript-typescript)`, `Build, scan,
SBOM, smoke`, `ui`, and `Review dependency diff (dev/main)`, each bound to the GitHub Actions app.
It also requires an up-to-date head, signed commits, resolved conversations, and linear history;
force pushes and branch deletion remain disabled. Do not derive this list from the tag workflow:
the dependency-diff check runs only for pull requests and must remain protected on every release
branch even though a tag cannot emit it.

## Gates

`release-advance.yml` starts a publish only when the six release-required checks on the exact
requested SHA succeeded. The publish job independently verifies those checks again, validates that
the tag still identifies its immutable workflow SHA, resolves the exact successful portable run and
attempt, and then executes the full release plan and publish gates.

`npm run release:plan -- --tag next` validates version consistency, publish manifests and
release-impact metadata, resolves the applicable portable-asset inputs, and prints the GitHub
Release text without publishing. It exits before `runReleaseGates`; a successful preview is
not a build, test, SBOM, installation-smoke or publication qualification.

The actual publish path runs `npm run prepack` through `runReleaseGates`, in addition to the
workflow's exact-commit required checks and qualification jobs. Its artifact, supply-chain and
registry-install checks remain mandatory. Governed portable beta tags stay on the separate
prerelease orchestration path and are never accepted as a stable release on either channel.

The `publish` job checks search quality after checkout and toolchain verification, before
installing dependencies or touching publication. The release-cut pull request runs the same gate
through its existing release-only checks. Run `node scripts/check-release-search-quality.mjs` locally
on the committed candidate to see whether a [measurement document](search-quality.md) is missing.
The publish preflight rechecks the evidence for local recovery and a resumed npm publication.

## Publish control

Nothing publishes until an allowlisted release owner presses the button (`npm run release`, or
**Actions → Release → Run workflow** on `dev`). The press authorizes the exact `dev` commit it was
started on; `release-advance.yml` and `authorize` can only carry out that authorization, never widen
it to another commit.

`KEIKO_RELEASE_OWNER_GITHUB_LOGINS` must be a valid JSON array of exact GitHub logins, for example
`["release-owner"]`. A malformed, missing, or empty value makes the button's job condition, the
event-driven start and the publish authorization fail closed.

No `NPM_TOKEN` is required for a normal publish — see [npm authentication](#npm-authentication-trusted-publishing)
below. The npm Trusted Publisher is configured for this package on npmjs.com and was verified by the
v0.3.8 dispatch publish on 2026-08-16.

The run summaries record the reviewed tag/SHA, portable-assets run id/attempt, canonical artifact
name, four target statuses, and manifest/archive digests. Do not copy provider logs, certificate
bodies, credentials, private paths, or raw tool output. If run resolution, fresh native
qualification, assembly, signing or remote verification fails, the release lane stops.
If npm already carries the reviewed root, leave the original draft private. The protected job
requires its retained reservation and rechecks the bytes, latest and smoke on retry. Correct the
failing portable producer, re-run the failed tag jobs on the same commit, then use
`gh run rerun "$RELEASE_RUN_ID" --failed` on the original protected Release run. The job
restores the original signed reservation and verifies npm again before completing the draft. An
interrupted upload is verified again in full. The recovery ticket lives for seven days and binds the previous attempt. An expired or missing artifact, a different
package or draft, an unauthorized run or an invalid signature stops recovery. Escalate
to the release owner. Never replace the draft or repeat a registry write to repair downloads.

### Built-in updater qualification (#3403/#3405)

Artifact signing, fresh archive verification, and the launch/setup smoke do not by themselves prove
an installed application can replace itself. Before advertising production one-click updates, the
release owner must attach native N−1→N canary evidence for Windows x64, macOS arm64, and macOS x64
using two immutable Keiko-signed eligible releases. Each run must exercise the assembled
application's real BFF/CLI/native path, prove orderly same-port process transfer, exact target
startup and durable outcome, reconstruct the canonical activity timeline, and restart again while
retaining N. Record target, source/target versions, exact artifact digests and run identities, and
bounded results; never include provider material, private control capsules, or raw command output.

Secret-free deterministic PR qualification must separately cover the trust, resource, cancellation,
crash/recovery, and UI outage boundaries specified by #3405. Route mocks, fake processes, injected
version verifiers, and payload `--version` smoke are not substitutes for real native execution.
Required-lane reachability and all three actual target results must be recorded, not inferred from
workflow YAML or a skipped job.

If two Keiko-signed release versions or their three target-native canary results are unavailable,
keep that production-qualification limitation explicit on the issue/epic and in release guidance.
Code review may proceed with the stated limit; a production one-click claim may not. Evaluation
releases, including 0.3.17, remain manual-only and require a deliberate manual transition to the
first release-trusted build. Do not retroactively change their trust scope or treat fixture evidence
as a canary. Apple/Microsoft provider access is not a prerequisite and this updater repair grants no
publish approval.

After owner authorization the protected publisher checks the release SHA and required
checks again. Ubuntu transfers the reviewed PR archive. Windows records its digest, native
platform, checkout, pinned runtime and registry integrity. The Mac admission job and the
protected publisher separately verify the registered operator's package-bound customer
journey and Apple silicon runtime measurements and the tree-bound native boundary. Native
Intel runs on its own hardware at night and after publication. The two Mac ZIPs still
require the production builders and their attestations before the draft goes public.

The script:

- checks version and publish-manifest consistency,
- requires the credential-free staging job's package, including its workspace SBOM/license policy
  check through the `check:workspace-supply-chain` gate in `prepack`,
- checks release-impact metadata for the current package version,
- requires portable production artifacts to carry valid Keiko release trust and truthful native
  platform-evidence status, plus macOS runtime qualification for a production macOS artifact, before they may be treated as
  portable-complete release assets,
- requires stable releases on either channel to attach exactly three first-class portable GitHub
  Release Assets: `keiko-windows-x64.zip`, `keiko-macos-arm64.zip`, and `keiko-macos-x64.zip`,
- uploads the standalone folder packages the stable-tag run built into the bundle's
  `folder-packages/` (`keiko-<target>.standalone.zip` and its `.sha256` file for `macos-arm64`,
  `macos-x64` and `windows-x64`) into the same draft as the archives, and refuses a bundle without
  them or with a package not built from this release's archives,
- rejects portable artifacts with sidecar payload metadata that is unverified, wrong-platform,
  checksum-mismatched, missing executable/license/SBOM evidence, or not contained under
  `runtime/sidecars/<runtime-name>`,
- uploads target-prefixed portable manifests, checksums, SBOM/license evidence, provenance, and
  signing verification summaries as GitHub Release Assets,
- binds real positive release/asset ids only from the GitHub API snapshot, then verifies HTTPS
  `browser_download_url` values and complete unauthenticated download size/SHA-256 after upload,
- keeps portable ZIPs and evidence private after the npm write until the whole set passes,
  then promotes the draft to Latest and tests the public download URLs,
- keeps `npm run smoke:portable-launch-setup` green for deterministic launch/setup evidence and
  validates staged target directories when `--stage-root` is supplied,
- takes the GitHub Release text from the version's `CHANGELOG.md` entry, and requires reviewed
  release-impact metadata that renders without unsafe public content,
- requires `HEAD` to match `v<package.json version>` for a stable release on either channel,
- rejects `--allow-untagged` for both stable channels,
- rejects credential-bearing registry URLs before logging or release-note generation,
- requires reviewed, version-bound release-impact metadata whose approval reference remains a
  durable audit link; the protected merge and the allowlisted owner's release-button press are the
  executable authorization boundaries,
- requires a clean tracked working tree,
- runs the `prepack` release gate,
- stages and publishes or reuses the root package only; private runtime workspaces ship as
  tarball-local `file:` archives under `vendor/` and are never resolved from the registry,
- verifies the root npm package version and selected dist-tag,
- runs mandatory npm and Yarn registry install smokes,
- creates or updates the matching GitHub Release with that changelog entry,
- marks only stable `--tag latest` publishes as GitHub `Latest` and explicitly keeps `next` off it.

Prerelease package versions are blocked from publishing with the `latest` dist-tag, and the
selected tag must exactly match `v<package.json version>`.

## npm authentication (Trusted Publishing)

The `publish` job authenticates to the npm registry with [npm Trusted Publishing](https://docs.npmjs.com/trusted-publishers/)
(OIDC) instead of a long-lived `NPM_TOKEN` secret ([ADR-0130](../adr/ADR-0130-npm-trusted-publishing-for-release-pipeline.md)):

- The job's `id-token: write` permission lets the npm CLI exchange a short-lived, workflow-scoped
  GitHub Actions OIDC token for registry access. The "Publish package" step deliberately sets no
  `NODE_AUTH_TOKEN` / `NPM_TOKEN`; `scripts/release-publish.mjs` only writes a registry auth line
  into its temporary `.npmrc` when one of those env vars (or a local `.env`) is actually present,
  so leaving them unset in CI is what lets the npm CLI attempt the OIDC exchange.
- npm CLI `>= 11.5.1` is required. The approved Node 26 archive bundles the governed npm version,
  which satisfies that floor. The job verifies the exact Node and npm pair right after
  `actions/setup-node` (`node scripts/check-runtime-toolchain.mjs --exact`) and publishes with that
  bundled npm. No step replaces npm: a registry-served npm would run with the OIDC and signing
  authority of the job without a repository-owned digest
  (`scripts/__tests__/release-workflow-npm-pin.test.mjs` refuses such a step; ADR-0130 D2).
- **The one-time npmjs.com setup is done (issue #3088).** The package's Settings → Trusted
  Publishers page names this repository, the workflow filename `release.yml`, and the `npm-publish`
  environment. It was verified by the v0.3.8 dispatch publish on 2026-08-16: the `Publish to npm`
  job ran with no registry token and npm holds a Sigstore publish attestation for
  `@oscharko-dev/keiko@0.3.8`. Before that, the 0.3.6 dispatch failed with `ENEEDAUTH` because no
  publisher entry existed yet.
- **Three values identify the publisher entry** and are case-sensitive: the repository, the
  workflow basename `release.yml` (basename only, extension included — never the
  `.github/workflows/` path), and the environment `npm-publish`. npm never re-validates a saved
  entry, so renaming the workflow file or the environment breaks authentication only at the next
  publish.
- **Four further conditions must hold in the workflow itself** for the OIDC exchange to happen and
  match that entry: no `workflow_call` indirection (the claim would carry the caller's identity), a
  GitHub-hosted runner, `id-token: write` on the publish job, and no `NODE_AUTH_TOKEN`/`NPM_TOKEN`
  reaching the publish step from any env scope. All three values and all four conditions are pinned
  by `scripts/__tests__/release-trusted-publishing-binding.test.mjs` (ADR-0130 D5), which proves
  rejection against weakened copies of the live workflow rather than only asserting the current
  file; the npmjs.com side still has to be edited by hand in the same change.
- **No `NPM_TOKEN` Actions secret exists any more** (retired 2026-08-28, ADR-0130 D4): nothing in CI
  can publish with a classic token. The governed local publish reads its token from the operator's
  own environment or a local `.env`; no workflow should reintroduce that credential.
- **Scope limitation**: the publishing configuration for `release.yml` authorizes `npm publish`
  only. Moving a dist-tag needs its own configuration, `promote-latest.yml` (ADR-0130 D6).
  A fresh publish is unaffected, because `npm publish --tag <tag>` sets the dist-tag atomically as
  part of that same authenticated call; `ensurePackageDistTag` in `scripts/release-publish.mjs`
  verifies the version-specific registry endpoint and then the dist-tag with the same attempt/delay
  settings as post-publish registry verification. The Actions workflow uses 80 total reads with one
  minute between reads (about 79 minutes of waiting) because npm Trusted Publishing can quarantine
  an OIDC/provenance publish after the CLI reports success; v1.0.3 took roughly 14 minutes and
  v1.3.2 took 56 minutes (#4125). The publish job's 150-minute timeout bounds that wait even when
  every read times out. Retryable HTTP and transport failures consume that same budget. Before publishing, a separate three-probe check distinguishes
  a real 404 from transient registry uncertainty and refuses to mutate when existence is unknown.
  If the post-publish budget is exhausted, do not add a registry token to the workflow and do not
  edit deployment state by hand. Wait until
  `https://registry.npmjs.org/@oscharko-dev/keiko/<version>` returns HTTP 200 and re-run the governed
  verification. If the version is visible but the dist-tag remains stale, run the full release
  orchestrator from the exact tagged commit with an operator-held npm token and the original
  qualified portable inputs; deployment success is recorded only after all verification passes.

The `prepack` and `prepublishOnly` gates also run `npm run check:workspace-supply-chain` and
`npm run check:release-impact`, so a publish cannot bypass SBOM/license verification or missing,
duplicated, contradictory, unreviewed, unbundled, or version-mismatched release-impact metadata.

### Which publish path a release uses

Both paths run the same `scripts/release-publish.mjs` and the same gates. They differ in who has to
click, and in what the published version carries afterwards:

| Path                                                               | Registry authentication                                                           | Human step                                                       | Provenance attestation | `npm-publish` deployment                                |
| ------------------------------------------------------------------ | --------------------------------------------------------------------------------- | ---------------------------------------------------------------- | ---------------------- | ------------------------------------------------------- |
| Release button — `npm run release` (`release.yml` on `dev`)        | OIDC trusted publishing; no stored secret                                         | an allowlisted non-bot owner presses the button once             | yes                    | written by GitHub for the environment                   |
| Governed local publish — `npm run release:publish -- --tag latest` | `NODE_AUTH_TOKEN`/`NPM_TOKEN` from the operator's own environment or local `.env` | an operator deliberately starts the exact tagged release locally | no                     | written by the script itself since 0.3.17 (issue #3252) |

Prefer the release button: it publishes with no standing credential and leaves a Sigstore publish
attestation on the registry. The governed local publish is a recovery path when the OIDC workflow
cannot complete. When a version ships that way, record that it carries no publish attestation — of
the 0.3.x line only 0.3.8 does.

Run local stable recovery on **Linux** from the exact release tag once every tagged `release.yml`
run for that tag has completed. The protected workflow proves its own active `npm-publish` job with
GitHub OIDC. Both entry points reserve the stable publication and its exact tag on GitHub before
checking the current run again and making any release changes. Release tag writes use that same
tag reservation and reread the plan while holding it. The tag transaction compares both that reservation
and the previous tag object. The publisher reads the current registry `latest`
while holding the reservation and refuses an older release or an unverifiable version order before
changing GitHub Release assets, the registry, or deployments.

Set `KEIKO_NPM_RELEASE_RUN_ID` to the completed authorized tag run ID. Take
the independent `KEIKO_NPM_BUILD_RUN_ID` and `KEIKO_NPM_BUILD_RUN_ATTEMPT` from the
authorization outputs. Set `KEIKO_PORTABLE_ASSETS_RUN_ID` to the exact successful portable tag
build. The reviewed npm root is the `npm-root-release-<attempt>` upload of npm qualification.
The publisher checks the three runs' workflow, tag and commit, the npm build's success,
stable-tag validation and successful staging attempt. It also checks the release authorization,
signed admission and Windows admission of that archive. Use the clean tag checkout to collect the
same proof refs again before recovery. Refuse an unavailable or expired proof.

```bash
export KEIKO_RELEASE_MAC_PROOFS="$(mktemp -d)/mac-release.json"
node scripts/collect-release-mac-proofs.mjs "$KEIKO_RELEASE_MAC_PROOFS"
```

Each artifact is bound to the attempt
in which its job executed: after "Re-run failed jobs" the copied successful jobs of the new attempt
point back to that execution. It downloads the root tarball and its matching receipts by immutable artifact ID and checks
the GitHub archive digests, exact package bytes, and runtime identities. It checks the run attempt
again at that verification point before changing the release.
The GitHub credential needs **Actions read** access. Any Linux host with Node, `gh`, and the
credentials below can run the recovery. The `gates` container
(`docker/gates/docker-compose.yml`) is the closest ready-made Linux userland, but it is a gate
image, not a release image, so a publish from it needs three things added in the same
`docker compose run` invocation:

- **`gh`**, which the publisher shells out to for the owner allowlist, the GitHub Release, the
  deployment record, and the alignment check. The image does not ship it and Debian does not package
  it, so install a pinned `gh` release binary into a writable path (`$HOME/bin` — the container runs
  as non-root and `/usr/local/bin` is read-only).
- **Credentials and the allowlist, forwarded explicitly**: the Compose service declares none, so
  pass `-e GH_TOKEN -e NPM_TOKEN -e KEIKO_RELEASE_OWNER_GITHUB_LOGINS` from the operator's shell,
  together with `-e KEIKO_NPM_RELEASE_RUN_ID -e KEIKO_NPM_BUILD_RUN_ID -e KEIKO_NPM_BUILD_RUN_ATTEMPT`
  and the `KEIKO_PORTABLE_ASSETS_*` values. Mount the freshly collected Mac statements with
  `--volume "$KEIKO_RELEASE_MAC_PROOFS:/run/recovery/mac-release.json:ro" -e KEIKO_RELEASE_MAC_PROOFS=/run/recovery/mac-release.json`.
  The temporary proof path must be a regular file readable by the container's non-root user.
  The protected split workflow is the only authority for a reserved split draft.
- **A container-local clone of the tag**, not the bind-mounted checkout: `git clone --depth 1
--branch v<version>` into a path under `/tmp`, then `npm ci` and `npm run provision:usearch`
  there. A checkout mounted from a git worktree carries a `.git` _file_ pointing at a main
  repository that is not mounted, and every git-reading gate fails on it.

A publisher retains its reservation if it starts a registry write and cannot verify the exact version,
archive integrity and the declared npm dist-tag. To recover that reservation or one left by a terminated publisher,
the repository owner must establish that its job or local process has stopped and determine the
outcome of any pending registry write.
The publisher logs its unique holder under `refs/heads/keiko-release/npm-publication/owners/`.
Clear that holder and its matching `tags/v<version>` and `latest` refs atomically with GitHub's
[`updateRefs` mutation](https://docs.github.com/en/graphql/reference/git#updaterefs), comparing the
expected source commit on every ref. The `latest` reservation serializes both channels. A tag-only
reservation has no `latest` ref. Keep the reservation
in place if the owner or its outcome is uncertain.

The `npm-publish` environment has no required-reviewer protection rule. Do not describe it as an
approval gate. Human control is the release button: its `request` job runs only for an allowlisted
non-bot triggering actor in the exact JSON-array owner guard, and `authorize` accepts a publish
dispatch only from such an owner directly on the tag, or from `github-actions[bot]` for the exact
commit a successful owner request authorized. The environment scopes credentials and OIDC identity.
Do not grant the stable build `actions: write`: `release-advance.yml` is the only workflow that
dispatches a publish.

### Release-owner allowlist in an operator shell

The Actions job parses `KEIKO_RELEASE_OWNER_GITHUB_LOGINS` as a JSON array and tests exact membership;
substring matches are not authorization. Local release tooling resolves the same repository variable
through `gh` when it needs the release-owner configuration, so no export is normally needed. Export
it only when `gh` cannot read repository variables in that shell, preserving the JSON-array format.

## GitHub Release and required checks

The event-driven publish start and the publish verification consider only checks emitted on the
release commit. Dependency Review remains a required PR gate, but it is not listed in
`RELEASE_REQUIRED_CHECKS` because it is `pull_request`-only and GitHub does not emit it on the tagged
squash commit. This avoids manual commit-status mirroring.

This exception is limited to tag verification. `release/1.0` PR branch protection must continue to
require `Review dependency diff (dev/main)` before a hotfix can merge.

The GitHub Release entry is owned by `scripts/release-publish.mjs`; do not create it manually as
a separate step. Its body is the version's `CHANGELOG.md` entry and nothing else; the downloads are
the release's assets. Catalog ids, approval references and the other technical fields stay in
`release-impact.catalog.json`. Publishing fails closed when the entry, or the notes rendered from the
catalog, contain obvious local filesystem paths, private key material, or common secret-token
patterns. Repeating a publication with its original reviewed channel is idempotent for already published packages: it verifies npm versions/dist-tags, reruns the
registry smoke, and checks that the published body matches the changelog entry. A resumed
production draft sets that same body in the edit that makes the draft public.

## Release alignment (issue #3252)

The published checkout, tag, channel and deployment must agree. On next the alignment check
also requires the GitHub release by tag, a public stable release with the Latest label off.
The newest deployment can belong to either channel. A separate query checks the other exact ref.
During the split the greatest ordinary tag, GitHub Latest and npm latest must still agree. The higher
stable tag is excluded from that ordering only with a reviewed next declaration. Missing downloads
during a split delivery require the same protected, time-bounded draft proof on either channel.

Version, tag, GitHub Latest release, npm `latest`, and the `npm-publish` deployment record must
never diverge silently. 0.3.12-0.3.15 published through the governed-container path, which creates
no GitHub deployment, so the Deployments panel kept showing v0.3.11 while npm `latest` was already
0.3.15 — nothing read all five sources together. A real governed stable publish now records a
`npm-publish` GitHub Deployment itself (skipped only inside the Actions `publish` job, which GitHub
already deploys for; `scripts/lib/npm-publish-deployment.mjs`) and then runs the alignment gate
before reporting PASS, failing the publish on any divergence instead of leaving a stale panel.

The Deployments panel therefore lists only what shipped: `npm-publish`, `npm-folder-publish`,
`npm-runtime-publish`, and the stable-tag `portable-release-signing` build. A job that references an
environment only to scope a credential (`release-tagging`, `secret-scanning-read`) or that rehearses
a release on `dev` (`portable-release-rehearsal`) sets `deployment: false`: it keeps the
environment's secrets, branch policy, and reviewers and records no deployment.
`scripts/__tests__/workflow-deployment-records.test.mjs` pins that split for every workflow.

Run the same check standalone at any time:

```sh
npm run check:release-alignment
```

With one active stable channel, the newest ordinary tag, GitHub Latest, npm latest and
the newest npm-publish deployment identify one release. During a split, Keiko additionally
checks the public next release, its tag and its deployment as described above. The checkout
is measured against the newest version on either channel: it may equal a published head, be a
maintenance patch on latest, or be one patch or minor ahead of the newest during a cut. A number
that was deliberately never published needs an entry with its reason in
`docs/release/skipped-versions.json`; its tag then counts as no release, and the cut may step over
it. An unreadable source fails the check.
The ordinary CLI exits 0 when
aligned, 1 for a divergence every source answered, and 2 when a source could not answer at all (a
failed command or unparseable output); an empty tag or deployment list is an answer, not an
unreadable source.

The `Release alignment` workflow checks every ten minutes and at release completion.
Exit 3 is a monitored wait with the previous public Latest intact. It requires the signed
receipt, immutable registry integrity, exact tag, commit, deployment, active publisher,
attempt and private draft. The standing observer reads Actions evidence. A separate job
uses `contents: write` to read draft coordinates because drafts require push access. It
runs one fixed metadata query without checkout, downloaded code or a write request.
Only the final publishing step may observe assets arriving in that same draft. The observer
receives their count, and the publisher still verifies every asset before publication.
The publisher already holds the portable signing key. No extra secret is needed.

The waiting period ends one hour after signing. The two build observers read
their respective Actions run once a minute while waiting. The monitor reports divergence on expiry,
a failed run, invalid signature or mismatched facts. A pending observation leaves any open
alarm in place. The first fully aligned check resolves it. An authorized retry can validate
draft ownership for the seven-day artifact retention period. It cannot reset the hourly
deadline. During a portable outage require the same registry version and bytes,
complete target list and draft ID on every retry. The private download set remains
subject to attestation and signing even if a companion build is re-run. The post-release Mac audit and the nightly native alarm operate independently.

## Before merging a release pull request

Read **Report release PR packages** in Portable assets on the reviewed head. Both
`macos-arm64` and `macos-x64` must show a successful upload. A missing runner leaves
the architecture visible in the Linux job summary. The infrastructure observer can request
two complete retries for a confirmed runner shortage. For manual recovery use **Re-run all
jobs** on that PR run and check the new summary and both attestations before merging.
A partial retry invalidates the combined evidence. Once a tag has already selected a root,
compare the actual staged SHA-256 with that of the qualified root. A different digest needs
fresh qualification and all applicable signatures before publication.

## Mac operator procedure for a stable npm root

Use a clean checkout of trusted current `dev` on the operator's Mac. Set `PR` to the release
pull number, `APPROVED_HEAD` to the reviewed full head SHA and `RUN` to the newest PR run of
Portable assets. Root admission needs that attempt's two successful root jobs and the
immutable, independently attested root artifact. Companion jobs may still be queued.
Install the pinned dependencies on the trusted checkout. Keep the tool and any private
keys outside the submitted tree.

Before merge leave `LANDED_SHA` unset. After a squash use the original reviewed head and
set `LANDED_SHA` to the full merge SHA. When a branch has disappeared, recover the original
reviewed head from the pull request ref. A different tree, signer, attempt, input set or archive
requires another admission. A missing ref stops these instructions.

The Mac qualification proves only the tip of a branch of this repository, or a commit `dev`
already holds. After a squash the original head is neither once its branch is deleted: restore the
branch with the pull request's **Restore branch** button first.

```bash
set -euo pipefail
git fetch origin dev
git switch --detach origin/dev
test -n "$PR"
test -n "$RUN"
test -z "$(git status --porcelain)"
REPO="$(gh repo view --json nameWithOwner -q .nameWithOwner)"
REVIEWED_HEAD="$(gh pr view "$PR" --json headRefOid -q .headRefOid)"
test "$REVIEWED_HEAD" = "$APPROVED_HEAD"
git fetch origin "refs/pull/$PR/head"
test "$(git rev-parse FETCH_HEAD)" = "$REVIEWED_HEAD"
if [[ -n "${LANDED_SHA:-}" ]]; then
  test "$(gh pr view "$PR" --json mergeCommit -q .mergeCommit.oid)" = "$LANDED_SHA"
  test "$(git rev-parse "$REVIEWED_HEAD^{tree}")" = "$(git rev-parse "$LANDED_SHA^{tree}")"
  git merge-base --is-ancestor "$LANDED_SHA" origin/dev
fi
test "$(gh api "repos/$REPO/actions/runs/$RUN" --jq '[.path,.event,.head_sha,.head_repository.full_name] | join(" ")')" = ".github/workflows/portable-assets.yml pull_request $REVIEWED_HEAD $REPO"
ATTEMPT="$(gh api "repos/$REPO/actions/runs/$RUN" --jq .run_attempt)"
WORK="$(mktemp -d)"
JOBS="$(gh api "repos/$REPO/actions/runs/$RUN/attempts/$ATTEMPT/jobs?per_page=100")"
for JOB in "Stage the single root npm tarball" "Attest the reviewed npm root"
do
  jq -e --arg job "$JOB" --arg sha "$REVIEWED_HEAD" --argjson attempt "$ATTEMPT" \
    '.total_count == (.jobs | length) and ([.jobs[] | select(.name==$job)] |
      length==1 and .[0].head_sha==$sha and .[0].run_attempt==$attempt and
      .[0].status=="completed" and .[0].conclusion=="success")' <<<"$JOBS" >/dev/null
done
mkdir -p "$WORK/prebuilt/npm-root"
ROOT_ID="$(gh api "repos/$REPO/actions/runs/$RUN/artifacts?per_page=100" |
  jq -er --arg name "npm-root-release-$ATTEMPT" --arg sha "$REVIEWED_HEAD" --argjson run "$RUN" '
    if .total_count != (.artifacts|length) then error("incomplete PR inventory")
    else [.artifacts[] | select(.name==$name and .expired==false and .workflow_run.id==$run and .workflow_run.head_sha==$sha)] |
      if length==1 then .[0].id else error("no unique reviewed root") end end')"
gh api "repos/$REPO/actions/artifacts/$ROOT_ID/zip" > "$WORK/npm-root.zip"
test "$(unzip -Z1 "$WORK/npm-root.zip")" = "keiko-root.tgz"
unzip -p "$WORK/npm-root.zip" keiko-root.tgz > "$WORK/prebuilt/npm-root/keiko-root.tgz"
GITHUB_TOKEN="$(gh auth token)" GITHUB_REPOSITORY="$REPO" GITHUB_SHA="${LANDED_SHA:-$REVIEWED_HEAD}" \
  KEIKO_PREBUILD_NUMBER="$PR" KEIKO_PREBUILD_COMMIT="$REVIEWED_HEAD" \
  KEIKO_PREBUILD_RUN_ID="$RUN" KEIKO_PREBUILD_RUN_ATTEMPT="$ATTEMPT" \
  node scripts/release-prebuild.mjs --verify-root "$WORK/prebuilt/npm-root/keiko-root.tgz"
REVIEWED_ROOT="$WORK/prebuilt/npm-root/keiko-root.tgz"
REVIEWED_SHA256="$(shasum -a 256 "$REVIEWED_ROOT" | cut -d' ' -f1)"
git rev-parse "$REVIEWED_HEAD^{tree}"
printf '%s\n' "$REVIEWED_SHA256"
```

Record the archive ID and independently verified digest with the run and attempt.
Use the reviewed PR tree for qualification. Before releasing confirm the stable tag's
peeled commit matches the authorized SHA and its tree equals that measured PR tree.
The portable manifest and full attested file list remain mandatory for the draft.

The disposable guests require the SSH and VM prerequisites in
[Local CI](../qa/local-ci.md), noninteractive sudo, and no existing keikoqa
account or home. Use the reviewed guest image for the macOS series in the
register. Confirm the standard-account preflight and keep the SSH signing
key off all guests. Start one qualification in the approved Mac queue.
Use a previously unused output directory outside the checkout.

```bash
PROOF_DIR="$WORK/proof"
HEAVY_SLOT_PRIORITY=1 "$HOME/.keiko-lab/governor/heavy-slot.sh" codex39-owner-release -- \
  node scripts/run-mac-release-proof.mjs --head "$REVIEWED_HEAD" \
  --archive "$REVIEWED_ROOT" --sha256 "$REVIEWED_SHA256" \
  --vm "$BASE_VM" --vmtool "$VM_RUNNER" --ssh-key "$GUEST_SSH_KEY" \
  --no-sign --out "$PROOF_DIR"
```

That run measures the release; it authorizes no publication. A release is signed with a key of its own: the release
owner keeps it in the Secure Enclave of their Mac and must create it so that each use asks for their
confirmation. No negative test of that setting on the Mac is recorded here. The key of the pull
request proofs authorizes no release. The release owner starts the signing themselves, from a clean
checkout of the current `dev` that the measuring account cannot write to:

```bash
node scripts/run-mac-release-proof.mjs --sign-results "$PROOF_DIR" --head "$REVIEWED_HEAD" \
  --archive "$REVIEWED_ROOT" --sha256 "$REVIEWED_SHA256" --key "$RELEASE_KEY"
```

Before it asks for a signature, the command checks every result as the verifier does, apart from the
signature, and refuses a missing, failed, old or foreign one. It then prints the version, the commit,
the tree, the package digest and for each check its outcome, time and statement digest, and signs
exactly those statements. The three statements are published together under the tree's Mac proof
refs. The system's confirmation does not show what is signed: read the printed lines. The results are
the measuring account's own observations, including their time. The public key is registered in
`releaseSigners` of `docs/qa/mac-proof.json`; that list is protected by the review of changes to
`dev`, and the verifier cannot check how the key asks for confirmation. A normal
CI smoke or a skipped hosted job cannot replace any release purpose. Windows still installs
the staged npm root on Windows x64. Intel admission follows publication. The
nightly and post-release controls compare registry bytes with the signed product
digest before a native launch. The independent Ubuntu observer in Release
alignment checks missing, queued and failed hardware jobs. A version predating
this procedure lacks that digest. The monitor reports missing evidence until
the first governed version has been published. A refusal requires investigation
and a corrected qualification or release. No automatic hosted fallback exists.
