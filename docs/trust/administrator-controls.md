# Administrator controls

These settings let an IT department shape a Keiko installation. Each is an environment variable that
Keiko reads at start. A ceiling set here cannot be raised from Keiko's interface.

## Settings that restrict

| Setting                                                             | What it does                                                                                                                                                                                                                                                                                                                                  | What it still allows                                                                             | Evidence                                                                                                                                                      |
| ------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `KEIKO_CODING_DEPLOYMENT_CEILING`                                   | Caps the autonomy mode of Coding runs: `governed-assist` (Ask for approval), `supervised-coding` (Supervised workspace) or `autonomous-delivery` (Full access). A run starts with the lower of the selected mode and this ceiling. An unknown value counts as `governed-assist`.                                                              | Every mode up to the ceiling. **Without this setting the ceiling is Full access.**               | [ADR-0124](../adr/ADR-0124-coding-autonomy-modes-and-sidecar-runtime-authority.md), [troubleshooting](../troubleshooting/coding-workbench-authority-limit.md) |
| `KEIKO_UPDATE_MUTATION_DISABLED=1`                                  | Turns off installing updates from inside the app, for installations that IT updates centrally.                                                                                                                                                                                                                                                | The anonymous update check still runs ([what leaves your machine](what-leaves-your-machine.md)). | [ADR-0099](../adr/ADR-0099-governed-in-app-updates-and-release-impact-contract.md)                                                                            |
| `KEIKO_CONTENT_REDACTION=on`                                        | Applies the strict redaction projection to content that people read and that the model receives. Unset or `off` removes credentials only; any other value is treated as `on`.                                                                                                                                                                 | Model calls with the redacted content.                                                           | [ADR-0003](../adr/ADR-0003-model-gateway-boundary.md), [ADR-0022](../adr/ADR-0022-connected-context-privacy.md)                                               |
| `KEIKO_PARALLEL_SESSION_LIMIT`                                      | Sets how many Chats and Coding Workbenches can be open at once (default 5).                                                                                                                                                                                                                                                                   | Up to that number of sessions.                                                                   | [ADR-0187](../adr/ADR-0187-run-scoped-coding-workbench-runtime.md)                                                                                            |
| `KEIKO_HTTPS_PROXY`, `KEIKO_NO_PROXY`, `KEIKO_CA_BUNDLE_PATH`       | Routes Keiko's own outbound connections through your proxy and trusts your certificate authority ([what leaves your machine](what-leaves-your-machine.md#proxies-and-your-own-certificate-authority)). `KEIKO_HTTP_PROXY` and the standard `HTTPS_PROXY`, `HTTP_PROXY` and `NO_PROXY` names work as well; the `KEIKO_` names take precedence. | Certificate verification cannot be switched off. A proxy address must not contain credentials.   | [ADR-0038](../adr/ADR-0038-outbound-egress.md)                                                                                                                |
| Credential vault keys, for example `KEIKO_PROVIDER_CREDENTIALS_KEY` | Supplies the keys of the local credential vaults through environment variables, for example injected by your secrets manager, instead of the operating system's keychain.                                                                                                                                                                     | Keiko still seals credentials with AES-256-GCM.                                                  | [local runtime state](../local-runtime-state-contract.md), [ADR-0046](../adr/ADR-0046-local-credential-vault.md)                                              |

Memory (MemoriaViva) is off until a person turns it on with **Allow memory**
([owner decisions](../owner-decisions.md#memory-is-off-until-a-person-allows-it-2026-12-17)).

## Settings that widen exposure

Use these only when a reviewed need requires them.

| Setting                      | Effect                                                                                                                                                    |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `KEIKO_ALLOW_PRIVATE_EGRESS` | Lets the model gateway reach addresses in private networks, for a provider that you host yourself. Cloud metadata and link-local addresses stay blocked.  |
| `KEIKO_OS_KEYCHAIN=off`      | On macOS, keeps vault keys out of the login keychain and stores them in owner-only key files beside the vaults, which is weaker custody. Not recommended. |

## What no setting changes

- The interface listens on this computer's loopback address only.
- The hard denials hold in every mode: invalid or expired authority, a path outside the opened
  folder, denied sensitive paths, secret exfiltration, unsupported actions, exhausted budgets and
  platform restrictions ([ADR-0129](../adr/ADR-0129-product-wide-authority-and-autonomy-model.md)).
- Diagnostic report files are written only when a person exports one.

## Not available yet

- A switch for the automatic update check:
  [#4784](https://github.com/oscharko-dev/Keiko/issues/4784). Until then you can block
  `registry.npmjs.org` and `api.github.com` at your proxy. The check then reports that the update
  source could not be reached, and Keiko keeps working.
- Central policy files or MDM profiles. All controls above are environment variables.
