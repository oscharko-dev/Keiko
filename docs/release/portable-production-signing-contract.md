# Optional Native Platform Signing Contract

Status: optional defense-in-depth capability, not used by the stable release or updater gate.

This document preserves the strict operator contract for optionally adding native platform
signatures to Keiko's portable assets. Since the Epic #3403 amendment to ADR-0121 D7, stable
publication and one-click updates instead use Keiko's platform-neutral Ed25519 manifest signature
and must work when every provider described below is absent. Optional native verification must never
be presented as successful unless every rule in this document passes. It does not replace the
archive, manifest, or release-impact schema in the
[Portable Runtime Artifact Contract](portable-runtime-artifact-contract.md).

The Windows producer now has a frozen Phase A generation format for #3405/#3403. This contract
describes its signing and verification order; it does not claim completed Windows consumer
integration, N−1/N or cross-platform native qualification, or an approved signed release.

## Trust boundary

Optional native signing is available only to native jobs attached to the protected GitHub environment
`portable-release-signing`. Environment protection and workflow validation are independent controls;
both must pass.

Configure the environment with a deployment tag policy that allows only tags matching `v*`. It has
no required-reviewer rule: human control is the owner's release request, which the release workflow
verifies before any stable tag exists. Before a signing job references the environment or requests
OIDC, the workflow must also prove all of the following:

1. The event is a `push` of a tag; `workflow_dispatch` must never select the signing environment,
   receive its secrets, or request an Azure OIDC token.
2. `github.ref` starts with `refs/tags/v` and `github.ref_name` contains no hyphen.
3. `github.ref_name` equals `v<package.json.version>` and the package version itself is stable.
4. The checked-out commit equals the tagged commit and has passed the existing reviewed-release gates.

GitHub's Azure federated identity has this exact current trust tuple:

| Claim    | Required value                                                 |
| -------- | -------------------------------------------------------------- |
| Issuer   | `https://token.actions.githubusercontent.com`                  |
| Audience | `api://AzureADTokenExchange`                                   |
| Subject  | `repo:oscharko-dev/Keiko:environment:portable-release-signing` |

The subject is the required baseline and must not be broadened to a repository-, branch-, pull-request-,
or wildcard subject. If Azure/GitHub support for an immutable repository-id claim is adopted, add that
claim as a reviewed strengthening of this tuple before rollout; do not replace or relax the
environment-bound subject implicitly during a repository rename or transfer.

Keep workflow permissions empty by default. The protected Windows signing and Linux qualification
jobs receive only `contents: read` and `id-token: write`; the protected macOS jobs receive only
`contents: read` and do not receive OIDC authority. Their fresh qualification jobs receive only
`contents: read`. Add another permission only when a child issue proves it is required at the
smallest job scope. Signing jobs never receive `contents: write`.

## Provider decisions

### Windows

- Provider: Azure Artifact Signing (formerly Trusted Signing).
- Account SKU: **Basic**.
- Certificate profile type: **PublicTrust**. `PublicTrust Test` is forbidden for production.
- Authentication: GitHub OIDC only; an Azure client secret is forbidden.
- Authorization: `Artifact Signing Certificate Profile Signer`, scoped only to the selected
  certificate-profile resource. Do not grant subscription, resource-group, account, or identity
  validation scope, and do not grant `Owner`, `Contributor`, or `Artifact Signing Identity Verifier`.
- Signing: SHA-256 file digest plus Azure's RFC 3161 timestamp service.
- Key custody: Azure-managed HSM; no exportable Windows signing key enters GitHub.
- Resource selection: the account and certificate-profile aliases select where the workflow signs;
  they are not embedded in the certificate and are not recoverable or durable signer identity.
- Identity binding: every signed PE must have a valid Public Trust/code-signing chain and the exact
  reviewed subscriber identity-validation EKU
  `1.3.6.1.4.1.311.97.<subscriber suffix>`. Azure rotates its short-lived leaf certificate, so leaf
  thumbprints, public keys, and certificate subjects must not be pinned. The native producer sets the
  existing `publisherChainVerified` input to `true` only when both checks pass on every PE.

