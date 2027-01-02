# GitHub fetch, pull or push needs a GitHub connection

| Field             | Value                                                                                                                                                      |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Severity          | Medium                                                                                                                                                     |
| Surface           | Local UI                                                                                                                                                   |
| Stable identifier | `github-connection-required`, `github.push.preflight`, `github.connection.activity`, `git.draft-target.resolved`, `coding-context.github-remote.evaluated` |

**Symptom**

Keiko stops a fetch, pull, push or pull request when hosted GitHub or a configured company server
requires a GitHub Pod connection. A Workbench run can also recognize that its previously admitted
company server was disconnected. Chat and the Git window direct you to Knowledge Pods to restore the
connection or repository access.

**Root Cause**

Keiko reaches hosted GitHub only through a GitHub connection configured in the Knowledge Pods hub
whose Pod admits the repository (ADR-0098, #4614). It does not use `gh`, and it does not hand a
GitHub remote to the person's own Git credential helpers. Git receives the connection's credential
over a one-use local channel that only Keiko's helper can reach. Without a connection that admits
the repository, the remote is refused as `github-connection-required`; an anonymous fetch of a
public repository still works.

A transfer that uses a GitHub connection gets its proxy and certificate authorities from Keiko.
When Git uses the computer's own sign-in or reads anonymously, a proxy named in the system or user
Git files is used first, and Keiko's egress proxy applies where Git names none. An empty proxy value
requests a direct connection. Keiko's bypass list and company certificate apply in both cases. Keiko
follows includes in those files, and your own Git file applies to the transfer as it does for Git.

A repository's own configuration does not decide certificates, proxy or login. Where the repository holds such a
setting, for any address or remote, a fetch, pull or push with the computer's own sign-in stops
before it contacts a server. Move the setting into your user or system Git
configuration and remove it from the repository. Transfer tuning such as `http.version` or
`http.postBuffer` stays usable there.

**Diagnostic Steps**

```bash
keiko support export   # prints the path of the private report it writes
keiko support analyze <report.json> --json
```

In the timeline, look for `git.machine.transport` under the operation's correlation ID.
`transportSource` names Keiko (`keiko`), Git (`git-config`), no settings (`none`), or a refusal
before sending (`unavailable`). A server that could not be reached received no transfer. When a
push broke off during sending, fetch before you try again to see which commits arrived.

In the timeline, `github.push.preflight` carries a closed `bindingOutcome` that names why the push
could or could not use a connection. `connected` and `unconnected` (a local or non-GitHub
destination) are not refusals. The refusals are:

- `no-pod`, `ambiguous`, `not-in-scope` and `url-mismatch`: no Pod binds the remote, more than one
  Pod binds it to different connections or repositories, the Pod does not admit the repository, or
  the fetch address names another repository than the push address;
- `credential-unavailable` and `storage-unavailable`: the connection holds no usable credential, or
  Keiko could not read its connection storage;
- `multiple-push-urls` and `missing-push-url`: the remote has several push addresses or none;
- `expected-mismatch` and `destination-changed`: the remote no longer names the repository the
  person approved, or its push addresses differ from the ones reviewed on the card;
- `invalid-remote`: the address is not one Keiko can classify;
- `authority` and `aborted`: the approval no longer holds, or the request was cancelled;
- `preparation-unavailable`: the preparation threw before it could decide.

`github.sync.preflight` uses the subset `connected`, `no-pod`, `ambiguous`, `not-in-scope`,
`url-mismatch`, `authority` and `credential-unavailable`.
When a Coding Workbench run started on a GitHub server whose connection was removed since,
`git.draft-target.resolved` carries `github-connection-required` and `coding-context.github-remote.evaluated` names
the reason in `outcome`: `remote-not-github` (no GitHub Pod for that server), `repository-not-in-pod`,
`connection-ambiguous`, `connection-outdated` or `connection-store-unreadable`. An SSH `origin` of a
server with its own web port reads as `remote-drift` instead, with the same reason line.
A refused `github.connection.activity` line for `push-credential` or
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
4. For `ambiguous`, make exactly one Pod bind the remote: remove the repository from the other Pod or
   remove the extra connection, so the same address no longer resolves to two connections, then
   retry.
5. For `destination-changed`, the remote's push addresses changed after the card was shown. Read the
   addresses again in the repository settings, then start the push again so a new card shows the
   current destination. Never approve a card whose destination you did not read.
6. For connected clone, fetch and push through a corporate proxy, set `KEIKO_HTTPS_PROXY` in the environment
   that starts Keiko. Check `KEIKO_NO_PROXY` for hosts that should connect directly. For a private
   certificate authority, set `KEIKO_CA_BUNDLE_PATH` to a readable PEM bundle. Restart Keiko and
   retry the operation with TLS verification enabled.
7. For repositories using the computer's credentials, put `http.proxy` and `http.sslCAInfo` directly
   in the user or system Git configuration, including a matching `[http "https://host:port/"]`
   section if needed. If the terminal reads a separate company file through `include.path` or
   `includeIf`, ask the administrator to place the settings directly in a protected scope or set
   them in Keiko. Check `remote.origin.proxy` if one remote behaves differently.
   See [administrator controls](../trust/administrator-controls.md).
