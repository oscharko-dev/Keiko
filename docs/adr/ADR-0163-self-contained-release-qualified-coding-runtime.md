# ADR-0163 — Self-contained release-qualified Coding Workbench runtime

- Status: Accepted (2026-07-27)
- Amends:
  - [ADR-0121](ADR-0121-portable-managed-install-and-release-asset-update-authority.md) D3 by
    accepting the canonical `/Applications/Keiko.app` root and one-time macOS approval flow.
  - [ADR-0137](ADR-0137-server-owned-coding-runtime-contracts.md) D5 by defining the packaged
    qualification and activation chain for all four supported targets.
  - [ADR-0140](ADR-0140-macos-dev-lane-activation-of-the-managed-coding-runtime.md) by completing
    the Wave-5 packaged path without changing the deliberately weaker development lane.
- Amended by:
  - [ADR-0177](ADR-0177-rehearse-the-stable-release-on-every-dev-push.md) D4 for D2: a `dev`
    release rehearsal signs the Linux receipt under its own identity, which production discovery
    never accepts.
  - [ADR-0183](ADR-0183-linux-desktop-community-tier.md) for D1: `linux-x64` stays in the release
    matrix as a community-tier target; new operating-system features are qualified on Windows and
    macOS only.

## Context

The portable release contract originally produced one ZIP for Windows x64, macOS arm64, and macOS
x64. Issue #3451 adds Linux x64 to that exact production set; each ZIP contains Node.js plus the
review-approved OpenCode runtime. The launcher also
copies a downloaded archive into a managed install automatically. Those facts did not
make Coding Workbench release-ready:

- the qualified Windows Job Object supervisor existed in source and CI but was not staged in the
  customer artifact;
- packaged discovery accepted Windows only and looked for an update manifest that a freshly
  extracted first-install ZIP does not contain;
- a freely writable JSON qualification receipt was treated as activation evidence even though it
  had no platform trust anchor;
- packaged activation had no production composition for the secure workspace-read verifier; and
- macOS had no qualified descendant-observation backend, no Endpoint Security System Extension,
  and no first-run activation state for the user approval macOS requires.

Embedding the final archive digest into a receipt inside that same archive is impossible: changing
the receipt changes the archive digest. A first-install activation contract therefore cannot use
the outer ZIP digest as its trust anchor. It must be bound to platform-signed code and to the exact
runtime components that code admits.

The customer contract for this release is explicit:

- the customer downloads one target-specific ZIP, extracts it, and starts Keiko;
- Node.js, OpenCode, supervision, secure-read, and activation evidence are bundled;
- installation and first-run activation require no terminal, package manager, network download, or
  separate runtime setup;
- model endpoints and credentials are still configured once in Keiko's GUI;
- all three Coding Workbench modes are available without deployment setup, while **Ask for
  approval** is the default selected run mode;
- OpenCode is the only packaged Coding Workbench runtime and reaches models only through Keiko's
  Model Gateway; and
- macOS may require the local user to approve Keiko's Endpoint Security System Extension once.

Apple Developer ID signing, notarization, a granted Endpoint Security entitlement, and the
corresponding provisioning material are prerequisites of the optional Endpoint Security Coding
backend. They are not prerequisites of the ordinary app lifecycle or portable updater, which uses
Keiko release trust and its separate native application-owner role (ADR-0121).
The paid Apple Developer Program alone does not remove the system-extension approval.
Organization-managed Macs may preapprove it through MDM. Missing credentials, entitlement, user
approval, or an active extension keep Coding Workbench unavailable; they never select the macOS
development lane or a process-group fallback.

The Endpoint Security backend accepts Apple's required first-run boundary. Its signed app lives at
`/Applications/Keiko.app`; macOS may request administrator authorization, System Extension
approval, and Full Disk Access once. Those dialogs are part of the first start, and MDM may
preinstall or preapprove them. Signing and notarization establish publisher and artifact trust but
do not suppress the System Extension or Full Disk Access consent decisions.

## Decision

### D1 — The release unit is one self-contained, exact-target ZIP

The release matrix is exactly `linux-x64`, `windows-x64`, `macos-arm64`, and `macos-x64`. Every
production ZIP contains:

- the primary launcher and packaged application;
- the exact supported Node.js runtime;
- the exact review-approved OpenCode payload and its redistribution evidence;
- the secure workspace-read helper;
- the pinned ripgrep executable and its MIT license, which the OpenCode search tools run;
- the target's complete runtime supervision backend;
- a platform-anchored activation attestation; and
- on macOS, the Endpoint Security System Extension and its activation manager.

Staging, signing, qualification, assembly, publishing, and fresh-runner smoke checks fail closed if
any required component is absent, duplicated, unsigned, unnotarized where applicable,
architecture-mismatched, stale, or not bound to the source commit and target.

**Amended 2026-11-12 — Linux community tier (ADR-0183).** The matrix and every gate on the
`linux-x64` ZIP are unchanged. Only `windows-x64`, `macos-arm64` and `macos-x64` carry a parity
commitment: a new operating-system capability either reuses an existing Linux implementation or
reports itself unavailable on Linux and fails closed.

**Amended 2026-09-03 — Windows native-helper CRT packaging.** The Windows launcher, setup
bootstrap, secure workspace-read helper, and Job Object supervisor are compiled with `/MT`, so
their C runtime is statically linked rather than resolved through a separately plantable Visual C++
runtime DLL. Their link lines also retain `/DEPENDENTLOADFLAG:0x800`; together with the helpers'
fail-closed DLL-directory initialization, this keeps later dynamic dependency resolution confined
to the system directory. The Windows native-quality gate derives and proves these exact production
flags for every producer.