Azure account/profile creation and organization validation are external prerequisites. The repository
workflow must remain testable without them and fail closed when they are unavailable.

### macOS

- Identity: Developer ID Application certificate with hardened runtime.
- Signing order: sign every embedded Mach-O and nested code object leaf-to-root, then sign the app
  bundle. Both `macos-arm64` and `macos-x64` are independently signed and verified.
- Notarization: a dedicated **team** App Store Connect API key assigned the least-privilege `Developer`
  role with `notarytool`. Individual keys, broader roles, and unrelated use are forbidden. Team keys
  apply across all apps and cannot be limited to Keiko, so the dedicated key and protected environment
  are the required isolation boundary.
- Completion: wait for an accepted notarization result, staple the ticket, validate the staple, and
  run the local Gatekeeper assessment before the archive is finalized.
- Identity binding: compare the verified signer with the reviewed
  `APPLE_DEVELOPER_ID_IDENTITY` alias and `APPLE_TEAM_ID`.

For each run, decode the P12 and P8 only beneath `$RUNNER_TEMP` into newly created owner-only files and
import the certificate into a newly created temporary keychain. Generate the keychain password at run
time, mask it immediately, and pass sensitive values through protected input channels rather than
command-line arguments or logs. Mask any derived sensitive value before use. An always-run cleanup step
must delete the temporary keychain and decoded files; cleanup failure fails the job and blocks upload.

### Linux

- Identity: GitHub's keyless OIDC identity for the protected `portable-assets` workflow in
  `oscharko-dev/Keiko`; no repository-managed signing key or secret is accepted. Production
  discovery accepts that identity only at a stable tag (`@refs/tags/v<major>.<minor>.<patch>`).
  The `dev` release rehearsal
  ([ADR-0177](../adr/ADR-0177-rehearse-the-stable-release-on-every-dev-push.md)) signs as
  `@refs/heads/dev` from the `portable-release-rehearsal` environment; only the rehearsal lane of
  `scripts/linux-portable-signing.mjs` accepts that identity, and its archive is never published.
- Signed subject: the canonical bytes of the exact `linux-x64` runtime-qualification receipt after
  the staged runtime has passed the real namespace-gateway suite.
- Binding: the receipt fixes the source commit, target, `linux-namespace-gateway` backend,
  activation manifest, packaged supervisor, secure-read helper, and approved OpenCode digest.
- Verification: the producer verifies the generated Sigstore bundle before sealing the archive; a
  fresh runner with no OIDC permission verifies it offline against the dependency-pinned embedded
  public trust root and exact repository/workflow identity, then reruns the real qualification
  against the sealed receipt. Runtime discovery repeats the offline verification.
- Availability: missing bubblewrap/unshare support, missing or malformed bundle, identity drift,
  stale receipt, component drift, or a non-Linux backend refuses activation. Linux has no unsigned
  evaluation or unconfined production fallback.

## Configuration references

All references are scoped to `portable-release-signing`. Values are provisioned outside the
repository. The `dev` release rehearsal never enters that environment; it runs in
`portable-release-rehearsal`, which holds no references, and no workflow step reads a secret outside
a stable-tag condition. Names may be documented; live values must not appear in commits, manifests,
evidence, logs, issues, or pull requests.

