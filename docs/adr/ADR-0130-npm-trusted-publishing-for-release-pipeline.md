# ADR-0130: npm Trusted Publishing for the Release Pipeline

## Status

Accepted (2026-07-11). Allocated after refreshing `origin/dev` (highest existing ADR: 0129) and
checking open pull requests; no in-flight ADR claims 0130.

## Context

`.github/workflows/release.yml`'s `publish` job (the only job that calls `npm publish`) has
authenticated to the npm registry with a classic long-lived access token stored as the GitHub
Actions secret `NPM_TOKEN`, injected as `NODE_AUTH_TOKEN` for the "Publish package" step and
consumed by `scripts/release-publish.mjs`'s `createNpmEnvironment()`. A long-lived registry token
is a standing secret: it does not expire on its own, it is usable from anywhere it leaks to, and
compromising it is enough to publish arbitrary versions of `@oscharko-dev/keiko` to every
developer who installs or updates it — exactly the kind of supply-chain risk this repository's
existing controls (pinned action SHAs, SBOM gates, provenance, the workspace-supply-chain check)
are already built to reduce elsewhere.

npm shipped OIDC-based [Trusted Publishing](https://docs.npmjs.com/trusted-publishers/) as
generally available in July 2025: a GitHub Actions job with `id-token: write` permission can
exchange a short-lived, workflow-scoped OIDC token for a just-in-time npm credential, with no
stored secret at all. The `publish` job already carried `id-token: write` (added earlier for
`npm publish --provenance`, which needs it independently for Sigstore-signed build provenance),
so the missing piece was purely: stop supplying `NODE_AUTH_TOKEN`, and satisfy trusted
publishing's own prerequisites.

Two prerequisites are not automatic:

1. **npm CLI version.** Trusted publishing requires npm CLI `>= 11.5.1`. The governed toolchain
   has satisfied that floor since it moved to Node 24.18 / npm 11.16.0, and it does today with
   Node 26.13.1 and its bundled npm 11.20.0: the repository-wide `packageManager` and `engines.npm`
   fields name that version, and the publish job runs exactly it, the npm bundled with the
   verified Node archive (amended 2026-12-05, D2).
2. **npm dist-tag operations are out of scope for trusted publishing.** npm's own documentation is
   explicit that the OIDC-derived credential authorizes `npm publish` (and `npm stage publish`)
   only; `npm dist-tag add`, `npm deprecate`, `npm unpublish`, and other registry-mutating commands
   still require a classic token. `scripts/release-publish.mjs`'s `ensurePackageDistTag()` calls
   `npm dist-tag add` after every publish attempt as a correctness check-and-fix; in the normal
   fresh-publish case this is a no-op (`npm publish --tag <tag>` already sets the dist-tag
   atomically as part of the same call), but the documented idempotent-re-run path — re-running
   `release:publish` over an already-published version whose dist-tag was never confirmed — can
   still need a real write. Removing `NPM_TOKEN` outright would turn that rare repair path into an
   unauthenticated 401 buried inside a generic command-failure message.

## Decision

### D1 — Trusted Publishing authenticates `npm publish`; no token is supplied in CI

The "Publish package" step in the `publish` job no longer sets `NODE_AUTH_TOKEN` (or `NPM_TOKEN`).
`createNpmEnvironment()` in `scripts/release-publish.mjs` already only writes a registry
`_authToken` line into its temporary, process-scoped `.npmrc` when a token is actually present in
the environment (or a local `.env`); leaving the env var unset in CI is precisely what allows the
npm CLI to attempt the OIDC exchange instead of an anonymous request. No script change was needed
for the publish call itself.

### D2 — The publish jobs run the bundled npm of the verified Node archive

Trusted publishing needs npm `>= 11.5.1`. The governed toolchain is Node 26.13.1 with its bundled
npm 11.20.0 (`EXPECTED_EXACT_TOOLCHAINS` in `scripts/check-runtime-toolchain.mjs`), which satisfies
that floor. Every job that holds publish authority (`id-token: write`) runs
`node scripts/check-runtime-toolchain.mjs --exact` before its first npm command and never replaces
npm afterwards.

Until 2026-12-05 the `publish` job of `release.yml` and the job of `coding-runtime-publish.yml`
reinstalled npm after that check (`npm install --global npm@11.20.0`). The step predates the Node 26
baseline. Since that baseline it installed the version that was already there, and it was a defect: the replacement came from the registry with no
repository-owned digest and then ran with the OIDC authority of the job and, in `release.yml`,
with the portable-release signing key. The step is removed, together with its two `adhoc-packages`
acceptances in `.github/zizmor.yml`. `scripts/__tests__/release-workflow-npm-pin.test.mjs` refuses
any step that makes a registry-served npm the npm of such a job, in every spelling it knows, and
requires the exact toolchain check before the first npm command. If a newer npm than the bundled
one is ever needed for publishing, the way is a new Node baseline, or an npm archive with a
committed digest and size that is verified before it is unpacked and executed from that path only.

### D3 — Tokenless publish verification waits on the version endpoint before judging the dist-tag

`createNpmEnvironment()` now also returns whether a token was configured (`hasToken`), threaded
through `publishPackage()` into `ensurePackageDistTag()`. A fresh
`npm publish --tag <tag>` still sets the dist-tag as part of the authenticated publish call, but
npm Trusted Publishing can hold the version in server-side quarantine after the CLI has reported
success. The tokenless path therefore polls the **version-specific registry endpoint** first
(`registry.npmjs.org/<package>/<version>`, HTTP 200 is authoritative) and only treats the dist-tag as
settled once that endpoint is visible and the tag names the same version.

The workflow's retry budget is deliberately sized for that quarantine: 30 total reads, including the
initial read, with one minute between reads. `ensurePackageDistTag()` and `verifyPackage()` share
that exact attempt/delay budget, so the environment value is no longer off by one. HTTP 408, 425,
429, 5xx, npm-view transport failures, and curl transport failures consume this bounded budget
instead of aborting the release on the first transient read. The pre-publish existence check uses a
separate three-probe budget and refuses to publish while registry state is transient; uncertainty is
never interpreted as a missing version.

If the budget is exhausted without visibility, wait for the version-specific endpoint to return
200 and re-run the governed release verification. If the endpoint is visible but the dist-tag
remains stale, run the full release orchestrator from the exact tagged commit with an operator-held
npm token and the original qualified release inputs, then let its complete verification and
deployment-record path finish. Never repair the deployment status independently of those checks.
No Actions workflow carries a classic registry token after secret retirement.

A local operator environment may still contain a classic token, and `createNpmEnvironment()` keeps
supporting it for governed local publishes. That compatibility is not an Actions recovery path and
must not be reintroduced into `release.yml`.

### D4 — One-time npmjs.com configuration, and secret retirement, are manual maintainer actions

Configuring the Trusted Publisher on npmjs.com (package Settings → Trusted Publishers → GitHub
Actions → this repository + the workflow filename **`release.yml`** — npm's form takes the
BASENAME, not the `.github/workflows/` path, and a full path entered there will not match the
OIDC claim — + the GitHub Actions **environment `npm-publish`**) is a one-time action on
npmjs.com's own UI. The
environment binding was added on 2026-08-02 (ADR-0170 D3): the workflow-dispatch API takes a
caller-chosen ref, so a dispatched candidate-branch `release.yml` variant could omit the
environment declaration and its human-approval gate entirely — with the publisher bound to the
environment, npm rejects the OIDC token of any run that did not pass through it, which closes
that path at the registry. A Trusted Publisher configured with repository and filename but
WITHOUT the environment is an incomplete provisioning state and, until corrected, a stated
fail-open window. Nothing in this repository or its CI can perform or verify the npm-side
setting — npm does not validate the configuration until the first real publish attempt. Retiring the
existing `NPM_TOKEN` GitHub Actions secret (rotating or deleting it, and optionally disallowing
classic tokens on the package per npm's own recommendation) is a separate manual follow-up once a
maintainer has confirmed a real trusted-publishing run succeeds; this ADR does not itself delete
that secret.

**Provisioning status: configured and verified (2026-08-16).** The Trusted Publisher entry exists on
npmjs.com for `@oscharko-dev/keiko` naming this repository, the basename `release.yml`, and the
`npm-publish` environment. The v0.3.8 publish ran as a `workflow_dispatch` on tag `v0.3.8` with the
`Publish to npm` job green.

What evidences the registry-auth path is that run's configuration, not an artifact: the workflow
supplies no `NODE_AUTH_TOKEN`/`NPM_TOKEN` at workflow, job, or step scope (D5 pins all three), so
OIDC was the only credential the npm CLI could present — and the publish succeeded where the 0.3.6
dispatch had failed with `ENEEDAUTH` (issue #3088). The Sigstore publish attestation npm holds for
`@oscharko-dev/keiko@0.3.8` is **not** that proof and must not be cited as it: `--provenance` is
added whenever GitHub's OIDC variables are present (`provenancePublishArgs()` in
`scripts/lib/npm-publish-preflight.mjs`), independent of how the CLI authenticated, so a
token-authenticated Actions publish would carry the same attestation. It evidences workflow
provenance — which repository, workflow, and run produced the tarball — and nothing about the
credential. The run did pass through the environment, so the incomplete-provisioning fail-open
window described above (repository and filename registered without the environment) is closed too.

**Secret retirement: done (2026-08-28).** The `NPM_TOKEN` GitHub Actions secret was deleted on the
release owner's decision once the verified trusted publish above made it redundant; no workflow read
it, and D5 pins that no workflow starts reading it. No publish path lost anything: the governed local publish reads
its token from the operator's own environment, never from Actions. Optionally disallowing classic
tokens on the package entirely remains available to the release owner on npmjs.com.

### D5 — The repository half of the publisher binding is gated, not merely documented

The publisher entry names three identifiers this repository owns — the workflow basename
`release.yml`, the `npm-publish` environment, and a GitHub-hosted runner carrying `id-token: write`
— plus one negative condition: no registry token may reach the publish step, because an unset
`NODE_AUTH_TOKEN`/`NPM_TOKEN` is exactly what makes the npm CLI attempt the OIDC exchange (D1). The
negative condition spans three scopes, not one: a workflow-level or job-level `env` entry is
inherited by the step just as surely as a step-level one, from a secret of any name. npm never
re-validates a saved entry, so each of these drifts silently: CI stays green, and authentication
breaks only at the registry, in the middle of a release.

`scripts/__tests__/release-trusted-publishing-binding.test.mjs` pins all four, plus the two
structural changes that would break the OIDC claim without touching any of them — a `workflow_call`
indirection (the claim would carry the caller's identity) and a self-hosted runner (GitHub issues no
identity npm accepts there) — and asserts that no workflow consumes `secrets.NPM_TOKEN`, so D4's
retirement follow-up cannot be quietly reversed. The npm-side half stays unreadable from here, so a
rename must still be paired with the npmjs.com edit by hand; what the gate removes is the ability to
land that rename unnoticed.

### D6 — Promotion moves dist-tags through its own trusted publisher (2026-12-30)

npm added dist-tag changes to trusted publishing as a separate, opt-in permission of a configuration
("Allow npm dist-tag"), available since npm CLI 11.21.0. This replaces the second premise in Context
for the owner promotion of a `next` version to `latest`; it changes nothing about publishing.

- `.github/workflows/promote-latest.yml` is dispatched by an allowlisted owner on `dev`. It has a
  trusted publisher configuration of its own, bound to that file and the `release-tagging`
  environment, with dist-tag permission only. `release.yml` keeps its configuration.
- The governed Node 26.13.1 bundles npm 11.20.0, and D2 forbids replacing npm in a job with
  publish authority. `scripts/promote-latest.mjs` therefore makes the token exchange and the
  dist-tag write itself, the two registry calls npm 11.21 makes. No token is stored.
- It moves pointers only: the version must be npm `next`, not older than either Latest, with a
  public and complete GitHub release and provenance that names these bytes, `release.yml`, the tag
  and the tagged commit. The registry verifies the provenance signature at publication; the job does
  not verify it again.
- Anyone who can change this workflow on `dev` can move `latest` to a published version, which is
  why the environment admits `dev` only and the change needs the ordinary review.

## Consequences

### Positive

- No standing, long-lived npm credential exists in GitHub Actions secrets for the common publish
  path; a leaked Actions log or compromised dependency in the publish job's execution can no
  longer exfiltrate a reusable registry credential, only a token already scoped to one job run.
- Published packages carry provenance tied to the exact repository, workflow file, and run that
  produced them, independent of any secret material.
- No new package or subsystem: the change is confined to one workflow step, one script function's
  return shape, and documentation.

### Negative / Neutral

- The workflow file `.github/workflows/release.yml` — registered with npm by its basename
  `release.yml` — **and the `npm-publish` environment name** are load-bearing identifiers: the
  publisher entry is bound to both (D4), so renaming or moving
  the file, wrapping the publish job behind `workflow_call`, or renaming the environment would
  silently break trusted publishing (npm does not re-validate the saved configuration; publishing
  would simply start failing auth). Changing either must come with updating the npmjs.com Trusted
  Publisher entry in the same change. The npm-side entry is still unreadable from this repository —
  the binding lives only in the npmjs.com publisher settings — but the repository-side identifiers
  are pinned by the D5 gate, so a rename or refactor now fails a test here instead of failing
  authentication mid-release.
- Provenance follows the path a version is published from, not this decision: only versions
  published through the Actions `publish` job carry a Sigstore publish attestation (of the 0.3.x
  line, only 0.3.8 does). The `npm-publish` environment requires the release owner's approval click
  (ADR-0170 D3), so a release that must complete without one publishes through the governed local
  path with an operator token, and that version carries no attestation. Trading the approval
  boundary away to buy provenance is not on the table — that boundary is what keeps a dispatched
  publish a person's decision — so this is a recorded gap for the release owner to weigh per
  release, not an oversight.
- Trusted publishing requires GitHub-hosted runners; self-hosted runners cannot use it. The
  `publish` job already runs on `ubuntu-latest`, so this is not a present constraint, only a
  future one to remember if that job is ever moved.
- Trusted-publishing visibility can lag `npm publish` success. The publish job now budgets 30
  minutes for the version-specific endpoint and dist-tag to settle, so a genuinely stuck publish
  fails later than before, but the failure now names the real recovery path instead of asking for a
  workflow token that no longer exists.
- The publish jobs run the same npm as every other CI job and every contributor: the one bundled
  with the governed Node baseline (D2). No job carries an npm of its own, so a newer npm for
  publishing arrives only with a new Node baseline or as a digest-verified archive, and a line scan
  of the workflows cannot see every way a job could replace npm (indirection through a script, an
  action referenced by `uses:`); the test names that limit and restricts the actions such a job may
  use.

## Alternatives Considered

### Alternative 1: Status quo — keep `NPM_TOKEN`

- **Pros**: No change; no new prerequisite (npmjs.com configuration, npm version pin).
- **Cons**: Leaves the exact long-lived-secret exposure this decision exists to remove.
- **Why rejected**: Directly contradicts the goal; npm's own guidance is to move off classic
  tokens for CI publishing wherever trusted publishing is available.

### Alternative 2: Automation-rotated short-lived granular npm token

- **Pros**: Bounded credential lifetime without depending on OIDC/trusted-publishing scope
  limits (would also cover `npm dist-tag add`).
- **Cons**: Still a secret that must be minted, stored, and rotated by *something* (a separate
  privileged process with its own credentials to protect); adds an operational subsystem to build
  and maintain for a problem OIDC already solves for the primary `npm publish` path.
- **Why rejected**: Trades one long-lived secret for a rotation pipeline that is itself a new
  trust boundary. D3 keeps the Actions path tokenless and reserves dist-tag repair for a deliberate
  governed local orchestrator run with an operator-held token when verification proves it is needed.

### Alternative 3: Restructure to avoid ever needing `npm dist-tag add`

- **Pros**: Would let the publish pipeline drop the classic-token fallback entirely.
- **Cons**: The alternatives (`npm unpublish` and republish, or always publishing a new patch
  version to force the tag) carry their own registry policy restrictions (time-windowed unpublish)
  or user-visible version-numbering side effects, and would only matter for a scenario
  (idempotent retry over a partially completed prior attempt) that is already rare and already
  fails closed.
- **Why rejected**: Higher complexity and user-visible cost for a rare recovery path, versus D3's
  explicit fail-closed verification and credentialed local orchestrator recovery.

## Related

- [ADR-0021](ADR-0021-publish-strategy-bundled-monorepo-product.md): publish strategy remains
  root-only; the root is assembled through isolated `file:` vendoring before this authentication
  path publishes it.
- `.github/workflows/release.yml`: the `publish` job implementing this decision.
- `scripts/release-publish.mjs`: `createNpmEnvironment()`, `publishPackage()`,
  `ensurePackageDistTag()`.
- `docs/release/release-publish-workflow.md`: operator-facing description of the npm
  authentication model and the one-time npmjs.com setup step.
- `scripts/__tests__/release-trusted-publishing-binding.test.mjs`: the D5 gate over the
  repository-side identifiers the publisher entry names.

## Revision Policy

If the tokenless verification model (D3) is later removed, widened, or replaced (for example if npm
extends trusted publishing to expose an explicit post-quarantine completion signal), or if the
publish jobs stop running the bundled npm of the governed Node baseline (D2), increment the version
and record it below.

## Version History

| Version | Date       | Change                                                                 |
| ------- | ---------- | ----------------------------------------------------------------------- |
| 1.0     | 2026-07-11 | Accepted: npm Trusted Publishing adopted for the release `publish` job. |
| 1.1     | 2026-08-10 | Publish npm pin bound to the governed `EXPECTED_PACKAGE_MANAGER` (npm@11.16.0) with a lockstep test; stale 10.9.x/11.18.0 references removed. |
| 1.2     | 2026-08-28 | Provisioning recorded as configured and verified (v0.3.8 attestation); `NPM_TOKEN` Actions secret retired; repository-side binding enforced by a new gate (D5); provenance-by-publish-path consequence recorded. |
| 1.3     | 2026-09-16 | Tokenless publish verification moved to the version-specific registry endpoint, the Actions retry budget expanded to 30 minutes, and the dead workflow-token recovery hint was removed. |
| 1.4     | 2026-09-17 | Registry probes classify bounded transient transport/server failures, pre-publish uncertainty fails closed, and recovery must rerun the governed verifier before deployment success. |
| 1.5     | 2026-12-05 | The publish jobs run the bundled npm of the verified Node archive and never reinstall it (D2); the reinstall step and its two `adhoc-packages` acceptances are removed; the workflow test refuses every known way to replace npm in a job with publish authority and limits the actions such a job may use. |
| 1.6     | 2026-12-30 | Owner promotion of `next` to `latest` through its own dist-tag-only trusted publisher (D6). |
