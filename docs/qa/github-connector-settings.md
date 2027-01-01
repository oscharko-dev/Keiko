# GitHub connector connections

GitHub connections are created and managed only in the **Knowledge Pods** hub, in the same form and
card pattern as Jira Pods (owner decision 2026-12-03, ADR-0128 D2). Settings has no connections tab.

In the Knowledge Pods hub, select **Create GitHub Pod**. Name the Pod, then either choose an existing
GitHub connection or select **Add a new connection** and enter the GitHub web URL and a personal
access token. **Verify connection** checks the credential; the account and deployment appear after
GitHub confirms it. The form clears the token when you submit it. Choose the Pod's repositories and
its default repository, then select **Save GitHub Pod**. To replace a token, open the Pod's menu and
select **Update connection**; Keiko verifies the new token at once and moves every Pod that uses the
connection to it.

| Deployment                           | Web URL                                                           | API roots                                          |
| ------------------------------------ | ----------------------------------------------------------------- | -------------------------------------------------- |
| GitHub.com                           | `https://github.com`                                              | `https://api.github.com` and its `/graphql`        |
| Enterprise Cloud with data residency | `https://SUBDOMAIN.ghe.com`                                       | `https://api.SUBDOMAIN.ghe.com` and its `/graphql` |
| Enterprise Server 3.20–3.23          | The installation's HTTPS URL, including its port and context path | `/api/v3` and `/api/graphql` beneath that URL      |

Keiko pins the REST API to `2022-11-28`. Enterprise Server uses the same configured CA bundle,
proxy and address classification as Jira Data Center. Enter a web URL. Keiko derives its API roots
and refuses redirects so the token stays at the verified destination.

The Coding Workbench and the Git Client use the same connection. On every GitHub server they offer
issue binding, pull requests, checks and merges for a checkout whose repository is in a GitHub Pod.
Without a Pod a task still runs, but a push to `github.com`, a `*.ghe.com` tenant or a server that has
a connection is refused until a Pod holds the repository. Only a push to a server without any
connection uses the person's own Git sign-in.

## Token permissions

The user-facing walkthrough, including the full permission table, is [Connecting GitHub](../guides/connecting-github.md).

Use a fine-grained token scoped to the selected repositories wherever GitHub supports the required
endpoints. Use the smallest permission set for the work.

| Capability                                              | Repository permission               |
| ------------------------------------------------------- | ----------------------------------- |
| This milestone's pull request, review and comment reads | Pull requests: read                 |
| Read files at the reviewed commit                       | Contents: read                      |
| Read check results and commit statuses                  | Checks: read, Commit statuses: read |
| Release 1 review publication                            | Pull requests: write                |
| Issue reads; workflow runs and jobs for failed checks   | Issues: read, Actions: read         |
| Issue writes                                            | Issues: write                       |
| Pull request, reviewer and thread writes                | Pull requests: write                |
| Branches, merges and releases                           | Contents: write                     |