| Reference                                         | GitHub storage                 | Purpose                                          |
| ------------------------------------------------- | ------------------------------ | ------------------------------------------------ |
| `AZURE_CLIENT_ID`                                 | Environment variable (`vars`)  | OIDC workload application/client id              |
| `AZURE_TENANT_ID`                                 | Environment variable (`vars`)  | Azure tenant id                                  |
| `AZURE_SUBSCRIPTION_ID`                           | Environment variable (`vars`)  | Azure subscription selection                     |
| `AZURE_ARTIFACT_SIGNING_ENDPOINT`                 | Environment variable (`vars`)  | Artifact Signing service endpoint                |
| `AZURE_ARTIFACT_SIGNING_ACCOUNT_NAME`             | Environment variable (`vars`)  | Basic account alias                              |
| `AZURE_ARTIFACT_SIGNING_CERTIFICATE_PROFILE_NAME` | Environment variable (`vars`)  | Approved PublicTrust profile alias               |
| `AZURE_ARTIFACT_SIGNING_IDENTITY_EKU`             | Environment variable (`vars`)  | Full reviewed subscriber identity-validation EKU |
| `APPLE_DEVELOPER_ID_IDENTITY`                     | Environment variable (`vars`)  | Reviewed Developer ID identity alias             |
| `APPLE_TEAM_ID`                                   | Environment variable (`vars`)  | Reviewed Apple team id                           |
| `APPLE_NOTARY_KEY_ID`                             | Environment variable (`vars`)  | Dedicated Developer-role team key id             |
| `APPLE_NOTARY_ISSUER_ID`                          | Environment variable (`vars`)  | Dedicated team key issuer id                     |
| `APPLE_DEVELOPER_ID_CERT_P12_BASE64`              | Environment secret (`secrets`) | Base64-encoded Developer ID certificate bundle   |
| `APPLE_DEVELOPER_ID_CERT_PASSWORD`                | Environment secret (`secrets`) | Password for the certificate bundle              |
| `APPLE_NOTARY_KEY_P8_BASE64`                      | Environment secret (`secrets`) | Base64 dedicated Developer-role team notary key  |

`AZURE_CLIENT_ID`, tenant/subscription identifiers, service location, account/profile aliases, the
full reviewed subscriber identity-validation EKU, and Apple public identifiers are configuration, not
authentication secrets. They remain protected environment variables so rotation and environment review
are centralized. `AZURE_ARTIFACT_SIGNING_IDENTITY_EKU` must contain the complete
`1.3.6.1.4.1.311.97.<subscriber suffix>` value, not a prefix or certificate-profile alias. There is
deliberately no `AZURE_CLIENT_SECRET` reference.

Content-free evidence may retain the existing target, stable tag, source commit, SHA-256 digests,
Booleans, enums, bounded reason codes, and an approved resource/identity alias where an existing schema
allows it. The raw subscriber EKU must not appear in posted or committed evidence; native verification
reduces its comparison to a workflow-local bounded identity-match Boolean. The current verifier does
not add that field: its producer sets the existing `publisherChainVerified` Boolean to `true` only when
the chain and exact identity match both pass on every PE. `signing-verification.json` retains its
existing schema. Private material and raw provider/tool output are never evidence.

## Native provenance and verification handshake

Signing success is not a caller declaration. For each target, one protected native-runner job must:

1. validate the stable tag and required configuration before obtaining credentials;
2. stage the target and determine the pre-signing payload scope;
3. sign every required executable or code object;
4. verify the complete signed payload using native platform tools;
5. on Windows, require the Public Trust/code-signing chain and exact configured subscriber
   identity-validation EKU on every PE; on macOS, compare the verified signer with the stable reviewed
   identity alias; on Linux, bind the exact qualification receipt and component set before requesting
   its GitHub OIDC Sigstore bundle;
6. finalize the archive, calculate its SHA-256 digest, and bind the verified payload result to that
   archive without modifying it afterward;
7. create the bounded verifier input and run `scripts/verify-portable-runtime-signing.mjs` with
   `--policy production`; and
8. upload the target only when the manifest and summary both say `verified-production` and cleanup has
   succeeded.

The Boolean checks are valid only with same-job provenance tying them to the final artifact digest,
stable tag, source commit, target, and reviewed identity/profile. They are not replayable between jobs,
runs, targets, or rebuilt archives. The Ubuntu assembler may check manifests, evidence, and digests, but
it must never synthesize a Boolean, convert a staging declaration into success, or promote any target
that did not arrive as `verified-production` from its protected native job.

### Windows operating procedure

