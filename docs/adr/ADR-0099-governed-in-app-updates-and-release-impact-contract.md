# ADR-0099: Governed in-app updates and release-impact contract

## Status

Accepted (Issue #1689, 2026-06-30). Amended 2026-12-22: npm updates are read from the target package,
installed beside the running version and switched at the restart.

## Date

2026-06-30

## Version

0.2.11

## Context

Keiko is a regulated-delivery tool. A package update can change executable behavior, release
compatibility, and recovery posture, so it must be governed rather than treated as a background
maintenance task.

This issue closes four gaps:

1. Keiko must never auto-update and must not run update execution until the user confirms it.
2. The updater needs a release-impact contract that binds a candidate update to exact package and
   release metadata, with stable public `latest` releases as the v1 installability source of truth
   and supported public releases as the default forward-migration path.
3. The updater must distinguish supported managed installs from unsupported or ambiguous launch
   modes. If the installation target cannot be attested, the updater must show manual instructions
   only.
4. Update state, evidence, and recovery artifacts must stay in Keiko-owned local runtime state and
   must not become a general backup or a shared package cache. An npm update keeps the staged version
   and its npm cache beside the installed package (below). What is left of an update that ended, or of
   a version that was only read, is removed by a start of Keiko a day later.

This ADR reuses existing boundaries rather than creating a parallel release system:

- ADR-0021 keeps the product a bundled npm-delivered surface.
- ADR-0024 keeps the PWA/service-worker update path separate from package mutation.
- ADR-0025 keeps the baseline forward-only and current-release oriented.
- ADR-0027 keeps state ownership local and explicit.
- ADR-0030 keeps command execution and workspace boundaries governed.
- ADR-0038 provides the shared outbound egress, proxy, and custom-CA surface for public metadata
  requests.
- ADR-0047 and ADR-0048 keep local knowledge and evidence confidentiality local and content-safe.
- ADR-0080, ADR-0083, and ADR-0085 establish the governed mutation, evidence, and publish
  patterns Keiko already uses for higher-risk writes.
- ADR-0091 and ADR-0093 establish startup reconciliation and failure-recovery patterns that the
  updater must follow, not duplicate.

Scope boundary for Issue #1689:

- In scope: governed update checks, release-impact metadata, managed-install attestation, update
  execution policy, local recovery snapshots, local evidence, and operator-visible warnings.
- Out of scope: shell refresh / PWA activation, generic package-manager wrappers, package-cache
  management, remote backup, and browser-direct registry or GitHub fetches.

## Decision

Keiko will expose a governed update flow with four rules:

1. Update checks change nothing that is installed. They send no local inventory and no identifier of
   the person or the installation. A configured registry receives only the credential the person's npm
   configuration names for it. A check a person asks for may also download the target package to read
   what it changes (npm updates below); automatic checks read version metadata only.
   The first interface read starts the check. Open windows read the same report hourly and on
   return. The server checks again on the first read at least 24 hours after success, including
   after sleep. Concurrent readers share the check. A failed read keeps the last good report
   and defers the next automatic attempt by one hour.
2. Supported update execution requires an explicit user confirmation inside Keiko.
3. Supported public releases follow a safe forward-migration path by default.
4. Emergency breaking exceptions require a separate human-approved path and are excluded from the
   normal one-click update path unless a verified carry-forward path exists.

### Release impact metadata contract

The updater consumes a release-impact contract that binds the candidate update to the release data
needed to decide whether the update is supported and what it would change.

The v1 contract is anchored to public npm metadata for the stable `latest` channel. Prerelease,
beta, canary, or enterprise-private channels are explicitly out of scope for v1 update execution.
Standard npm packument metadata is not the source for compatibility details. Those fields come from
Keiko's reviewed release-impact catalog.

- `packageName` and `packageVersion` identify the exact package release.
- `distTag` identifies the release channel used for the candidate and must be `latest` for v1
  automatic eligibility.
- `registry` identifies the public package registry the release was published to.
- `releaseTag` identifies the Git tag or release label that corresponds to the published package
  version.
- `publishGates` records the release gates that were satisfied before the package was published,
  such as version consistency, publish-manifest validation, package-surface validation, and install
  smoke.
- `supportedFrom` records the public versions that have a reviewed forward compatibility path into
  the release.
- `stateImpact`, `remediation`, and `userActionRequired` record the local state stores or features
  affected by the update and the required carry-forward action, if any.
- `patchNotes` records concise human-readable bullets: the list lines of the release's
  `CHANGELOG.md` entry, which the release cut writes from the reviewed structured metadata, and the
  reviewed catalog bullets (amended 2026-12-25, #4871). An updater of an earlier
  version shows only the first 12 list lines of the entry; the current one shows up to 512. Where the entry has headings, its
  sections show the headed lines only and no catalog bullet.

GitHub Release notes or catalog copy are human-readable compatibility inputs only. They are not an
independent trust root. For supported public releases, npm registry metadata is the installability
truth, especially the exact package version and the active dist-tag. Release-impact metadata decides
compatibility and remediation eligibility; package installability alone is not full update success.

The package-manager preflight reads the active `latest` dist-tag from the registry's dist-tags
document (`/-/package/<name>/dist-tags`), whose size does not grow with the number of published
versions. The abbreviated packument it read before outgrew its response cap at 1.3.2, and every
check then reported an unreachable registry (#3904). Each check records `update.registry.checked`
with its closed status, failure class, HTTP status and update decision.

The Update window projects the published release's user-facing changes as closed, counted sections
and links to that version's release page. The GitHub metadata response stays capped at 256,000 bytes.
The in-app list shows at most 512 changes. When the list is partial, it links to the version page
for omissions from the published release or to release history when the omitted entries can span
versions. Preflight records the source, section and entry counts, and whether the list was truncated in
`update.release-notes.projected` under the request correlation id.

The release-impact catalog is the structured v1 source of truth for non-packument fields. It is
source-controlled, append-only for published entries, bundled into the root package, and may be
mirrored through GitHub Release metadata for server-side lookup of newer target releases. The update
service may accept a target release-impact entry only when it binds to the same `packageName`,
`packageVersion`, `distTag`, and `releaseTag` selected from npm `latest` and records reviewed
publish gates for that release. If no matching reviewed entry exists, Keiko may report update
availability, but the candidate is not eligible for one-click execution.

### Supported install modes and execution policy

The updater targets one managed installation only. It must be able to attest all of the following:

- the package manager in use,
- the executable being launched,
- the package root it is mutating, and
- the installed version at that root.

For the package-manager path, supported v1 update execution is limited to persistent npm or Yarn
installs that satisfy those checks. ADR-0121 extends the same authority to attested
`portable-managed` installs; it does not add another compatibility catalog or confirmation flow.
The updater must refuse to guess when the launch mode is ambiguous.

For a global npm installation, derive the prefix from the reviewed package root under
`node_modules` on Windows or `lib/node_modules` on macOS and Linux. Require an exact layout and
pass that prefix and the reviewed configuration locations in the bounded update environment.
Use the published entry's installation for the detached server, static assets and SQLite re-exec.
A checkout can supply its build when no published entry has been selected.

Unsupported or ambiguous modes include:

- `npx` / `yarn dlx`,
- dev-checkout launches,
- linked packages,
- PATH drift,
- manual installs with no attested package root.

Those modes receive manual instructions only. They do not enter governed update execution.

Update execution must stay out of generic terminal or package-manager execution paths. It runs
through a dedicated governed server-side update authority with fixed argv, no shell, a bounded
environment, one active session, a policy gate, and fail-closed semantics. The authority must never
guess commands.

Any updater mutation route must use Keiko's existing loopback BFF boundary. State-changing updater
requests require the same Host/Origin validation, JSON request validation, `X-Keiko-CSRF` gate, and
`Cache-Control: no-store` posture as other governed local mutations. Browser code must call only the
local BFF, never the npm registry or GitHub update metadata endpoints directly.

The CLI `keiko update apply` command is a separate governed local entry point, not a browser
mutation route. It is available only to a deliberate local shell user, so Host/Origin and CSRF
protections do not apply. It must still use the same managed-install attestation, policy gate,
fixed argv allowlist, release-impact checks, state-directory session lock, timeout/abort behavior,
and evidence semantics as the BFF authority so CLI and UI update attempts cannot overlap or drift.

### Exact candidate authority (amended for #3405)

Host/Origin and CSRF checks authenticate the local mutation boundary, not the candidate. Both local
entry points must consume a fresh, single-use claim issued by the real preflight producer. The
start contract carries `candidateId`, `confirmationDigest`, and `executionToken`, with an optional
request correlation id; it does not accept a caller-selected version, install path, command, URL,
or package name as execution authority.

The server-held snapshot binds current and target versions, stable channel, reviewed release-impact
digest, install identity, eligibility, expiry, and the confirmed impact. Portable candidates also
bind the exact release, archive, manifest, checksum, and sidecar identities and digests. Revalidation
must reject changed install facts or release evidence before execution. A rejected, expired, replayed,
or lost claim requires a new preflight and confirmation; restart must not reconstruct a usable
execution token from durable state. One rejection is different: when the package source gives the
revalidation no answer (`source-unavailable`), nothing about the candidate was judged, so its claim is
not consumed and stays usable until it expires. Execution stays pinned to the consumed candidate if `latest`
changes afterward. Tokens and raw impact content never enter activity evidence.

### npm updates: read, install beside, switch at the restart

An npm installation could never update itself. The catalog inside the running package ends at its own
version, so every newer version was refused as `release-impact-missing`; the portable path reads the
target's catalog from the release, the npm path never did. The refusal itself is right and stays: a
person learns what an update changes, for example a store migration that rules out going back,
before anything is installed. What was missing is the step that reads it.

An npm update therefore has three steps, each of which can be interrupted at any moment:

1. **Read.** When a person opens the updates and asks, `npm pack` fetches the exact target version
   from the person's own registry with their sign-in, proxy and certificate authority, and npm checks
   it against the registry's integrity value. Keiko reads two files out of the archive, the manifest
   and the reviewed catalog, and executes nothing of it. A package with another name, version or
   `keiko` command, without a complete reviewed catalog, or with a failed checksum is refused. The
   passive check never downloads a package. Before the download Keiko checks that the
   account may write to the installation and that 1.5 GB are free, and names npm being absent or
   forbidden, so none of these is found half-way.
2. **Install beside.** npm installs the target into a prefix of its own,
   `<node_modules>/.keiko-update/<stage>`, on the same volume as the running version, which is not
   touched. Installing in place is rejected: npm removes the old version before it has the new one,
   so an interrupted install left no working Keiko. The staged version must be the target, carry the
   catalog the person confirmed, and contain every platform runtime the running version has. Ending
   npm here, by a person, a time limit or a power loss, damages nothing.
3. **Switch at the restart.** The next `keiko start` or `keiko restart` hands over to `activate.mjs`.
   That file is a copy outside the folders it renames and imports only Node.js modules. It renames
   the installed version away and the staged one into place, starts it, and removes the old version
   only after that start succeeded. Files that protection software holds are waited for up to about 20
   seconds; then the old version returns. While the installation folder is missing the `keiko` command
   points to `activate.mjs`, so the next call completes or reverts an interrupted switch. `keiko ui`,
   which runs in a terminal, never switches: the update waits for the next `keiko start`.

The folder is moved only while no other Keiko runs from it. Every Keiko that listens writes its
process number and port to `.keiko-update/running/`, whatever its state directory is, and counts as
running while that process lives and answers on that port. While another one runs, the old version
starts, the update stays prepared, and the person is told which port to stop. This holds for every Keiko that runs from npm's
global folder, also for one that pnpm or yarn started and that cannot update itself. Two kinds are not
seen: a Keiko older than this rule, and one whose account may not write to the installation. Preparing and switching each hold a lock file whose holder
touches it every two seconds, so two Keikos never prepare or switch at once and a lock left by a power
loss is recognised after about 20 seconds, although its process number may belong to another program by then.

A new version that does not start is stopped and replaced by the old one. The new version stays, and
Keiko says why, in three cases: its start changed the schema of a store, which an older Keiko then
refuses to open; it could not be stopped; or its folder could not be moved away. After the last two the
next `keiko start` tries the new version and the way back again. The stores are compared after the new
version was stopped, so a conversion it makes until then counts. A start that left the new Keiko running
because it has not answered yet did not fail: `keiko start` answers with exit code 76, nothing is stopped
or moved, and the update stays open: the first start after that Keiko ended proves the new version. A start that launched nothing for a
reason of its own (another start is running, the port is taken) says nothing about the version: `keiko
start` answers the switching process with exit code 75 then, and the next start proves the new version.
Options the old version read and handed over have to be read by the new one too; if they are not, Keiko
goes back. An account that may not write to the installation starts the version that is there. The schema versions of
all SQLite stores are recorded before the first start (`stores.json`), so a first start that was
interrupted after a migration still counts. A conversion that changes the content of a store but not its
schema is not recognised; a release that makes one has to say so in its reviewed catalog entry.

Every npm call names the prefix of the installation that runs. npm's own Windows default is
`${APPDATA}\npm`; Keiko's command runner passes a reduced environment, so npm took that text as a
folder name, installed there and reported success. An update counts as done only when the running
version is the target, never because npm ended without an error.

The update window can restart Keiko itself. A restart ends running answers and tasks, and the window
says so first; conversations, tasks and files are stored. The desktop launchers start the command
file of the installation folder directly, so in the milliseconds between the two renames a power
loss leaves them without a target until `keiko start` runs once in a terminal.

Yarn installations keep the in-place install. Their updates stay blocked with the manual way, because
no step reads a newer version's catalog for them.

### Compatibility and remediation policy

For supported public releases, the default path is safe forward migration or remediation. The
updater should move toward the current supported release line rather than try to preserve an older
state by rewinding or pinning to an unsupported build.

Release-impact metadata must use this closed remediation set:

- `no-action-required`: compatibility is already satisfied after install and restart checks.
- `restart-required`: Keiko must restart or reconnect before the new version is complete.
- `repair-required`: Keiko-owned local runtime state requires the existing repair path or a
  deterministic updater-specific repair.
- `local-knowledge-reindex-required`: Local Knowledge indexes must be rebuilt or refreshed before
  affected search/retrieval features return to normal operation.
- `migration-required`: a deterministic Keiko-owned state migration must run and record completion.
- `manual-review-required`: Keiko cannot safely complete the compatibility step automatically and
  must keep affected functionality degraded or unavailable until the user follows reviewed
  instructions.

Each remediation action must be resumable and stored in local update state with a content-free
status. Package install success is not full update success until every required action is complete
or explicitly marked safe to defer by release-impact metadata. Unaffected workflows remain usable;
affected features must show degraded or unavailable status until their required action completes.

Emergency breaking exceptions are permitted only when all of the following are true:

- a human explicitly approves the exception,
- the rationale is documented,
- the UI shows warning text before execution,
- the exception is excluded from the normal one-click update path unless a verified carry-forward
  path exists, and
- the verified carry-forward path is named in release-impact metadata.

If the carry-forward path is not verified, the exception stays manual and the update does not run.
If the carry-forward path is verified, the update may still run only after the normal explicit user
confirmation plus the exception warning path.

### Recovery snapshots

Recovery snapshots are local-only Keiko-owned artifacts. They capture the minimum local state needed
to explain or recover an interrupted update, but they are not package archives, general backups, or
shared caches.

Snapshots must stay inside Keiko-owned runtime state, use the same local confidentiality rules as
other local state, and remain isolated from browser storage and repository content. They may record
version pointers, attestation data, and remediation outcome state. They must not store package
payloads, full tarballs, or a broad backup copy of the installation.

Snapshot retention is capped to the previous version for each managed installation target. Keiko
keeps only the most recent pre-update snapshot needed to recover or explain the current update from
the immediately previous version. A newer successful pre-update snapshot replaces the older retained
snapshot only after the new snapshot is complete. Failed or interrupted updates keep the active
previous-version snapshot until the update is recovered, completed, or explicitly abandoned; Keiko
does not accumulate historical snapshot archives.

### Runtime state and evidence

Update state remains local. The updater may record its evidence and snapshot references in
Keiko-owned runtime state, but it must not move those records into repository files, browser durable
state, or remote storage.

The evidence record for an update should stay content-free:

- the managed-install attestation result,
- the exact package version and dist-tag considered,
- the release-gate result,
- the user confirmation outcome,
- the update execution result, and
- the recovery snapshot reference.

If the updater cannot prove a single managed target, it must not emit a mutation attempt. It should
emit a manual instruction path only.

The reviewed #3404 repair contract requires one revision-checked durable aggregate for active/last
session, bounded progress, confirmation binding, terminal outcome, and activation recovery ownership.
The server lifecycle owner rejects stale, duplicate, or out-of-order transitions; CLI, UI, and native
adapters project that decision rather than inferring success independently. Corrupt, incompatible,
missing required, or unwritable state must produce a distinct recoverable result, not a clean default.
After ownership transfer, persistence uncertainty retains recovery ownership and blocks another update.

Canonical activity and structured diagnostics flow through the existing logging ports into
`server.log`; a second updater audit journal is not an evidence authority. Attempt reconstruction
uses explicit candidate/session and parent-correlation links, never nearby timestamps or matching
versions. Mechanical native handoff receipts are bounded recovery inputs, not a second semantic
lifecycle or a customer log. Browser reconnect retains the last safe projection and cannot declare
success from a cached shell, a successful spawn, or a version string without the required restart
proof. ADR-0121 defines the portable ownership-transfer and exact-target verification requirements.

### Alternatives considered

1. Rely on `npm update -g`, `npm install -g`, or equivalent standard package-manager tooling. This
   was rejected because package managers know installability, not Keiko's release-impact contract,
   local-state remediation requirements, managed-install attestation, or regulated evidence needs.
2. Keep updates as release notes only: show a version badge and deep link to manual package-manager
   instructions without in-app execution. This is safer than an ungoverned updater, but it does not
   provide a reviewable confirmation path, local remediation status, or recovery evidence for
   managed enterprise installs.
3. Re-run an installer or bootstrap script. This was rejected for v1 because installer scripts have
   a wider command and filesystem surface than the fixed package-manager argv used here, and would
   duplicate install-mode attestation, policy, and rollback evidence outside Keiko's existing
   governed mutation model.

### Security and threat model

Security review for this feature must cover:

- command execution: fixed argv, no shell, one active session, fail-closed command selection, and
  no guessed commands,
- external metadata: registry lookups through the shared outbound egress layer and existing
  proxy/custom-CA configuration, with no credential but the one configured for that registry and with
  no browser-direct registry or GitHub fetches,
- snapshots: local-only recovery artifacts, not packages or general backups,
- remediation: explicit user confirmation for supported updates, documented human approval for
  emergency breaking exceptions, and user-visible warning text for exception paths,
- evidence: local, redacted, content-free update evidence only,
- policy gates: managed-install attestation, release-impact binding, and forward-only remediation by
  default,
- local route protection: loopback BFF only, Host/Origin validation, CSRF enforcement, no browser
  direct external update calls, and no-store response handling for mutation state.

### Later child issue gates

Implementation work under this ADR must satisfy these gates before it is considered complete:

- a single managed installation target is identified or the update is rejected,
- release-impact metadata is resolved from a reviewed catalog entry bound to the npm `latest`
  package version and release tag,
- supported public-release updates require explicit confirmation,
- update checks do not export local inventory,
- supported public releases prefer forward migration or remediation,
- remediation uses the closed vocabulary in this ADR and records resumable local status,
- breaking exceptions require documented human approval and warning text,
- the snapshot and evidence stores remain local-only and Keiko-owned, with snapshot retention capped
  to the previous version,
- updater mutation routes inherit loopback BFF, Host/Origin, CSRF, and no-store protections,
- PWA/service-worker refresh remains separate from product package mutation.

## Consequences

### Positive

- Keiko does not mutate itself in the background.
- The updater has one governed path instead of multiple ad hoc package-manager entry points.
- Release candidates can be tied to a precise package version and release channel.
- Recovery artifacts stay local and bounded.
- The policy surface is explicit enough for later implementation and review.

### Negative

- Some launch modes cannot be upgraded in place and must use manual instructions.
- Emergency breaking updates need an explicit approval path instead of a single default button.
- The update flow has to maintain its own governed execution authority instead of reusing generic
  shell execution.

### Neutral

- PWA/service-worker updates remain a separate browser/runtime concern.
- GitHub Release metadata can remain human-readable release information without becoming a new trust
  root.
- Local recovery artifacts are available for interruption handling, but they are not a backup
  product.

## Compatibility with existing ADRs

- ADR-0021: preserves the bundled npm delivery model.
- ADR-0024: keeps browser/runtime update activation separate from product package mutation.
- ADR-0025: keeps release behavior forward-only.
- ADR-0027: keeps state ownership local.
- ADR-0030: keeps command execution governed.
- ADR-0038: reuses the existing egress, proxy, and CA configuration for metadata checks.
- ADR-0047 and ADR-0048: keep local state and evidence confidential and local.
- ADR-0080, ADR-0083, ADR-0085: preserve the governed mutation, evidence, and publish patterns.
- ADR-0091 and ADR-0093: reuse the startup reconciliation and failure-recovery posture.

## Related

- [Local runtime state contract](../local-runtime-state-contract.md)
- [Security boundaries](../security-and-audit-boundaries.md)
- [Release publish workflow](../release/release-publish-workflow.md)

### Update source failures (#5012)

A failed update lookup carries a closed cause and, when available, the source HTTP status.
The public npm registry and configured registries share server failure and rate limit notices.
Only configured registries prompt for package credentials. A refused proxy tunnel names the
proxy and distinguishes sign-in from blocked access. A proxy code never becomes a registry status.
The update window and CLI use the same causes. Response bodies and connection details stay private.

For a target release, GitHub Releases and a configured portable mirror use closed source names.
A missing response during metadata, manifest or checksum retrieval permits a fresh check and
leaves the reviewed claim subject to its existing expiry and revalidation. A usable bundled release
summary still suffices for npm. Failure to load optional notes about the installed version does
not invalidate a successful npm version lookup. Malformed or untrusted evidence stays ineligible.

The portable installer checks the immutable release again after authorization. A read failure
before handoff can include the same closed release source, cause and optional HTTP status on the
failed session. The updater keeps the ordinary failure and retry rules. A redirect refusal, an
identity change or a failed integrity check keeps its own refusal. The UI offers a new source
check before manual installation instructions when a required read failed.