**Amended 2026-09-10 — Linux x64 production qualification (#3451).** Linux stages the exact native
launcher and secure-read helper, the packaged supervisor entry point, Node.js, OpenCode, and USearch.
The exact staged tree must pass the real bubblewrap/unshare namespace-gateway proof from ADR-0043.
Its content-bound qualification receipt is signed with GitHub OIDC in the protected release
environment and is verified offline against Sigstore's embedded public trust root and the exact
repository, workflow, source commit, target, backend, and component digests on a fresh runner and at
point of use. Linux has no evaluation or unconfined fallback: missing namespace support or any stale,
partial, differently targeted, or differently attested evidence keeps the runtime unavailable.

**Amended 2026-10-23 — pinned ripgrep, never a run-time download (#3897).** OpenCode's `glob` and
`grep` tools and its file finder run ripgrep, which the runtime would otherwise resolve from `PATH`
and then download from GitHub on first use. The runtime lane is loopback-only below Full access and
customers sit behind firewalls, so an unprovisioned payload would lose search silently. Every
production ZIP therefore ships the identical upstream ripgrep 15.1.0 at `runtime/native/rg`
(`rg.exe` on Windows) with its MIT text at `runtime/licenses/ripgrep/LICENSE-MIT`. The approval table
(`packages/keiko-server/src/coding-runtime/ripgrepRuntime.ts`) pins, per target, the upstream archive
URL and SHA-256, the extracted executable's SHA-256 and the license digest, exactly as ADR-0164 D3
pins USearch; `npm run provision:ripgrep` fetches and verifies it, and portable staging verifies it
again. The manifest records it in a closed `nativeTools` section (never a second `nativeAddons`
entry, which every signing and qualification consumer pins to exactly one), duplicated in the
activation manifest and `reviewedBinding`. Platform signing covers the executable with the rest of
the payload and rebinds `shippedSha256` while `unsignedSha256` keeps the upstream identity. A staged
payload is smoked by actually running the executable outside `PATH` and the user's configuration.
Launch verifies the executable against the same pinned digest (or the activation-bound signed one)
through the same verifier before the runtime may use it, and puts only that verified directory on
the child `PATH` (and, for the native macOS profile, on the matching Seatbelt read allowlist). A
ripgrep that does not verify never blocks the run: search is degraded, the closed reason is recorded
by `coding-runtime.ripgrep.resolved`, and no path is logged. A degraded native launch also removes
every inherited `PATH` entry that provides an `rg` (and every empty or relative entry) from the child
`PATH` and from the matching read allowlist, so an unverified host ripgrep is never executed in the
pinned one's place; a mapped child inherits no `PATH` at all. The pinned OpenCode runtime has no
switch that disables its own ripgrep download: it looks for `rg` on `PATH`, then in its own `bin`
directory (`<run>/home/.local/share/opencode/bin`, since the run's `HOME` is private; a Windows run
with OpenCode's own tools has the short `<run>/d/opencode/bin`, because Git for Windows cannot create
the runtime's Undo record above 260 characters, amended 2026-12-23), then downloads. A degraded launch of every profile therefore places a
refusing `rg` placeholder in that private directory before the runtime starts (amended 2026-10-28):
the lookup ends there, search fails visibly with a fixed message, and no profile, Full access
included, fetches an unverified binary at run time. The pinned executable must still verify
(`npm run provision:ripgrep`, portable staging, the npm runtime package) for search to work. The npm runtime packages of ADR-0140 D2a
ship the same unmodified executable at the same paths (amended 2026-10-24), verified against the
same pinned digest at every launch. Details:
[`docs/qa/ripgrep-runtime-evidence.md`](../qa/ripgrep-runtime-evidence.md).

**Amended 2026-12-23 — a Windows run searches with Keiko (owner decision).** OpenCode's `grep` and
`glob` start `rg.exe`, which application control may refuse and which fails inside Keiko's Windows
sandbox. A Windows run with OpenCode's own tools therefore does not offer or allow them; it offers
Keiko's `keiko_repository_search` and `keiko_workspace_discover` instead, also to the read-only
explore subagent. That run looks for no ripgrep: `coding-runtime.ripgrep.resolved` records
`outcome=skipped`, `reason=keiko-search`, the refusing placeholder still ends the runtime's download
lookup, and the child `PATH` keeps every absolute entry, so the person's shell finds what it finds
standalone. macOS, Linux and the mapped profiles are unchanged.

There are exactly three pre-signing lanes, and a lane is a declaration the artifact carries in its
own manifest, never an argument a caller supplies:

1. **Plain staging** (`staging` / `unverified-staging`) — the default output of every manual
   dispatch. It is unsigned, unqualified, and **not activatable**: the runtime refuses it.
2. **Evaluation** (`evaluation` / `evaluation-unqualified`) — the explicitly requested, unsigned but
   **activatable** lane defined in D9. It never enters the signed production release bundle, and it
   is never published by default or as a side effect. It IS the payload of the explicitly labeled
   beta **prereleases** cut by `scripts/release-portable-prerelease.mjs` under the owner-approved
   0.3.0 beta program (owner decision, amended after v0.3.0-beta.0 shipped — the same amendment
   that governs the first-run mechanics in D9): draft-first, checksummed, provenance-pinned to the
   producing workflow run, superseded-chain-linked, and macOS-sealed since v0.3.0-beta.1.

   **Amended 2026-08-09 (issue #2802), for the public download program.** The same payload, cut by
   the same script under `--public-release`, is also the payload of Keiko's first public download
   release at the exact stable tag. Publication remains explicit and never a side effect: it is one
   deliberate invocation, the release-impact entry records the `evaluation` signing status, and the
   release notes state it. Three bounds keep this from widening into "unsigned is production":
   the release declares `oneClickEligible: false`, because the portable updater accepts only
   `production` / `verified-production` evidence and must keep doing so; `release-publish.mjs`
   verifies the published downloads against `keiko-portable-evaluation-manifest.json` and re-fetches
   every byte before npm learns the `latest` dist-tag; and D9's waiver list below is unchanged —
   signature, notarization and platform attestation stay waived, everything else stays mandatory.
   ADR-0121 D1 carries the matching amendment.
3. **Production** (`production` / `verified-production`) — the only lane that can produce a
   production-available runtime.

Neither of the first two can produce a production-available runtime, and neither can enter the
release bundle: assembly runs only from a stable-tag push and its own predicates still demand
`verified-production`.

The automatic managed-install copy remains the default first launch. Windows uses its user-local
managed root. Both macOS targets default to `/Applications/Keiko.app`. Explicit setup may attest a
dedicated user-owned local folder, including an external SSD, for ordinary app execution and
portable updates. Such a location does not qualify the optional Endpoint Security Coding backend.
A downloaded artifact never asks the customer to select a runtime or install location.

### D2 — Activation evidence is platform-anchored and component-bound

The outer release manifest remains the publication and update contract. Packaged first-run
activation uses a smaller, closed runtime attestation whose identity contains only:

- schema and qualification-suite versions;
- target and source commit;
- supervisor backend and protocol identity;
- exact shipped supervisor, secure-read, OpenCode payload, native-addon, Node.js executable, and
  primary-launcher digests;
- the qualification result; and
- content-free platform evidence flags.

The attestation does not contain the enclosing ZIP digest and does not trust setup or update
metadata as execution authority.

On Windows, a dedicated Authenticode-signed attestation executable emits the closed document. Its
signature is verified independently at point of use, and its component digests must match files
opened from the attested managed root. The attestation is generated only after the exact shipped
supervisor passes the complete Job Object qualification on a fresh Windows runner; signing and
qualification order is part of the release gate.

On macOS, the closed attestation is a sealed app resource. It is written after the exact target
supervisor and system extension pass qualification and before the outer `Keiko.app` Developer ID
signature. Point-of-use verification requires the outer code-resource seal, nested code
signatures, notarization/stapling assessment, exact team identity, required entitlements, and exact
component digests. A copied JSON file outside those trust anchors is never sufficient.

On Linux, the closed v2 receipt is bound to the exact staged activation manifest, supervisor,
secure-read helper, OpenCode payload, `Keiko` launcher, Node.js executable, and USearch native
addon. The activation projection carries the reviewed native-addon identity and shipped digest;
the receipt additionally binds the actual launcher's and Node.js executable's staged bytes. A
Sigstore bundle created through GitHub OIDC anchors the receipt to the protected `portable-assets`
workflow identity and source commit. Production discovery accepts that identity only at a stable
tag (`portable-assets.yml@refs/tags/v<major>.<minor>.<patch>`). Since #4851 no release signs a Linux
receipt, and #4854 removed the signing and rehearsal tooling; discovery still verifies archives that
earlier releases shipped. Immediately before admitting the runtime, production
discovery reopens each fixed, contained, regular single-link file and compares its SHA-256 digest
with that offline-verified receipt. No network result, mutable key file, caller Boolean, unsigned
receipt, legacy Linux receipt, or post-qualification byte replacement can authorize activation.

Stale, malformed, failed, differently targeted, differently signed, differently hashed, or
unsealed evidence returns `runtime-unqualified`.

### D3 — Windows uses the shipped Job Object supervisor

The existing KRP1/KRC1/KRS1 native supervisor is staged as
`runtime/native/keiko-runtime-supervisor.exe`. It creates the runtime suspended, assigns it to a
named Job Object configured with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`, observes the Job Object
completion port, and resumes only after assignment. Stop, takeover, crash, shutdown, and update
revoke authority before terminating the Job Object. A reusable slot requires the
`ACTIVE_PROCESS_ZERO` accounting proof. Every supervised tree ends with its root: once the root
has exited, the supervisor terminates what is left in the job and reports the root's exit code, as
macOS stops the scope when its root is reaped (ADR-0043 D21, #4496; runtime 1.1.9 onward).

The production qualification executes the exact shipped helper against a root process that creates
a descendant, proves both exit after supervisor termination, proves control-channel loss fails
closed, and binds the passing result into the signed activation attestation. Source-only or
separately compiled fixture success cannot activate a customer install.

At point of use, Windows invokes only the fixed system PowerShell path with a closed environment,
validates both `Keiko.exe` and the attestation carrier through Authenticode, and requires their
verified leaf signer identities to match before the carrier may emit a receipt. This same-release
comparison preserves Azure's short-lived certificate rotation model: it does not pin a leaf
thumbprint, public key, or subject in repository content.

_Amended 2026-11-19 by ADR-0043 D21 (#4068): the broker is retired._ The same supervisor image
confines every Windows launch itself, as the signed-in standard user in an AppContainer without
network capability, reaching the attested loopback ports through a named-pipe relay. The
self-contained release unit therefore needs no service: `keiko start` installs and repairs nothing,
the Workbench offers no Repair, and the supervisor's verified pin is the only Windows precondition
(`gateway-service-unqualified` when it is missing). A person never runs a separate step after
installing or updating. A machine carrying the 1.5.x `KeikoRuntimeGateway` service removes it with
`keiko gateway-service uninstall`; a full `keiko uninstall` leaves the machine-wide service in place.

A run with OpenCode's own tools confined this way offers no Undo (amended 2026-12-24). The server
says so on the revert state (`unavailable: "windows"`) once a settled turn changed files and
keeps saying so for the completed run. That run is not held: it settles and stops like any run without
Undo. An Undo request is refused as `nothing-to-undo`.

Measured (run 51508382945, unless another source is named):

- In the sandbox, starting git with stdin `ignore` fails with `EPERM`.
- In the sandbox, the git commands that do start end with access-denied.
- Unconfined, all of these commands succeed.
- OpenCode 2.5.1 treats a failing `rev-parse` as "no Git project" (read from its source).
- Keiko 1.8.0 offers no Undo on Windows (read from its code).

Inferred, not measured: the AppContainer cannot open the null device, which `ignore` needs.

Decision (2026-12-24): a sandboxed run offers no Undo. Keiko does not patch OpenCode and keeps no
Undo record of its own. Each OpenCode upgrade retests this
([`docs/coding-runtime/opencode-upgrade.md`](../coding-runtime/opencode-upgrade.md)).

OpenCode 2.6.7 can throw `EPERM` while looking up an inaccessible executable on `PATH`, before
Git's own execution and directory-project fallback. The relayed Windows launch filters the
search path using its existing grants (ADR-0043 D21). When Git is unavailable, OpenCode opens a
directory project. Its Git-based discovery, history and snapshots require usable Git. The existing
Workbench notice covers the sandboxed run's unavailable Undo.

### D4 — macOS uses an entitled Endpoint Security System Extension

Each macOS app contains one target-architecture system extension under the canonical app-bundle
system-extension location. The extension:

- observes fork, exec, and exit events through Endpoint Security;
- associates descendants with the server-minted recovery handle from the first admitted spawn;
- rejects an unknown, replayed, expired, or already stopping handle;
- prevents new admitted execs after authority revocation;
- tracks and terminates the complete observed descendant set;
- emits content-free launch and zero-live-descendant proofs over an authenticated local native
  channel; and
- fails closed on queue loss, event loss, client disconnect, identity mismatch, or incomplete exit
  proof.

The macOS supervisor never substitutes a shell, inherited session, or process group for that proof.
The qualification fixture creates descendants across fork and exec, exercises stop and abrupt
control-channel loss, and requires the system extension to prove zero live descendants.

Reconciliation cannot infer an empty tree from an unknown handle or a lost in-memory session
inventory. Unknown and non-owner handles receive the same observation refusal, while an existing
live owner retains its distinct already-active response. Only the existing observed zero-live
path may emit an empty-tree proof; monitor restart or missing state does not establish it.

The monitor establishes a per-client sequence baseline before accepting ARM. It reads Apple's
`global_seq_num` only when the message version exposes it (version four or later), and subsequent
events must advance by exactly one. Missing, repeated, reversed or exhausted sequence values,
or unavailable sequence fields, irreversibly invalidate that monitor instance's observation
authority. The existing count-only diagnostic records the closed failure reason and counters;
active clients receive the existing observation-error response. Every zero-live reply site is
guarded, including stop and disconnect, and new ARM requests refuse after loss. A subsequent
apparently contiguous event cannot restore the missing inventory. Startup cannot overwrite an
observed failed state with active. Routine event tracking and unrelated exec policy retain their
existing behavior; this refusal does not prove that an unobserved descendant was terminated.
Native recovery, generation transfer and real Endpoint Security qualification remain separate
requirements, including after monitor restart.

Stop and socket EOF are not event-queue barriers. An armed session with no observed root retains
its pending ownership; it cannot emit ZERO_LIVE merely because the current inventory is empty.
Root observation or the matching supervisor EXIT, together with intact event continuity, establishes
the observation boundary. A disconnected session is retired only after that supervisor EXIT and
the final observed descendant EXIT, including failed-spawn sessions that never produced a child.

Observed process membership copies audit tokens and matches PID plus PID version. NOTIFY_EXEC
updates the stored pre-exec identity to its actual post-exec target before further fork, exec or
exit handling. Every stop, late-fork and inventory-exhaustion signal uses the token-bound libproc
SPI, with no numeric-PID fallback. ESRCH is not exit evidence: it may mean an exec notification is
pending. Other signaling refusals invalidate the session's proof; both decisions have bounded,
body-free native diagnostics. The SPI is private and subject to OS compatibility qualification;
current-SDK linkage and a fixture-owned kernel signal test do not qualify every supported OS.
Initial peer admission captures one credential-checked audit token and verifies its code/team
before waiting for a frame. That preflight may reject but cannot authorize allocation. After the
complete bounded frame arrives, the same exact token is checked again and passed to allocation.
The public `kSecGuestAttributeAudit` CFData binds both Security guest checks to PID plus PID version;
a numeric-PID lookup or a later token lookup cannot substitute another generation. Missing or
stale identity, invalid signature and foreign-team code refuse through the existing diagnostic.
The first frame has a total five-second monotonic deadline, including fragmented reads and EINTR;
SO_RCVTIMEO alone is an inactivity timer and cannot establish that bound. Later session control
reads retain their existing long-lived behavior. The connection-slot limit is unchanged.
A fixture-owned actual kernel-token code lookup confirms generation refusal on the measured host
only; it does not qualify signed Endpoint Security integration on every supported system.
LOCAL_PEERTOKEN supplies a current PID token, not an immutable connect-time peer certificate.
Existing credentials and code admission remain required, and full peer-lifetime authentication
remains a separate qualification requirement. ARM refuses an identity still owned by another
session; this safety refusal does not implement working update-generation ownership transfer.

The activation manager submits exactly Keiko's bundled extension through Apple's SystemExtensions
framework and keeps the request alive while local-user approval is pending. After system-extension
activation, the monitor reports a closed `needs-full-disk-access` state when `es_new_client`
returns Apple's `ES_NEW_CLIENT_RESULT_ERR_NOT_PERMITTED`. Keiko opens Apple's documented Full Disk
Access settings page once, continues polling, and the process guard takes effect when
the monitor becomes `active`. MDM-preapproved machines skip these prompts.

The system extension is an optional process guard on a signed install, not a precondition for
starting. When it cannot start or become `active` within the launcher's eight-second availability
window (rejection, replacement deferral, entitlement absence, TCC denial or activation failure),
portable launch reports the closed `guard-unavailable` state, starts the BFF and UI, and the
Workbench verifies Seatbelt isolation at run start (D9, ADR-0043 D23). A signature-probe failure
or an invalid manager file still refuses launch (`unavailable`). Keiko cannot approve either
permission on the user's behalf.

**Orphaned trees are reaped by the platform owners, not by a server-side recovery port (#4106).**
The unused `createNativeRuntimeRecoveryPort` (`--reconcile` by persisted handle) was deleted with
its tests rather than wired into startup reconciliation. A tree outlives neither the server nor the
supervisor: the Linux supervisor kills the namespace init through its pidfd on control-channel loss
and the init exits on lease loss (`keiko_runtime_supervisor.c`, `supervise`/`clear_generation`/
`run_init`); the Windows Job Object carries `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` and is terminated on
control loss, so the kernel closes it with the supervisor (D3); the macOS monitor retires the session
and fans out a token-bound SIGKILL when the supervisor's connection closes (`close_session`,
`stop_session`). Startup reconciliation therefore only marks unsettled runs `recovery-required`
and never needs to reap a process tree. A future defense-in-depth recovery port needs a failing
qualification that a tree survives both deaths first.

### D5 — Packaged secure-read is constructed from the same trust root

Production composition resolves the secure-read helper by name from the closed runtime attestation,
opens it without following links or reparse points, verifies stable file identity and exact bytes,
and verifies its platform trust evidence at every admitted read. On macOS, the verified app resource
seal proves the containing immutable resource tree. On Windows, the signed attestation's exact
helper digest plus independent Authenticode verification supplies the equivalent point-of-use
binding. The helper's verified signer identity must match the independently verified primary
`Keiko.exe` launcher identity on every admitted read. On Linux, the offline-verified OIDC receipt
binds the helper digest and supervisor source identity to the same exact qualified payload; a
different signature kind, workflow identity, receipt, helper, or source tree is rejected.

The process port uses the fixed helper path, empty environment, no shell, no caller-controlled
arguments, and a server-owned safe working directory. An invalid binding or failed point-of-use
verification keeps the read closed.

For Coding Workbench only on Windows and macOS, a known missing or policy-refused reader selects
the workspace package's contained descriptor for text. On macOS, a creation refusal for a verified
reader takes the same path after a second verification.

On Windows x64, discovery of a missing executable requires the bound file to be absent under
intact directories. A creation error alone does not prove this. For a present, verified reader,
a probe closes stdin without sending a frame and expects the fixed empty-request reply. An exit
without a reply or an unrecognized reply is remembered for that file identity and version.
A verified reader whose creation was refused with `UNKNOWN`, `EACCES` or `EPERM` uses the contained
descriptor for that request, including if the refusal occurred after a successful probe. No process
was created and it received no request. The creation refusal is not remembered. While a probe
is still waiting, each read may use the contained descriptor while the probe is observed separately.
The installation is checked again before fallback. A pipe or resource fault, a failed verification,
an interrupted request, an invalid reply to a file request, cancellation or a read deadline keeps
the read closed.

The Windows contained read requires the canonical local spelling, a bounded regular file with one
link, matching descriptor metadata, and the same parent lineage and canonical name after the read.
The lexical check excludes device, alternate stream and UNC paths. The native canonical name also
exposes drive mappings that resolve to UNC paths. Node opens by pathname, leaving a gap between the
checks and the opening for a concurrent filesystem change. Content is released only after the
descriptor and later path checks agree. The native reader can enforce the boundary while opening.

The Windows text reader has no native folder listing. The server may list the fixed Markdown
source folders under the same deny list, no-link walk and live run binding as its other contained
reads, with the existing entry limit and deadlines. The project-item notice uses that listing
to tell the person which items the run cannot take. When the verified Windows reader supports only
text, native Workbench startup also uses those folder entries as candidate paths. Each definition
needs an independent verified secure text read in the current run and must pass the repository
item sanitizer before Keiko materializes a copy. A failed read refuses the definition without
falling back to a contained read. Only Markdown definitions can be admitted on this path. Verified
reads of the fixed project config files preserve existing agent restrictions. The run must still
own the workspace when copies are published. Entries from the contained listing stay in the scanner.
Beside a working text-only reader, byte, range, information and every other listing request stay
unavailable. The notice can still get names when the reader is missing.

A folder exchanged and restored during the listing can show foreign names. Each candidate
still needs its own descriptor-bound read before any content is admitted. The candidate listing
confers no authority and adds no model tool.

A Windows verification step can use its attested supervisor without the reader. The npm step
checks the native layout and attests the supervisor and any selected step Node.js. It never
loads the reader. Native MCP requires its own verified Windows process owner before an
npm copy can participate in selection. Neither
consumer may run an unverified helper.

The server retains the deny list, live run binding before and after the operation, complete byte
limit, no-follow path checks and rejection of hard links. Text is decoded as strict UTF-8.
Text snapshots retain the descriptor's size and modification time. A definitive Windows probe
refusal, an eligible creation refusal from the probe, or a waiting probe also admits regular-file
metadata and raw bytes within the same full-file size limit.
These calls use the same verified descriptor and recheck the run before returning results.
The same fallback permits bounded directory listings. It compares bigint identifiers and times
for the directory and every parent up to the canonical workspace root before and after the
listing. Node's directory stream exposes no opened directory identity. A folder exchanged and
restored wholly during that interval can expose foreign names, and any later file read still
has to prove the file on its own descriptor before releasing content.

### D6 — OpenCode is mandatory and remains behind Keiko

Every production target contains exactly one approved OpenCode-compatible runtime. Production
discovery rejects zero, multiple, unapproved, stale, or tampered payloads. OpenCode receives no
provider credential and no unrestricted provider endpoint. All model traffic is capability-bound
to Keiko's loopback Model Gateway; the gateway remains the only package permitted to load provider
SDKs and credentials.

OpenCode knows exactly one provider, the gateway-bound `keiko-runtime`, and one model. Which
upstream serves it (LiteLLM, Azure or a later one) is the gateway's concern and invisible to the
runtime. Because the pinned runtime otherwise lists OpenCode's hosted free models and
discovers local model servers such as Ollama on their default loopback ports, every launch binds
the producer's own provider policy (`provider.use` denied for `*`, allowed for `keiko-runtime`) on
the server-owned configuration layer and sets `OPENCODE_DISABLE_FREE_MODELS` and
`OPENCODE_DISABLE_MODELS_FETCH`. The runtime's catalog then lists the gateway model alone (real
binary under the Seatbelt profile), and `coding-runtime.provider-policy.bound` records the binding
of every prepared run.

Codex subscription activation remains disabled for this release. No missing OpenCode prerequisite
falls back to Codex, a globally installed executable, `PATH`, npm, a network download, or a
development payload.

This prohibition is about FALLBACK, and it stands unchanged. The D9 evaluation payload is not a
fallback: it is the same review-approved OpenCode payload, staged by the same producer, verified by
the same digests, and reached only because the artifact itself declares that lane. Nothing about a
missing or failing prerequisite can select it, and no lane is chosen after another one fails.

### D7 — The selected mode controls run authority

The installed **Coding Workbench** deployment ceiling defaults to `autonomous-delivery`, making all three existing
Coding Workbench modes available without further setup. **Ask for approval** remains the default
selected mode. A local human can select **Supervised workspace** or **Full access** in the
authenticated composer; the selected mode bounds each new run. Setup, system-extension approval,
model configuration, runtime qualification, and successful first launch never silently select a
wider mode. An explicitly configured narrower deployment ceiling still clamps the selection, and
invalid explicit configuration fails closed to **Ask for approval**.

This owner decision (2026-09-27) intentionally honors an existing human Coding mode selection when
it becomes available. It does not widen Memory: production composition retains the previously
configured Memory ceiling or `governed-assist` when absent. Legacy capture calls, the policy
projection and standing maintenance all consume that Memory ceiling, which still bounds Memory's
mode and standing maintenance. Since #4206 it no longer decides whether a routine fact waits for
review: only an explicitly configured `governed-assist` ceiling holds routine facts for review
(ADR-0146 D2).

The three existing modes and their monotonic stricter-wins policy remain the only authority model.

### D8 — Release and first-run claims are executable gates

Before a production artifact can enter the exact-four bundle:

1. native compiler/analyzer and protocol tests pass for the target;
2. the exact staged supervisor, secure-read helper, OpenCode payload, attestation carrier, and
   macOS extension are inventoried;
3. every native executable is signed, and macOS nested bundles are signed leaf-to-root with exact
   role-specific entitlements;
4. the exact shipped backend passes descendant containment and reap qualification on a fresh native
   runner;
5. the activation attestation is generated and sealed by the platform trust anchor;
6. the rebuilt archive, outer manifest, SBOM, provenance, and release-impact binding are
   re-derived and verified;
7. a clean disposable extraction performs automatic managed installation without network or
   developer tooling;
8. Linux proves launcher and secure-read native quality, production discovery, and real
   namespace-gateway isolation on the exact sealed bytes;
9. both macOS targets prove installation and execution from `/Applications`, System Extension
   activation, Full Disk Access handling, and automatic continuation after approval; and
10. production discovery proves either an available closed runtime or the exact expected
   content-free macOS approval state.

The checks run with signing credentials removed before payload execution. A qualification job may
produce evidence but cannot publish or widen a manifest. Assembly still requires all four exact
targets from one commit and one successful stable-tag workflow.

**Amended 2026-09-23 — customer-shape Workbench publish gate (#3594).** The npm publish job
stages the candidate package, installs it in a clean Yarn 4.9.1 project, starts its packaged CLI,
and drives a browser Workbench turn in **Ask for approval** against a synthetic repository with a
non-GitHub origin. A local LiteLLM/vLLM twin rejects optional streaming usage metadata with HTTP
400 and emits `content: null`, keep-alive comments, and no usage in its answer stream. Publishing
requires a visible assistant answer and body-free activity evidence for request validation and
the bounded compatibility retry. The twin carries no customer data or credentials. This gate
checks the published package path in addition to the target-specific portable activation checks;
it does not grant runtime authority or change the approved OpenCode payload.

### D9 — One explicitly declared, unsigned evaluation lane may activate

Keiko ships a portable EVALUATION build in which the bundled OpenCode sidecar actually runs without
Apple or Microsoft code signing. The lane exists because platform signing credentials are a
procurement dependency, and a product that cannot be exercised at all until they land cannot be
evaluated at all.

**How it is entered.** A manual evaluation uses `workflow_dispatch` with
`evaluation_build: true`, which appends one bare `--evaluation-build` flag. A stable tag uses the
separate bare `--release-build` flag; it writes the same honest native-verification state and also
sets the outer updater predicate `releaseTrustRequired: true`. There is no environment variable,
default, or checkout marker that can select either lane. The producer writes
`evaluation` / `evaluation-unqualified`
plus the reason codes `evaluation-artifact` and `evaluation-unsigned-allowed` in all four places it
declares a lane — the manifest security block, every sidecar signing block, every native-helper
signing block, and the native addon — and stamps the activation document's `trustAnchor` as
`evaluation-unqualified`. A manifest that declares the lane in some of those places and not others
is rejected by the schema, and an artifact whose activation document is incoherent across those
blocks is refused at discovery.

For macOS portable updates, ADR-0121 D7 authenticates the complete release manifest and the exact
sidecar payload independently of Apple signing. Both preflight and staging verify that signature
before admitting declared negative Apple evidence. The unauthenticated evaluation update path
remains refused, and this admission never turns negative platform-signature or Coding qualification
evidence into a positive claim. The runtime activation entry point retains its separate defaults.

**Exactly what is waived — and nothing else.** The lane waives the platform signature,
notarization and platform-attestation gates. It waives nothing else:

| Stays mandatory on the evaluation lane                             |
| ------------------------------------------------------------------ |
| `payloadSha256` (recomputed directory-tree digest, at discovery and again at launch) |
| `sizeBytes` shape, `payloadRootPath` equality and safe-relative form |
| `executablePath` containment under the payload root                 |
| `shippedExecutableSha256`, `shippedExecutableTreeAlgorithm`, `shippedExecutableTreeSha256` |
| the exact 11-key sidecar signing set and the target's `signatureKind` |
| license and SBOM evidence path containment plus digests             |
| the complete portable provenance pin (upstream identity, adapter identity, protocol-schema digest, redistribution approval, archive target and digest) |
| both native-helper digests and byte lengths, re-hashed from disk    |
| the closed 12-key secure-read helper shape, its KSR1/KSS1 protocol pin, source commit/path/tree pin, size ceiling and SBOM bom-ref binding |
| the point-of-use same-identity open, link-count and metadata equality, and full re-hash of every byte read |

A complete point-of-use verification vouches for the helper's exact file identity (device, inode,
size, mtime, ctime, link count; one `lstat`, no read) for at most 60 seconds. Every governed read
re-proves that identity and the symlink-free path; any difference, an elapsed verdict, a platform
without the stat, or any refusal takes the complete verification again and clears the verdict, so a
replaced helper is never served from a cache. The proof itself is unchanged.

The waived platform booleans are **asserted present and FALSE**, never skipped. A signing or
security block that omits `verificationChecks`, or asserts any single platform check, or claims
`signatureVerified`, is refused — a half-truthful mix is not a lane.

**What is genuinely given up.** On **macOS** the Endpoint Security system extension is not active:
it requires an Apple-entitled, notarized, user-approved install. The runtime therefore declares the
`macos-app-sandbox` backend and spawns through the dev-lane process backend rather than claiming an
Endpoint Security containment it does not have. Descendants are ended through the run's Seatbelt
sandbox instance instead (amended 2026-11-22, #4521; `darwinRuntimeDescendants.ts`): when the
runtime ends, a member inside the run's sandbox identifies every remaining process of that instance,
including one that left the process group, started a new session or was adopted by launchd, and the
sweep ends them until the kernel answers that none remains. An end it cannot prove is recorded as
unproven, never as clean (`coding-runtime.descendants.swept`). A run that changed nothing ends its
runtime when it settles. One that changed files keeps it for the undo window (#3904 AC3), and what
its shell started lives with it; the next run, Stop, takeover, the window's end, a crash or Keiko's
shutdown ends the runtime and with it every process of its tree. The macOS native boundary lane
proves both paths from a run's shell for a process that ignores SIGHUP, a double fork, a new
session and a file watcher. On **Windows** the Job Object supervisor
needs no signature, so the native backend and its `windows-job-object` containment are unchanged
and real. No integrity guarantee is given up on either platform; what is given up is platform
provenance on both, and the Endpoint Security layer on macOS only.

**How an unsigned install launches at all (first-run mechanics).** Amended after v0.3.0-beta.0
shipped: its first customer double-click found three dead ends, each of which is now governed here.

1. *Launch-time containment activation follows the platform anchor, not the artifact.* `portable
   launch` on macOS asks the platform's own verifier — the same release-signature probe that guards
   the lane downgrade above — whether the install carries a release signature. On a signed
   install, only the root-owned immutable manager can request activation. If that optional guard
   cannot start or become active within the launcher's eight-second availability window, portable
   launch proceeds without terminating the manager, which keeps owning the bounded permission flow,
   and the Workbench verifies Seatbelt isolation at run start (ADR-0043 D23). That Seatbelt
   fallback has no Endpoint Security process-exit proof; on the `keiko-native` profile it keeps the
   sampled memory and process bounds of ADR-0043 D23, and `keiko-gateway` has none there. A signature-probe failure or an invalid manager file
   still refuses launch. Unsigned: activation is **waived** (`waived-unsigned`), because an Endpoint
   Security extension can never load without an Apple-entitled signature, and requiring it turned
   an impossible precondition into a permanent, silent launch failure. The waiver is announced on
   stdout, and the declared-lane honesty (`functional-not-platform-qualified`) is unchanged. The
   anchor deliberately stays outside the artifact: a declaration file must not be able to waive the
   verification that would detect its own rewrite.
2. *The staged app bundle carries an ad-hoc resource seal.* Every Mach-O ships individually
   signed, but Gatekeeper judges the bundle: a signed main executable inside a seal-less bundle is
   reported as "damaged" — a verdict with **no** "Open Anyway" recovery at all. The staging
   producer therefore seals `Keiko.app` ad-hoc (asserting no author, making the bundle internally
   consistent) after the final activation-manifest write, and runs `codesign --verify --deep
   --strict` as the last payload-affecting step so any later mutation fails staging instead of the
   customer journey. Sealing is inside-out: the arm64 linker ad-hoc signs every Mach-O at link
   time but the x86_64 one does not, and `codesign` refuses to seal over unsigned subcomponents,
   so the nested system-extension bundle and the extension manager are ad-hoc signed first
   (digest-safe: both are bound by the outer seal and the install-time identity, computed after
   this step). The Developer ID lane later replaces all of these seals with real signatures.
3. *A double-click failure is visible.* The native launcher marks its child tree with
   `KEIKO_PORTABLE_UI_LAUNCH=1`; only under that exact marker does a failed portable setup or
   launch raise a native alert carrying the recorded stderr reason. Terminals, CI and test runners
   never set the marker — a TTY heuristic is explicitly rejected, since it cannot tell a Finder
   launch from a test runner exercising failure paths.
4. *A pristine same-path install is adopted, never refused (owner decision, platform-neutral).*
   The canonical install gesture moves the bundle to the managed location BEFORE the first launch.
   When the portable root IS the managed root, no registration of any status exists, and the root
   passes the complete portable-root validation, setup attests it in place and launches. The
   original same-path pin (#2966) is relocated, not relaxed: adoption over an EXISTING
   registration stays refused — re-binding a recorded install identity to different bytes at the
   same path is exactly the shape of post-attestation tampering — and an unvalidated root records
   a failure and is never attested.

**How the runtime identity stays bound.** No platform seal binds the evaluation activation document.
Its only bindings are its own internal consistency, the disk re-hash of both native helpers, and the
sidecar payload re-inspection at discovery AND again at launch. The synthesized qualification
receipt is computed over the complete qualification binding — target, source commit, activation
manifest digest, supervisor digest, secure-read digest and sidecar payload digest — so a swapped
supervisor binary still changes the runtime identity. It is deliberately NOT routed through the
platform receipt parser, which would force a macOS receipt to assert `macos-endpoint-security`: a
forged containment claim.

For Windows broker admission, internal consistency is insufficient (#4404, owner-authorized repair
2026-11-16). The published 1.5.0 runtime's exact native-helper digests and sizes are additionally
compiled into the existing runtime-approvals owner, alongside its current OpenCode tree, adapter,
protocol, license and SBOM pins. The source artifact was authenticated using the existing portable
release key and matched against the actual installed bytes; no mutable manifest approves itself.
Only a complete match yields the D19 broker pin. This adds an independent artifact identity to the
evaluation path; it does not turn `signatureVerified` or `qualificationVerified` true, supply an
Authenticode chain, relax the signed-install downgrade guard or change the runtime evidence class.
The CLI reports `portable-evaluation`, and the existing broker-state Activity Log records its origin,
helper digest and functional evidence class. The previously published 1.5.0 code is not changed by
this source fix, and native platform qualification remains separate from functional acceptance.

**`SecureWorkspaceTextReadArtifact.signed` is a structural artifact-shape literal, not a signature
claim.** It means "this record is the verified artifact identity". The artifact validator requires
it truthy before the point-of-use verifier runs at all, so setting it `false` on this lane would
silently disable every workspace read with no diagnostic. It stays `true` on every lane; ADR-0140's
dev lane sets it `true` on an ad-hoc-signed helper for the same reason.

**Dispatch output is never promotable; stable release-trust output is.** An ordinary or evaluation
dispatch carries no release signature and cannot reach assembly or publication. A stable-tag build
may be promoted only after the protected publisher binds its final GitHub release/asset identities
and adds a valid, unexpired Keiko Ed25519 manifest signature as defined by ADR-0121 D7. Preflight and
staging reverify that signature and every unchanged digest/provenance/containment predicate. This
does not relabel native evidence: the sidecar remains `evaluation-unqualified` and macOS keeps the
weaker honestly declared containment until optional native qualification exists.

**It is never silently green.** The readiness contract carries `runtimeEvidenceClass`, REQUIRED
whenever `runtimeAvailable` is true, and the evaluation lane reports ADR-0140's existing
`functional-not-platform-qualified`. Every server-side default along that path resolves to the weak
value, so an unthreaded path degrades to "unverified" and never to "verified". The header pill, the
Coding Workbench information panel, the run status's readiness details and the bootstrap setup
screen all state plainly that the runtime is an unverified evaluation runtime; none of them renders
it as plain green. This is the class audit finding F-01 closed, and it must not be reintroduced.
Since #3904 an available runtime's readiness also carries the optional `runtimeVersion` facts: the
verified upstream OpenCode version, the version this Keiko build pins, and the closed origin of the
runtime (`portable-release`, `npm-runtime-package`, `dev-checkout`). The validator refuses them
while the runtime is unavailable, and an absent value reads as "not reported", never as a version.
The Workbench information panel shows them beside the latest Keiko release the existing update
preflight reports; a version that differs from the pin is shown as a warning, not hidden. These
facts describe the activated runtime only; they grant no update or install authority.
Since #3873 the run status's live region announces the run's own state and revision first, and the
readiness facts — this one included — sit in its collapsed readiness details, which assistive
technology can open; the details never state a plain "Runtime ready." for an evaluation runtime.
The facts that say a part of the Workbench is missing or failing (an unpaired window, an
unavailable or failed model source, workspace, runtime or authentication) are the exception: they
follow the run's own sentence inside the same polite, atomic live region — visible text, and
announced by the setup layout's screen-reader-only copy of that sentence as well — so an
unavailable runtime is never announced to no one. Moving every fact into the collapsed details had
done exactly that; an evaluation runtime is not such a fact and stays in the details alone.

## Consequences

- A customer artifact has no hidden Node.js, npm, OpenCode, supervisor, receipt, or secure-read
  download step.
- The packaged runtime exposes exactly one autonomous coding-delivery authority path. Issue #2958
  deleted the unmounted pre-ADR-0137 `autonomousDelivery{Routes,Policy,ApprovalStore}` scaffolding
  and the unmounted `handleEditorAgentAuthority`, so a release artifact cannot ship a second,
  browser-authored authority front door alongside `CODING_RUNTIME_ROUTE_GROUP` and the Git-delivery
  admission and approval store that ADR-0137 makes normative.
- Fresh installs no longer depend on update-only metadata.
- Linux x64 activation is tied to the exact OIDC-attested receipt and real namespace-gateway proof;
  absence of either namespace backend refuses before spawn.
- Windows activation is tied to the exact shipped Job Object backend instead of a writable JSON
  receipt.
- A release-signed macOS install explicitly pays the one-time administrator, System Extension, and
  Full Disk Access approval cost when those permissions are not preapproved. Without them it starts
  without the process guard, and the Workbench verifies Seatbelt isolation at run start (D4). An unsigned D9 evaluation install waives that
  activation (`waived-unsigned`) because the platform itself rules the extension out; it starts
  with the weaker, honestly declared containment instead.
- A future Keiko Native distribution may replace the portable host and onboarding surface, but it
  cannot weaken the same Endpoint Security entitlement, user/MDM approval, tree ownership, Model
  Gateway, or authority invariants.
- Platform-vendor-qualified macOS artifacts still require Apple Developer ID and the separately
  granted Endpoint Security entitlement. Stable Keiko releases do not: they may publish and update
  with platform-neutral ADR-0121 D7 release trust while retaining weaker, honestly declared macOS
  process containment. They must never be presented as Apple-notarized or Endpoint
  Security-qualified when those proofs are absent.
- An evaluation build is honest about being one, everywhere an operator can see it: the artifact
  name, the manifest lane, the activation trust anchor, the readiness projection, and four UI
  surfaces.

## Alternatives rejected

- **Ship the existing ZIP and document `npm install` or a global OpenCode executable.** This
  violates the self-contained customer contract and makes local machine state execution authority.
- **Trust `.portable/runtime-supervisor-qualification.json`.** A customer or attacker can replace a
  plain adjacent JSON file; shape validation is not provenance.
- **Put the ZIP digest inside its own receipt.** This is self-referential and has no stable fixed
  point.
- **Use a POSIX process group on macOS.** ADR-0137 already rejects inherited group membership as
  descendant-ownership proof.
- **Treat notarization as Endpoint Security authorization.** Notarization and the Endpoint Security
  entitlement are distinct, and macOS or MDM still controls extension activation.
- **Enable the development lane in packaged installs.** Still rejected. ADR-0140 structurally
  forbids it — `discoverDevLaneOpenCode` refuses the moment a packaged setup manifest exists — and
  its weaker evidence class cannot satisfy a customer release. The D9 evaluation lane is NOT that
  alternative and is not confined the same way. The dev lane is gated by an environment token plus
  structural checkout markers on a developer's working copy, and it synthesizes its own payload
  metadata from local files. The evaluation lane is a declaration a PACKAGED artifact carries in
  its own manifest, written only when a release explicitly requests it, carrying the complete
  integrity evidence set of a production artifact — every digest, size, containment, license, SBOM
  and provenance predicate — and differing from production only in the platform signature it never
  claims to have.
- **Reuse the existing `development`/`pull-request` lane instead of adding a third.** Rejected for
  three independent reasons. The manifest schema validated the shipped-executable digests only under
  the production policy, so that lane would ship the three digests the runtime demands and never
  check them. Every routine CI pull-request artifact already carries that lane, so teaching the
  runtime to activate it would promote EVERY pull-request build into an activating runtime and make
  "only when explicitly requested" unenforceable. And an operator reading `unsigned-non-production`
  in a shipped bundle learns nothing about evaluation. The machinery is reused; the lane is not.
- **Auto-select Full access after successful setup.** Installation state is not human authorization
  and may never select a wider run mode or override an explicit narrower deployment ceiling.
  D7 defines Coding availability; successful installation is not a separate authority grant.

## Version History

| Version | Date       | Change |
| ------- | ---------- | ------ |
| 1.0     | 2026-07-27 | Accepted the self-contained release-qualified Coding Workbench runtime. |
| 1.1     | 2026-09-03 | Recorded the D1 Windows native-helper packaging amendment: `/MT` statically links the CRT while `/DEPENDENTLOADFLAG:0x800` and fail-closed DLL-directory initialization retain the DLL-planting defense. |
| 1.2     | 2026-09-10 | Allowed stable unsigned native payloads to use ADR-0121 D7 platform-neutral release trust without claiming native qualification; dispatch artifacts remain unpublishable. |
| 1.2     | 2026-09-10 | Added the production-only `linux-x64` runtime target, offline GitHub-OIDC Sigstore qualification, exact component/source binding, fresh-runner re-verification, and namespace-gateway activation. |
| 1.3     | 2026-09-10 | Closed the Linux launch-path binding for Issue #3451: receipt schema v2 and production discovery now bind and rehash the launcher, Node.js executable, and USearch addon in addition to the existing activation, helper, and sidecar evidence. |
| 1.4     | 2026-09-10 | Allowed stable Windows and macOS payloads to use ADR-0121 D7 platform-neutral release trust without claiming native qualification; dispatch artifacts remain unpublishable. |
| 1.5     | 2026-09-14 | Recorded the ADR-0177 rehearsal identity for the Linux receipt: `@refs/heads/dev` signatures verify only in the Linux signing tool's rehearsal lane, never in production discovery. |
| 1.6     | 2026-10-23 | Pinned OpenCode 2.1.4 and introduced the one version boundary (`opencodeRuntimeVersions.ts`, #3908): every producer-derived identity (tag, commit, raw schema digest, structural protocol-surface digest) is resolved from the discovered runtime's approved version, the already published npm runtime packages keep their own previous identity until packages built from the current pin replace them, and D6 continues to forbid any fallback outside the approved set. |
| 1.7     | 2026-10-23 | Shipped the pinned ripgrep 15.1.0 executable and MIT license in every production ZIP (`nativeTools`, `runtime/native/rg`), so the OpenCode search tools never download at run time (#3897). |
| 1.8     | 2026-10-24 | D6: the runtime knows one provider. Every launch binds the producer's gateway-only provider policy on the server-owned layer and disables OpenCode's hosted free models and the models.dev catalog fetch, after the original 2.1.4 executable was shown to list free models and a local Ollama beside the gateway model (#3905, parity row S11). |
| 1.9     | 2026-10-29 | D4: recorded that orphaned runtime trees are reaped by the Linux, Windows and macOS supervisors/monitor themselves and deleted the unused server-side native recovery port (#4106). |
| 1.10    | 2026-11-05 | Pinned OpenCode 2.2.5 (#4271). Every version fact reads from `opencode-runtime-pins.json`. The new built-in plugins are removed at the source, so the shipped payload offers no capability the previous one did not. |
| 1.11    | 2026-11-12 | D1: `linux-x64` stays in the matrix with all its gates as a community-tier target; new operating-system features are qualified on Windows and macOS only (ADR-0183). |
| 1.12    | 2026-11-17 | D3/D8: a Windows install or update reaches a usable Workbench without a separate service step: a healthy `keiko start` installs or repairs the gateway broker (ADR-0043 D19), and the Workbench offers Repair. A runtime that no lane offers now names the installation kind the server found (`npm-runtime-package-missing`, `portable-runtime-unverified`, otherwise `platform-unqualified`), logged as `coding-runtime.install.unqualified`. By owner decision the npm lane's Windows helper is re-pinned to the portable release build (`65cc98c3…`), so the npm and desktop packages carry one set of Windows native bytes (MSVC 14.51); the Windows npm runtime package is still unpublished until the owner publishes it (see the release publish workflow). |
| 1.13    | 2026-11-19 | D3/D8: retired the Windows gateway broker setup; the supervisor confines every Windows run without a service, administrator or UAC prompt (#4068, ADR-0043 D21). |
| 1.14    | 2026-11-20 | D3/D8: the Windows release build stops when a built native helper differs from the approved pin; the secure-read pin follows the bytes the 1.5.4 build shipped (`8699612e…`), and the Windows npm runtime package is reviewed as 1.1.7 with the same bytes (#4068). |
| 1.15    | 2026-12-23 | A Windows run with OpenCode's own tools searches with Keiko's search; OpenCode's `grep` and `glob` are withheld there and no ripgrep is resolved (owner decision). |
| 1.16    | 2026-12-24 | D3: a Windows run with OpenCode's own tools in Keiko's sandbox offers no Undo and says so after a turn that changed files. |