The portable-assets workflow performs Windows production signing only for an exact stable package tag.
An unprotected preflight first proves the tag/commit/package binding and the reviewed release checks.
Only then may the native `windows-latest` job reference `portable-release-signing`, request an OIDC
token, and wait for the environment's stable-release approval. Manual dispatch remains in the separate
secret-free staging matrix.

The protected job validates that every required Azure reference is non-empty and that the endpoint and
full subscriber identity EKU have the required shape without printing their values. It then creates a
bounded, deterministic catalog from PE content beneath the staged payload. Every `.exe` and `.dll` must
be PE, while PE content with another extension (including native `.node` add-ons) is included. Links,
hard links, special files, escapes, excessive depth, and excessive file counts fail before OIDC login.
The catalog is transient and is the exact input to the pinned Artifact Signing action. Authentication
uses the Azure CLI session established by environment-bound OIDC; all other `DefaultAzureCredential`
routes are disabled for the signing action.

The service endpoint is accepted only in canonical `https://<region>.codesigning.azure.net/` form,
where `<region>` is exactly one DNS label. Explicit ports, alternate paths, user information, query or
fragment data, multi-label regions, and suffix lookalikes fail before authentication. Immediately after
the Artifact Signing action, an always-run bounded cleanup logs out and clears the Azure CLI session;
cleanup failure blocks every verification, finalization, and upload step. The Azure action's post hook
remains defense in depth rather than the only cleanup authority.

After signing, the job requires the same PE path set and verifies every file with both `signtool` and
`Get-AuthenticodeSignature`. Success requires the Windows Authenticode policy chain, code-signing EKU,
the exact configured subscriber identity-validation EKU, a valid RFC 3161 timestamper chain, and the
timestamping EKU. Tool output is discarded; only the existing bounded Booleans and reason codes reach
the ephemeral verifier input. The job then proves the verified file hashes are unchanged, rebuilds the
ZIP, recalculates byte-derived archive, provenance, application-tree, sidecar-tree, reviewed-binding,
and checksum fields, and invokes the existing production verifier. Upload occurs only after the final
manifest is `verified-production` and the post-sign smoke test passes.

The Windows generation sequence is fixed. The initial inventory is parsed and hashed against the
exact staged bytes. The runtime attestation is added and signed before generation closure. The job
then verifies that the qualified payload has not changed, hashes `.portable/generation-staging` with
KHT1, renames it to `.portable/generations/<treeSha256>`, and rehashes the destination. It compiles
the literal generation id into the root `Keiko.exe`, signs that launcher in a separate signing step,
and verifies the complete PE inventory. Finalization rechecks the closed generation and complete
inventory, binds the same six-field `windowsGeneration` object to the outer manifest, provenance, and
reviewed binding, writes the root setup manifest from that binding, rechecks the closed generation,
rebuilds the ZIP, and verifies the closed generation, root launcher, setup manifest, and final archive.
No closed generation bytes are mutated after closure. The root launcher, setup companion, and outer
manifest are outside the generation tree hash.

RFC 3161 authority comes from the embedded Authenticode CMS, not `signtool /tw` or the presence of a
timestamper certificate alone. Every Authenticode signer must have exactly one timestamp-token unsigned
attribute (`1.2.840.113549.1.9.16.2.14`) and no legacy countersignature attribute
(`1.2.840.113549.1.9.6`). The nested CMS signature and timestamp certificate chain are validated at the
token generation time, the leaf must carry exactly one critical EKU extension containing only the
timestamping EKU, and DER `TSTInfo` must use
SHA-256 with a message imprint equal to SHA-256 of the outer signer signature bytes. Missing, legacy,
duplicate, malformed, wrong-algorithm, wrong-imprint, invalid-signature, invalid-chain, or wrong-EKU
tokens all reduce to the bounded `windows-timestamp-unverified` failure.

