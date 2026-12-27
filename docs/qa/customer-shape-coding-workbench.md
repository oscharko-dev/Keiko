# Customer-shape Coding Workbench release qualification

The release requires a macOS qualification of the staged Coding Workbench customer journey.
Run the same qualification locally with:

```bash
npm run qualify:coding-workbench:customer-shape
```

The command builds the current candidate, stages the npm package through the existing installable
smoke producer, and installs it with pinned Yarn 4.9.1 from the local seeded registry into a fresh
project folder. The package's `keiko start` then serves the real UI and BFF. A browser pairs the
Workbench, binds synthetic Git repositories with HTTPS and scp-like non-GitHub origins, selects
**Ask for approval**, and starts a turn. The gateway is a local LiteLLM/vLLM-shaped twin: it rejects streamed
`stream_options` with HTTP 400, then sends `content: null`, a ping comment, and an answer without
usage in the accepted stream after a 35-second upstream delay. The gate requires the answer to be visible and the Activity Log to
contain request validation, the compatibility retry, usage settlement with a closed source and
completion count, and an accepted outcome for the same run and request after terminal delivery.
Another installed Workbench run simulates a real LiteLLM proxy reinserting `stream_options` on both
streaming attempts before forwarding them to a strict vLLM endpoint. The twin rejects both streams
with the named field, accepts a non-streaming request, and the gate requires a visible answer plus
the body-free `stream` compatibility retry line. A separate local control uses the actual LiteLLM
1.102.1 proxy with `hosted_vllm` routing and a strict synthetic backend; it verified the proxy's
field reinsertion and the adapter's buffered fallback. The release lane itself stays hermetic and
uses the twin, so it does not require installing Python or LiteLLM on a runner.
The sidecar may request a buffered answer even when the provider supports
streaming, so both delivery paths must settle usage. A separate installed run proves that the
model's discovery call completes and its result reaches a visible follow-up answer: the shipped
Workbench offers OpenCode's own tools (#3897), so the twin asks for `README.md` through the native
`glob` tool and recognises the runtime's plain-text result; a run that still offers the mapped
`keiko_workspace_discover` tool gets that call instead. Another run closes the accepted stream after partial text without a finish reason or
`[DONE]`; the browser must show `stream-incomplete` rather than a successful partial reply. A
final run rejects both stream shapes and must show the typed provider failure in the Workbench.
Each failed run must also have an
installed-build diagnostic with frames that `keiko support analyze` can find by request
correlation. The diagnostic links to the run through `parentCorrelationId`;
`coding-sidecar.gateway.turn-failed` records the closed cause and whether its SSE projection was
published in the run timeline. If the sidecar already delivered a terminal failure, the gateway's
additional event is suppressed and the line records `publicationReason: terminal-run`; the browser proof still
requires the failure to be visible. The gate reports duration and no prompt body.

The qualification job installs Chromium and provisions pinned Yarn 4.9.1 through the installable
smoke machinery. The separate Ubuntu publication job builds its own workspace packages before
importing the publisher. The lane uses a local twin and synthetic repositories, so the runner needs
no customer endpoint, credentials, or export. `smoke:install` uses the same staged package and Yarn
machinery.

The `Coding Workbench customer-shape qualification` workflow also runs this command on macOS 26
for relevant `dev` pull requests. This measures the candidate before a release tag is requested.
It reports closed Git attestation facts for the selected Xcode toolchain and the system Command
Line Tools before the browser run, without printing either executable path.
When the selected Git fails Keiko's ownership or path checks, the runtime may use only the fixed
Command Line Tools Git after it passes the same checks. The Activity Log records which attested
candidate was used, without recording its path.
On failure, the qualifier prints a bounded summary of registered Activity Log operations, reviewed
start or handshake codes, and local twin request flags before deleting its temporary state. Values
outside the reviewed vocabularies are redacted. An empty request list means the turn did not reach
the local LiteLLM twin; inspect the runtime start or handshake code before changing the gateway.

## Proof at publication

The tag's release can use the pull request's qualification when the tag tree equals the tree on
the merged pull request's head. It requires one successful GitHub Actions check named
**Qualify staged Coding Workbench on macOS 26**, bound to a pull-request run of
`coding-workbench-customer-shape.yml` in this repository on that head. The publisher verifies the
same evidence independently before accepting a skipped release job. A change to the tagged tree
or absent, ambiguous or unreadable evidence means the macOS qualification runs again. Publication
requires a passing run or the verified proof. The macOS native boundary has its own check, and the
staged npm tarball's native runtime qualification runs on every release.
See [ADR-0178 D7](../adr/ADR-0178-reuse-proven-tree-evidence-on-integration-runs.md#d7--the-release-reuses-the-pull-requests-macos-qualifications-of-the-same-tree-4804).

The live counterpart of this gate — real coding tasks completed by a self-hosted Gemma model behind
LiteLLM — is the manual lab in
[`coding-workbench-gemma-litellm-lab.md`](coding-workbench-gemma-litellm-lab.md).
