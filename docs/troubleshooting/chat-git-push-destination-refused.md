# A Chat push is refused because of its address

| Field             | Value                                                                                        |
| ----------------- | -------------------------------------------------------------------------------------------- |
| Severity          | Medium                                                                                       |
| Surface           | Local UI                                                                                     |
| Stable identifier | `destination-not-allowed`, `destination-ambiguous`, `destination-too-long`, `chat.git.write` |

**Symptom**

A push requested in Chat ends without a card and without a change. The Chat Git card reads one of:

- "Keiko does not push to this address. Remove the login or password from the remote address, or
  use an address whose host Keiko can check."
- "The push address cannot be shown unambiguously for review."
- "The push address is too long to show for review."

**Root Cause**

Before anyone is asked, Keiko reads the remote's push addresses as Git resolves them and shows each
one on the card as host and path (ADR-0098, #4615). A push is refused when the card could not show
what Git would do, or when the push could not run afterwards:

- `destination-not-allowed`: the address carries a password, a login on a transport other than ssh
  (`ssh`, `git+ssh`, `ssh+git`), or a host Keiko cannot check. The executor refuses such an address,
  so nobody is asked to approve a push that cannot run.
- `destination-ambiguous`: Git and a reader of the address would name different hosts, for example
  an scp path with an "@" of its own (`evil.example:x@github.com:r`), a bracketed host after an
  "@" past the login (Git ends the host at the "]" after the first "@[" anywhere in the address),
  a login with a bracket in it (`[evil.example]@github.com:o/r` makes Git contact
  `evil.example`), a "?", "#" or escaped character in an ssh login, or an address with a carriage
  return in it.
- `destination-too-long`: the addresses do not fit the card, or the remote has more push addresses
  than one bounded read holds.

**Diagnostic Steps**

```bash
keiko support export   # prints the path of the private report it writes
keiko support analyze <report.json> --json
```

In the timeline, the `chat.git.write` line for `git.push` carries `outcome: "blocked"`, the closed
`reason` above and `errorKind: "unsafe-target"` for the first two. The line never contains the
address. List the remote's push addresses in the repository itself:

```bash
git remote get-url --push --all <remote>
```

**Resolution**

1. Remove any login or password from the push address, for example with
   `git remote set-url --push <remote> https://<host>/<owner>/<repository>.git`. Credentials for
   hosted GitHub come from the GitHub connection in Knowledge Pods; other hosts use your own Git
   credential setup.
2. Use a plain address: `https://<host>/<path>`, `ssh://<user>@<host>/<path>` or
   `<user>@<host>:<path>`, without "@" in the path and without brackets except around an IPv6
   address.
3. Remove surplus push addresses with `git remote set-url --delete --push <remote> <address>`.
4. Ask for the push again in Chat; the new card shows the current destination. Never approve a card
   whose destination you did not read.