For normal account/profile rotation with an unchanged reviewed subscriber EKU, update only the
protected environment references, retain certificate-profile-scoped Signer RBAC, and rerun the Windows
qualification before selecting the replacement for release. An EKU change follows the trust-boundary
review described below. For revocation, suspected compromise, provider rejection, timestamp failure,
or Azure/GitHub OIDC outage, disable the environment or federated credential as appropriate and allow
the job to fail closed. Do not switch credential types, preserve a partial signed payload, upload a
failure artifact, or substitute operator-supplied verification Booleans. Secret-free manual staging
remains available while production signing is unavailable.

### macOS operating procedure

Stable tags reuse the unprotected reviewed-check preflight before two equally protected native jobs
run on explicit Apple Silicon and Intel GitHub-hosted runners. Manual dispatch remains unsigned and
never references the signing environment or Apple secrets. Each native job proves its runner
architecture, stages the matching target, inventories Mach-O content rather than filename patterns,
and requires the launcher, bundled Node runtime, and every manifest-declared sidecar executable.
Links, hard links, special files, traversal, case collisions, missing target slices, or scope drift
fail before signing.

The keychain helper reads passwords only from protected environment state through Security.framework;
passwords are never command-line arguments. P12 and team-key P8 bytes exist only in a new owner-only
`RUNNER_TEMP` directory. The imported key receives an access list restricted to `/usr/bin/codesign`.
Every Mach-O is signed explicitly deepest-first, nested bundles follow leaf objects, and `Keiko.app`
is signed last. Signing never uses `--deep`. The launcher, OpenCode sidecar, libraries, and bundles use
an empty entitlement set. The bundled Node executable alone receives
`com.apple.security.cs.allow-jit`; `get-task-allow`, unsigned executable memory, disabled library
validation, and copied upstream entitlements are forbidden. Every signature uses hardened runtime and
Apple's secure timestamp.

The app is submitted with the dedicated team App Store Connect key through `notarytool --wait` with a
bounded timeout. Only exact `Accepted` proceeds; the response, submission identifier, archive, and raw
native output remain transient and are deleted. An issue-owned bounded parser reduces the notary result
to exact acceptance without exposing malformed provider bytes. The accepted ticket is stapled before
`codesign --deep --strict`, staple validation, Gatekeeper assessment, and explicit
identity/team/runtime/timestamp/entitlement checks for every leaf, nested bundle, and the outer app. A
final `ditto` ZIP is extracted and reverified; its exact Mach-O path/hash inventory must match the
post-staple producer.

An exact bounded native observation record advances only after credential import and static native
verification really complete. The immediately following always-run cleanup best-effort deletes the
temporary keychain and all decoded files and clears every persisted signing environment value even when
one cleanup substep fails; any such failure still fails the job. Only after successful cleanup may the
protected job derive the bounded verification input. Target-aware shared finalization then recomputes
the macOS `Resources/app` and sidecar trees, archive/provenance/checksum/reviewed bindings, and canonical
signing summary before uploading an immutable candidate. The protected job never executes a bundled
payload.

A separate unprivileged native matrix downloads that immutable candidate without persisted checkout
credentials, validates its target, manifest, evidence, and archive digest, and extracts a disposable
copy with `ditto`. Its terminal step clears signing, token, OIDC, runtime-token, file-command, and shell
injection channels before executing the Node JIT and manifest sidecar smokes. It deletes only the
disposable copy and cannot upload or mutate the candidate consumed by assembly. Assembly requires this
isolated smoke result in addition to both protected architecture results. For routine certificate or
team key rotation, replace only protected environment values, retain the dedicated Developer role and
team scope, and rerun both architecture qualifications before selection. On rejection, timeout,
outage, revocation, or suspected compromise, disable the environment/key, leave manual staging
available, and never retry with an individual key, broader role, ad-hoc identity, unstapled app, or
operator-supplied verification Boolean.

The exact current verifier input is a JSON object with no keys other than:

```json
{
  "reasonCodes": [],
  "verificationChecks": {
    "publisherChainVerified": true,
    "timestampVerified": true
  },
  "sidecarRuntimes": [
    {
      "name": "runtime-name",
      "reasonCodes": [],
      "verificationChecks": {
        "publisherChainVerified": true,
        "timestampVerified": true
      }
    }
  ]
}
```