GitHub includes Metadata access in a fine-grained token. Some GitHub deployments restrict check-run
access by credential type. Treat an unproven check permission as unknown until the endpoint
answers. For private repositories, GitHub's classic-token check-read endpoint requires the
`repo` scope. See [check-run access](https://docs.github.com/en/rest/checks/runs#list-check-runs-for-a-git-reference),
[review permissions](https://docs.github.com/en/rest/pulls/reviews)
and [GitHub's token documentation](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens).

Saving verifies the account and records any classic scopes and expiration GitHub supplies.
Fine-grained permissions start as **Not yet verified**. A failed repository read may mean the
repository was omitted from the token, approval is pending, or the account lacks access. When
GitHub asks for single sign-on, authorize the token for that organization before retrying. A 500, 502, 503 or 504 is `github-unavailable` (GitHub's side, retry later). A 403 whose message names an organization IP allow list is `ip-allow-list-blocked`; GitHub documents no code for it, so only that wording is read and any other 403 stays `access-forbidden`.

Verifying a connection checks the GitHub identity without selecting a repository. A 404 from an identity or
server metadata probe means the configured URL did not answer as a supported GitHub API. The
repository-unavailable result applies when the request named only the repository: GitHub Pod
repository selection, a plain list such as its pull requests or branches, or a creation in it. When
the request named one item in a bound repository, such as a pull request, issue, file or ref, the
same answer is `github-target-not-found`: it does not exist, or the token may not see it. GitHub
answers both alike, so Keiko does not claim either.

## Custody and verification ownership

`withConnectorCredentialLease`, `replaceConnectorCredential`, and `createConnectorCredentialRetirement`
in `connectorCredentialCore.ts` own the synchronous custody lease, ciphertext replacement and
rollback, retirement, and bounded reconciliation for both connectors. `createKeyedConnectorMetadataFile`
in `connector-credential-metadata.ts` owns file reload, validation and atomic write in the BFF. This
placement reuses `savePrivateJson`, including its Windows owner-only attestation. The connectors
package uses metadata and vault ports, so the custody core remains host-agnostic.

`validateFile` in `github/connectionStore.ts` preserves the generation-bound array envelope with
unique connection ids and secret references. `validateFile` and `bindTargetAdmission` in
`atlassian/credentialMetadataStore.ts` preserve the auth-reference-keyed envelope and its Data Center
target admissions. `withGitHubConnectionStorage` and `GitHubConnectionStorageError` preserve the phase
and closed error kind for GitHub connections. `AtlassianCredentialMetadataStoreError` distinguishes an
unreadable file from invalid JSON and an invalid schema, and carries the closed kind to Jira's cleanup
diagnostic.

`GitHubConnectionCustodyError` in `github-connection-custody.ts` carries a closed connection conflict,
authorization, capacity or contention code. `AtlassianCredentialCustodyError` in
`atlassian-credential-custody.ts` retains field-level auth-scheme validation and the credential
lookup, generation and vault errors that Jira's `custodyErrorResult` in `atlassian/credentialRoutes.ts`
uses for its existing response contract.

The orchestration stays in the adapters because each connector has its own point at which a credential
becomes usable or stops being usable. GitHub's `save` and `verifySaved` recheck the session and
generation on both sides of their GitHub probe. `remove` withdraws the selected generation from metadata
before retiring its ciphertext. Jira stores the selected auth scheme in `createCredential`, rotates
the authentication generation in `updateLivePod`, and uses a separate verification revision in
`beginVerification` and `finishVerification` to discard late probe results. For a Jira Live Pod,
`deleteCredential` first persists the revocation intent. It then removes ciphertext before removing
metadata. Cloud credentials and other Data Center credentials use the same ciphertext-first removal
order. GitHub checks the release and authenticated account through `/meta` and `/user`. Jira checks
Data Center identity through `verifyJiraDataCenterIdentity`. Both use the admission and governed
transport in `connectorEgress.ts`.

`acquirePrivateLease` in `secret-vault-serialization.ts` reserves a SQLite guard inode per vault for
synchronous connector custody. It waits up to 125 ms for that guard across processes. The direct
record leases in `jira-private-session-custody.ts:60` and `:353` stay with their asynchronous owners.
`finishSession` holds its lease through logout and the final record comparison so an old turn cannot
close a replacement session. `withSessionLease` holds its lease until the callback and session
finalization finish. `privateCustodyVault` and `lazyVaultPort` forward the lease while preserving
Jira's lazy opening and error mapping.

Recovery visits only the references Keiko added to its retirement journal after a failed deletion or
rollback. It checks pending entries on the first authorized custody access, including the connection
list, and after a new local journal entry. A replay that a busy lease or a storage fault interrupted
is tried again by the next custody access once a wait has passed: 5 seconds, doubling up to 5
minutes, and back to the start after a clean replay. Reads in between never touch the journal.
Reading an empty journal leaves the vault unopened. Each
entry has its own custody lease. Recovery preserves secrets referenced by active validated metadata.
If the metadata file is missing, the pending entry remains in the journal for a later replay.
For a journaled Jira Live Pod deletion, it removes the matching pending metadata only after the
vault confirms deletion, then removes the journal entry. A missing, empty or older metadata file
therefore cannot trigger a vault sweep. Creating a connection can recreate a missing metadata file
while an update to an existing Jira credential still requires its original record. Jira rollback
reports cleanup failure while preserving the original metadata error.
