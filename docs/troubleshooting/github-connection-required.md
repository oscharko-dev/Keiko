# GitHub fetch, pull or push needs a GitHub connection

| Field             | Value                                                                               |
| ----------------- | ----------------------------------------------------------------------------------- |
| Severity          | Medium                                                                              |
| Surface           | Local UI                                                                            |
| Stable identifier | `github-connection-required`, `github.push.preflight`, `github.connection.activity` |

**Symptom**

A fetch, pull or push to a hosted GitHub remote ends without a change. A Chat Git card reads "This
remote needs a GitHub connection. Connect GitHub in Knowledge Pods." The Coding Workbench says "Add
or verify the GitHub connection in Knowledge Pods before pushing again.", and the Git window says
that "a GitHub connection in Knowledge Pods is required".

**Root Cause**

Keiko reaches hosted GitHub only through a GitHub connection configured in the Knowledge Pods hub
whose Pod admits the repository (ADR-0098, #4614). It does not use `gh`, and it does not hand a
GitHub remote to the person's own Git credential helpers. Git receives the connection's credential
over a one-use local channel that only Keiko's helper can reach. Without a connection that admits
the repository, the remote is refused as `github-connection-required`; an anonymous fetch of a
public repository still works.

The native transport runs with Keiko's isolated Git configuration, so proxy and certificate
settings in the person's Git configuration (`http.proxy`, `http.sslCAInfo`) do not apply to it.

**Diagnostic Steps**

```bash
keiko support export   # prints the path of the private report it writes
keiko support analyze <report.json> --json
```

In the timeline, `github.push.preflight` names the closed reason the push could not use a
connection: `unconnected`, `no-pod`, `not-in-scope`, `url-mismatch`, `multiple-push-urls` or
`credential-unavailable`. A refused `github.connection.activity` line for `push-credential` or
`fetch-credential` names why the credential was not handed over: `channel-refused` means a
connection reached the one-use channel without its token, `channel-unavailable` with its
`channelError` that the channel could not be opened, and `invalid-or-expired-token` or
`missing-permission` that GitHub no longer accepts the connection. A `github.fetch.stage-failed` line names the
stage at which a fetch stopped. If none of these lines appear, consult the general Git sync
entries instead.

**Resolution**

1. Open the Knowledge Pods hub, add a GitHub connection or repair the existing one, and make sure
   a Pod admits the repository.
2. Make sure the remote's push address names that repository; a remote with several push
   addresses, or one that differs from its fetch address, is refused rather than guessed.
3. Retry the operation. A `channel-unavailable` with `access-denied` or `name-too-long` points to
   the temporary directory: free space or permissions there must allow a private socket.
4. Behind a proxy or a private certificate authority, the native transport is not supported in
   this release. Do not disable TLS verification to work around it.