For either macOS target, replace each Windows `verificationChecks` object with exactly:

```json
{
  "developerIdVerified": true,
  "notarizationVerified": true,
  "stapleVerified": true,
  "assessmentVerified": true
}
```

`reasonCodes` and `sidecarRuntimes` are optional; `verificationChecks` is required. A sidecar entry has
exactly `name`, optional `reasonCodes`, and required platform-specific `verificationChecks`. Unknown
keys, unknown or duplicate sidecars, non-Booleans, or redaction failures are rejected. The input must
not be extended with provider responses, certificate data, identities, digests, paths, or logs; those
bindings are workflow invariants and existing manifest/provenance fields, not a second schema.

The verifier writes the existing `evidence/signing-verification.json` projection with `policy`,
`status`, `target`, `signatureKind`, `signatureVerified`, `notarizationRequired`,
`notarizationVerified`, `platformSignatureLocallyVerified`, `reasonCodes`, `sidecarRuntimes`, and
`verificationChecks`. The portable artifact contract remains authoritative for its manifest and
sidecar fields.

## Failure and evidence semantics

Only these existing bounded reason codes may be supplied or emitted; provider-specific text must never
be copied into evidence:

| Code                                 | Exact use                                                                                      |
| ------------------------------------ | ---------------------------------------------------------------------------------------------- |
| `credential-unavailable`             | A protected credential becomes unavailable or unusable after the native phase has started.     |
| `verification-tool-unavailable`      | The required native signing/verifying tool cannot be executed.                                 |
| `verification-input-missing`         | The production verifier receives no input, or a manifest sidecar has no matching input.        |
| `windows-publisher-chain-unverified` | Derived when `publisherChainVerified` is false, including a PE chain or identity-EKU mismatch. |
| `windows-timestamp-unverified`       | Derived whenever `timestampVerified` is false.                                                 |
| `macos-developer-id-unverified`      | Derived whenever `developerIdVerified` is false.                                               |
| `macos-notarization-unverified`      | Derived whenever `notarizationVerified` is false.                                              |
| `macos-staple-unverified`            | Derived whenever `stapleVerified` is false.                                                    |
| `macos-assessment-unverified`        | Derived whenever `assessmentVerified` is false.                                                |
| `staging-unverified`                 | Emitted for the secret-free staging policy.                                                    |
| `non-production-artifact`            | Emitted for development or pull-request verification.                                          |
| `non-production-unsigned-allowed`    | Emitted with unsigned development or pull-request verification.                                |

Preflight failure before native signing starts, including a missing required environment variable or a
failed stable-tag guard, terminates the job before creating a production verifier input and may produce
no signing summary. Once native signing has started, a failure may write an ephemeral, content-free
`verification-failed` summary using only the mapping above. Failure artifacts, summaries, and manifests
must not be uploaded, assembled, published, or promoted. Raw provider responses, notarization history,
certificate bodies, private keys, passwords, tokens, private paths, tool command lines, and tool
stdout/stderr are forbidden from durable evidence.

A provider outage, rejection, revoked identity, partial target result, failed Boolean, or failure in
any sidecar produces no promotable target. The workflow maps the observable failed checks to the bounded
platform codes; it does not invent an outage/rejection code or retain the provider body. All four
targets must independently reach `verified-production` before the reviewed bundle is portable-complete.

Secret-free tag and manual staging remains `unverified-staging`. It must not select the protected
environment, request OIDC, read Apple secrets, or become production evidence. In particular,
`workflow_dispatch` is staging-only even when dispatched against a stable tag.
It may upload the three individually named staging artifacts for inspection, but it must never emit
the canonical reviewed `portable-release-assets` artifact.

