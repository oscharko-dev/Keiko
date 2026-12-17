# What leaves your machine

Keiko runs on the computer it is installed on. It has no Keiko-hosted service, no telemetry beacon
and no analytics ping ([conversation privacy](../conversation-center-privacy.md)). The vendor never
receives your prompts, files, conversations, memory or logs.

Keiko contacts another system only for one of the reasons in the table below. Almost every
destination is a service that you or your administrator configures. The one exception is the
anonymous update check.

| Destination                                                        | When Keiko contacts it                                                                                                         | What is sent                                                                                                                                                                                                                                             | Who configures it                                                                                                      | How to switch it off                                                                                                                                                                                         |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Your model gateway or model provider                               | A chat turn, a Coding run, retrieval embeddings and, when memory is on, memory processing                                      | Prompts, conversation history and the file or knowledge excerpts a request needs, after the content redaction the installation selects ([ADR-0003](../adr/ADR-0003-model-gateway-boundary.md), [ADR-0022](../adr/ADR-0022-connected-context-privacy.md)) | You: provider, endpoint and credential in the gateway settings                                                         | Remove the model connection. Keiko then makes no model call                                                                                                                                                  |
| Jira, Confluence and GitHub (cloud or your own server)             | A person reads a connected Knowledge Pod, a Chat or Coding run uses its tools, or a Coding run reads the log of a failed check | API requests with the connection's credential; the questions and identifiers those requests need ([connected context privacy](../connected-context-privacy.md), [ADR-0128](../adr/ADR-0128-atlassian-connector-authority-and-security-design.md))        | You: each connection is created in the Knowledge Pods hub                                                              | Do not create the connection, or delete it                                                                                                                                                                   |
| MCP servers                                                        | A Chat or Coding run calls a tool of a server you added                                                                        | The tool's arguments, which can include conversation or file content ([ADR-0181](../adr/ADR-0181-shared-managed-mcp-host.md))                                                                                                                            | You: MCP servers are added in Settings                                                                                 | Do not add the server, or remove it                                                                                                                                                                          |
| Your realtime or speech-to-text provider                           | A person uses voice input                                                                                                      | Microphone audio and transcripts of the active voice session ([voice privacy contract](../voice/privacy-contract.md), [ADR-0154](../adr/ADR-0154-canonical-twin-voice-pipeline.md))                                                                      | You: the voice capability of your model connection                                                                     | Voice is available only when the model connection offers it; without it there is no voice traffic                                                                                                            |
| Figma (`api.figma.com`)                                            | A person saves a Figma access token, which Keiko validates, or reads a Figma design                                            | The token and the requested file or node identifiers                                                                                                                                                                                                     | You: the Figma token                                                                                                   | Do not save a Figma token                                                                                                                                                                                    |
| OpenAI sign-in and models for a ChatGPT/Codex subscription         | Only when a person connects a ChatGPT/Codex subscription profile for Coding                                                    | The sign-in and the requests of runs that use that profile ([Codex subscription profiles](../coding-workbench-codex-subscription-profiles.md))                                                                                                           | The person, per profile                                                                                                | Do not connect a subscription. Coding then uses your model gateway only                                                                                                                                      |
| Your Maven and npm repositories                                    | A Coding run resolves dependencies of the opened project                                                                       | Dependency requests, through Keiko's credential relay; the run never receives the credential itself ([ADR-0184](../adr/ADR-0184-repository-credential-relay-for-coding-runs.md))                                                                         | You: the repositories in your Maven and npm configuration (npm's default is `registry.npmjs.org`)                      | Point your Maven and npm configuration to your internal repositories                                                                                                                                         |
| Internet destinations a Coding run chooses                         | Only where the selected mode allows internet use (below)                                                                       | What the run sends. Project content can leave the computer                                                                                                                                                                                               | The person selects the mode; your administrator sets the ceiling ([administrator controls](administrator-controls.md)) | Use Ask for approval or Supervised workspace, or set a lower deployment ceiling                                                                                                                              |
| Public release metadata: `registry.npmjs.org` and `api.github.com` | Automatically, once per Keiko process when the interface first loads, and when a person checks for updates                     | Anonymous requests for public version information. No account, installation identifier or content ([ADR-0099](../adr/ADR-0099-governed-in-app-updates-and-release-impact-contract.md))                                                                   | Keiko                                                                                                                  | Not yet; a switch is planned in [#4784](https://github.com/oscharko-dev/Keiko/issues/4784). If your proxy blocks these hosts, the check reports that the source could not be reached and Keiko keeps working |
| Release packages: the npm registry or GitHub release assets        | Only when a person starts an update in the app                                                                                 | Download requests for the published release                                                                                                                                                                                                              | Keiko, for the delivery form you installed                                                                             | Set `KEIKO_UPDATE_MUTATION_DISABLED=1` ([administrator controls](administrator-controls.md))                                                                                                                 |

## Internet use by agents, per mode

The three modes decide whether an agent may use the internet
([ADR-0129](../adr/ADR-0129-product-wide-authority-and-autonomy-model.md)):

- **Ask for approval** and **Supervised workspace** ask a person before any internet use.
- **Full access** allows internet use inside the validated Authority Envelope without asking.

For Coding runs the operating system enforces this as well. See
[Security boundaries](../security-and-audit-boundaries.md#coding-run-confinement) for what each
platform confines.

## What Keiko keeps from leaving

- The coding runtime (OpenCode) starts with its model catalogue download, free models, session
  sharing, project configuration and self-update switched off
  ([launch profile](../../packages/keiko-server/src/coding-runtime/opencodeLaunchProfile.ts)).
  Its requests to models go through Keiko's model gateway.
- Search and vector tools (ripgrep, USearch) ship with Keiko and are verified when it is built.
  Keiko does not download them while it runs ([runtime toolchain](../runtime-toolchain.md)).
- The browser interface loads nothing from a content delivery network. Its content security policy
  allows requests to Keiko's own local server only. The one exception is voice: microphone media
  goes from the browser straight to your realtime provider
  ([voice privacy contract](../voice/privacy-contract.md)).
- Diagnostic reports are written only when a person exports one. Keiko never uploads them
  ([support workspace](../observability/support-workspace.md)).

## Proxies and your own certificate authority

Model and Figma traffic honours your proxy and certificate settings: `KEIKO_HTTPS_PROXY`,
`HTTPS_PROXY`, `KEIKO_NO_PROXY`, `NO_PROXY` and `KEIKO_CA_BUNDLE_PATH`. Keiko trusts its built-in
certificate authorities, the operating system's trust store, `NODE_EXTRA_CA_CERTS` and your bundle.
A setting cannot switch off certificate verification
([ADR-0038](../adr/ADR-0038-outbound-egress.md)).

## How this list was made

The list comes from a search of Keiko's product source, without tests, for outbound addresses and
network clients, checked against the documents linked above. A host name that appears in the source
without a network request, such as a documentation link, a pinned checksum source or a bundled
verification key, is not a destination. If you observe a connection that this page does not
explain, please report it through
[private vulnerability reporting](https://github.com/oscharko-dev/Keiko/security/advisories/new).
