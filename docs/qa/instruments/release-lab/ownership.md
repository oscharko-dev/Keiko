# Release lab scope after task 7b

The audit baseline is `8ad74307c0e78bc3c081bf27c2515b8cdf3c2469`. The [task 2 claim](https://github.com/oscharko-dev/Keiko/issues/4905#issuecomment-7885774234) covers the simultaneous stream and Workbench case from [the owner request](https://github.com/oscharko-dev/Keiko/issues/4905#issuecomment-7885349833).

Skipped: LAB-0001 — needs packages/keiko-server/src/deps.ts, owned by task 2

Skipped: LAB-0002 — needs packages/keiko-server/src/chat-stream-handlers.ts, owned by task 2

Skipped: LAB-0115 — needs packages/keiko-server/src/deps-workbench-slots.test.ts, owned by task 2

These are assignments outside this package. They earn no coverage. A selected case that skips execution fails qualification.

Skipped: LAB-0412 - no authorized remote LiteLLM deployment profile and credential are available.
The installed npm 1.7.0 and 1.7.1 artifacts and simulated 32 GiB profile are prepared.

Skipped: LAB-0103 - an authorized external OAuth issuer and a disposable tenant for the
installed Chat and native Workbench exercise are unavailable. Production issuer discovery
refuses loopback.

Skipped: LAB-0389 - the run needs an authorized private TLS Nexus, a forwarding proxy and
the corresponding test CA. The existing gateway lab uses an HTTP tap.

Skipped: LAB-0393 - the run needs the dedicated Nexus transfer fixture for the upstream,
downstream and total deadlines. It has no authorized endpoint for this qualification.

Skipped: LAB-0395 - needs a completed native Nexus transfer and an update to
`scripts/testing/gateway-lab/tap.mjs`, outside the paths assigned to this package.

Skipped: LAB-0388 - no host. The Windows UTM guest startup timed out twice. Native qualification
also needs a bounded recorder in `scripts/testing/probe-windows-project-commands.mjs`, outside
this package.

LAB-0419 passed the assembled macOS arm64 checkout with project npm, isolated global npm,
integrity-pinned Yarn and negative controls. The Windows guest is unavailable.

Skipped: LAB-0424 - the available host is macOS. This case requires a real Linux npm
installation and Chromium to exercise the manual path fallback.

Skipped: Night lab fault 9 - the RAG benchmark's answer step needs changes, and that
benchmark is not part of this repository. The existing run identifies refused
turns by HTTP status alone. It does not record enough information to determine their cause.

Skipped: LAB-0147 - repeated native Start needs a disposable macOS environment where the shipped
launcher can inspect its own previously started process. Both installed macOS arm64 themes reached
the first paired workspace and refused private access after session removal. The repeat Start
reported a correlated tracked identity mismatch under the lab's process confinement. A separate
probe of a lab-owned process saw the same system process queries succeed outside that confinement
and return `EPERM` inside it. The qualification stays red. Receipt lab version
`1+b13c511759075317679a505ae0dd8f216e51337761f3eb9585ee1b1788b59cf8`.

When validating simultaneous progress, account for the per-origin persistent connection budget in
`packages/keiko-ui/src/lib/browser-stream-capacity.ts`. A waiting request in
`desktop-chat-stream.ts` does not witness active server work. Opening a window does not witness a stream.