After native producer upload, fresh read-only Windows, Linux, and macOS qualification jobs download the final
archives on new GitHub-hosted runners and repeat the native checks over extracted final bytes. These
jobs receive no signing secret, OIDC, write permission, or provider mutation authority; only the
reviewed identity values are read from protected configuration. Assembly gates on their actual job
conclusions and exact manifest/run inputs. The Ubuntu assembler cannot replace a missing conclusion
with a declared Boolean and cannot modify native verification results.

## Authoritative provider references

- [Azure Artifact Signing overview](https://learn.microsoft.com/en-us/azure/artifact-signing/overview)
- [Azure Artifact Signing setup](https://learn.microsoft.com/en-us/azure/artifact-signing/quickstart)
- [GitHub OIDC authentication for Azure](https://docs.github.com/en/actions/how-tos/secure-your-work/security-harden-deployments/oidc-in-azure)
- [Apple Developer ID](https://developer.apple.com/support/developer-id/)
- [Apple App Store Connect API keys](https://developer.apple.com/documentation/appstoreconnectapi/creating-api-keys-for-app-store-connect-api)
- [Apple notarization](https://developer.apple.com/documentation/security/notarizing-macos-software-before-distribution)

## Rotation, revocation, and outage response

Routine secret or resource replacement must not require a repository change. Stage and verify the
replacement in the protected environment before removing the previous Apple credential or changing an
Azure workload, account, or profile reference. The dedicated Apple replacement key must retain the
`Developer` role and no unrelated use. Because Azure rotates short-lived leaf certificates, normal leaf
rotation requires no configuration or thumbprint change when the reviewed subscriber EKU remains the
same.

An intentional Azure subscriber identity EKU or Apple Developer ID team/identity change is a
trust-boundary change: amend this contract through review, update the protected expected identity,
rerun platform qualification, and invalidate earlier identity-bound receipts before promotion. An
Azure account/profile alias change with the same verified subscriber EKU is resource rotation, not
durable signer-identity rotation, but it still requires replacement verification before use.

On suspected compromise:

1. close the `portable-release-signing` environment: keep its custom deployment policy and delete
   the `v*` rule, so no ref may use it;
2. disable/delete the Azure federated credential and revoke the affected Azure profile or Apple
   certificate/API key;
3. clear affected environment secrets and stop all in-flight release runs;
4. invalidate unpromoted receipts and artifacts produced since the last trusted run; and
5. provision a replacement, update reviewed aliases when identity changes, and rerun the full #2202
   qualification before restoring promotion.

Apple Developer ID revocation can affect already distributed software. Escalate immediately to the
release owner and security owner to determine release withdrawal, replacement signing, and customer
communication. During an Azure, Apple, GitHub OIDC, timestamp, or notarization outage, keep staging
available but fail production signing closed; do not bypass verification or publish a partial bundle.

## SmartScreen limitation

A valid Authenticode signature proves publisher identity and integrity. It does not guarantee immediate
Microsoft SmartScreen reputation or warning-free first launch for every new file hash. Qualification
requires the approved verified publisher, SHA-256 signature, RFC 3161 timestamp, and local verification;
SmartScreen reputation is observed but is not asserted as a Keiko-controlled outcome.

## Smart App Control limitation

Windows 11 Smart App Control runs or loads a program file only when it is signed by a trusted
certificate or has good cloud reputation, and it has no per-file override (#4569). Until the Windows
release ships the signed artifacts this contract describes, Keiko's own Windows files (`Keiko.exe`,
`keiko-runtime-supervisor.exe`, `keiko-secure-workspace-read.exe`, `rg.exe`, `usearch.node`) are
unsigned, and startup with SAC enabled is not guaranteed. A failed start reports the
Smart App Control state in `portable.launch.failed`; an enabled state adds context on the console or
in the native launcher's existing failure dialog, while preserving the primary reason. Enabled policy
alone is not evidence that SAC caused the failure. The person-facing guidance is
the [Smart App Control](../troubleshooting/portable-launch-setup.md#smart-app-control) entry. Whether
to sign every native Windows file, and with which certificate path, is an owner decision; a signed
release must cover every executable and loadable native module in the payload, because one unsigned
untrusted helper can be enough for Smart App Control to stop the start.

Runtime point-of-use checks invoke the fixed Windows system PowerShell path with a closed environment
and compare each attestation carrier or privileged helper's verified leaf signer identity with the
independently verified `Keiko.exe` signer identity from the same qualified release. This is an
ephemeral same-release comparison, not a committed thumbprint, public-key, or subject pin, so it
preserves the approved Azure leaf-rotation contract while rejecting a valid binary from another
publisher.

### Updater continuity is a cross-release comparison

The updater must not apply the same-release leaf-equality check between installed N−1 and candidate
N. Independently verify both releases under the Public Trust/code-signing policy, bind the exact
reviewed subscriber identity-validation EKU, and permit legitimate short-lived leaf rotation. A
generic locally installed root, matching subject text, or account/profile alias is not that proof.
The runtime verifier restricts its accepted Windows public roots to the native `AuthRoot` store;
it must not turn the general local `Root` store into a publisher allowlist.

Within each individual release, launcher and executable-object consistency still uses the verified
same-release signer. Cross-release continuity does not relax SHA-256, embedded RFC 3161 validation,
timestamp-time chain checks, code-signing/TSA EKUs, manifest/provenance binding, or archive-tree
verification. The timestamp parser must reject noncanonical DER as well as missing, legacy,
duplicate, or mismatched tokens. Runtime PowerShell 5.1/.NET Framework verification must be proven
on Windows; a portable parser test on macOS is not native Authenticode qualification.

Evaluation-installed applications cannot establish this production continuity. The first transition
to a production-signed build is a deliberate manual installation under that release's reviewed
instructions, preserving Keiko runtime state. Do not enable one-click execution by relabeling an
evaluation artifact, accepting an injected verification Boolean, or bypassing a platform warning.
The first repaired release is not itself proof of N−1→N production operation: release qualification
requires two immutable production-signed eligible releases and fresh native verification on Windows
x64 and both macOS architectures. Until those artifacts and provider prerequisites exist, record
the external qualification gap explicitly and keep production one-click claims disabled.

The protected macOS production stage binds its reviewed `APPLE_TEAM_ID` into the packaged server
module before signing. An unbound development or dispatch package cannot qualify the native runtime.
At startup and point of use, the outer `Keiko.app` seal, system-extension manager, Endpoint Security
extension, and secure workspace-read helper must verify under that exact release-pinned team
requirement. The raw team id is neither committed nor exposed as runtime evidence, and a separately
signed object from another Apple developer fails closed.

## Child implementation interfaces

- **#2200 (Windows):** implements the protected native Windows signing job, exact Azure trust/RBAC
  boundary, `AZURE_ARTIFACT_SIGNING_IDENTITY_EKU`, valid Public Trust/code-signing chain plus exact EKU
  verification on every PE, digest binding, Windows verifier input, and fail-closed upload. Account and
  profile aliases remain resource selectors, not signer identity.
- **#2201 (macOS):** implements both protected native macOS targets, leaf-to-root hardened-runtime
  signing, dedicated Developer-role team notary key, per-run credential/keychain hygiene,
  notarization/stapling/assessment, identity binding, macOS verifier input, and fail-closed upload.
- **#2202 (qualification):** proves the original three target artifacts and their sidecars arrive from the native
  jobs with matching digests, identities, manifests, summaries, and release-impact bindings; proves
  staging/manual paths remain secret-free; reruns native verification on fresh runners; resolves one
  exact successful stable-tag run/artifact; and proves the assembler/publisher cannot create success.
- **#3451 (Linux extension):** adds the fourth production target, exact-component qualification,
  GitHub-OIDC Sigstore receipt, offline fresh-runner/runtime verification, real namespace-gateway
  proof, and exact-four assembler/publisher boundary without widening the three-target evaluation
  lane.

Changes to these interfaces require a reviewed update to this contract and ADR-0121 when they alter
trust authority. Implementation details that preserve the boundary remain owned by the child issue.
