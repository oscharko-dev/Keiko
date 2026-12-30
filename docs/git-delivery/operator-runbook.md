# Governed Git Delivery Operator Runbook

This runbook is for maintainers and operators who support and audit governed Git delivery.
It assumes the implementation from Epic #470 is present and verified by the
[verification matrix](verification-matrix.md).

## Rollout prerequisites

1. Confirm each workspace that should use governed Git delivery is registered and has an available Git
   worktree. The surface is part of the deployment; routes are not hidden behind a deployment enable
   flag. There is no deployment enable flag.

2. Confirm a GitHub connection in the Knowledge Pods hub admits the repository. Pull requests,
   merges, CI reads and pushes to GitHub use that connection; no product path spawns `gh`, and the
   credential stays in the connection's custody. Without such a connection, GitHub fetch, pull and
   push fail closed with `github-connection-required`. Opening a pull request and reading the
   repository's issues, pull requests and CI checks also need GitHub issue access for that checkout
   (Settings). Without it a Coding Workbench run still pushes its branch, and its pull request stops
   with `github-access-required`.

3. For a remote that is neither hosted GitHub nor on a server with a GitHub connection, confirm the account Keiko runs as can push to it the same
   way its own shell can: an SSH agent or `~/.ssh` key, or a git credential helper. Such a push runs
   the user's own credential
   configuration and never prompts — a missing credential fails the publish rather than hanging.

4. Confirm `user.name` / `user.email` are configured for the account Keiko runs as, and that any
   signing configuration the repository requires (`commit.gpgsign`, `user.signingkey`, `gpg.format`)
   is present and usable. Governed commit resolves identity and signing as the user's own
   `git commit` does: a machine with no `commit.gpgsign` commits unsigned, a configuration that
   enables signing produces a signed commit, and a commit that cannot be signed FAILS rather than
   landing unsigned. Keiko also signs when the trusted branch-protection read for the target branch
   requires signatures, even without `commit.gpgsign`; then a missing or broken signer fails the
   commit with `signing-failed`, so set up signing (`user.signingkey`, `gpg.format`) before
   committing to such a branch. An unknown or unavailable branch-protection read does not require
   signing.

5. Set `KEIKO_GIT_PUSH=off` where Keiko must not push or
   open pull requests ([administrator controls](../trust/administrator-controls.md)). Clients may request action
   intent, but clients do not assert policy decisions or approval state as authority.

6. Confirm evidence storage is writable if audit export is required. Evidence append is best-effort for
   response availability, but support readiness requires monitoring evidence write failures.

## Branch and sending rules

The built-in rules protect the exact branch names `dev` and `main`. Keiko also checks the
remote’s default branch recorded in the checkout, even when it has a different name.
When a publish preview refuses a target, create a task branch and preview the push again.
The administrator can disable pushes and opening pull requests across the Git window, Chat and
the Coding Workbench with `KEIKO_GIT_PUSH=off`. See [administrator controls](../trust/administrator-controls.md).

## Common workflow

1. Create or switch to an issue branch through the governed local flow.
2. Stage changes through governed staging.
3. Preview the commit. Resolve message-policy violations and intent warnings before execution.
4. Execute the commit. Confirm the result and evidence reference.
5. Preview publish. Resolve protected target, force push, upstream, or non-fast-forward blockers.
6. Execute publish only when the preview is allowed or approved.
7. Open or update the pull request through the governed PR command center.
8. Preview merge. Confirm readiness, eligible strategy, and final approval.
9. Execute merge only after the approval and readiness gates pass.

## Troubleshooting

| Symptom                                      | Likely cause                                                                                                                                | Operator action                                                                                                                                                                             |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Governed Git route reports unavailable       | The project is unknown, the worktree cannot be read, provider tooling is missing, credentials are absent, or policy has no applicable rule. | Register the workspace, fix Git/provider prerequisites, add or repair the GitHub connection in the Knowledge Pods hub, or check the built-in rules and the administrator’s sending setting. |
| Commit preview blocks on message policy      | Conventional Commit or issue-link policy failed.                                                                                            | Fix the message. The failed draft is not persisted in evidence.                                                                                                                             |
| Local mutation blocks before execution       | Preflight found detached HEAD, missing branch, no changes, or unsafe worktree state.                                                        | Follow the typed finding and rerun preview.                                                                                                                                                 |
| Publish blocks a protected/shared target     | The branch matches a protected name or the recorded default branch.                                                                         | Create a task branch and preview it before publishing.                                                                                                                                      |
| Publish rejects after execution              | Provider rejected the push, commonly non-fast-forward, no upstream, auth, permission, or protected ref.                                     | Use the typed rejection reason; do not retry unchanged when disposition is user-fixable.                                                                                                    |
| PR create/update blocks                      | Base branch policy or provider readiness failed.                                                                                            | Select an allowed base or fix provider state.                                                                                                                                               |
| Merge button is disabled                     | Readiness gate found blocking checks, approvals, conflicts, branch protection, draft state, or merge queue position.                        | Resolve provider readiness first. Keiko must not attempt the merge while blockers remain.                                                                                                   |
| Merge rejects after readiness passed         | Provider state changed, rate limit occurred, permission changed, or head SHA changed.                                                       | Re-read readiness, refresh approval if needed, and retry only when typed disposition permits.                                                                                               |
| Evidence is missing for a terminal operation | Evidence persistence failed after response or the block occurred before the kernel evidence path.                                           | Inspect server evidence storage. For commit message-policy blocks, use route response and issue evidence; kernel evidence starts after message-policy acceptance.                           |

## Evidence interpretation

Evidence records are designed to be content-free:

- repo identities, remote refs, provider external ids, and workflow ids are hashed;
- approval token values are never recorded, only token hashes and approval metadata;
- raw provider stdout/stderr is redacted and normalized to typed reason codes;
- records carry counts, branch names, action kinds, lifecycle phase, outcome class, and recovery hints.

Treat `blocked`, `approval-required`, `rejected`, `failed`, and `recovery-required` as terminal governed
outcomes for audit purposes. A terminal outcome is not necessarily a successful repository mutation.

## Residual limits

- Browser evidence for #475-#478 uses deterministic route interception. It proves packaged UI wiring and
  no-bypass behavior, not live provider availability.
- GitHub is the only implemented remote provider in this epic. Contracts preserve provider neutrality,
  but GitLab, Gitea, Bitbucket, and on-prem SCM adapters are future work.
- A GitHub connection in the Knowledge Pods hub that admits the repository is the prerequisite for PR,
  merge, CI and GitHub push operations; `gh` is not used.
- Force push is blocked by default and no governed force-push feature ships in this epic.
- Commit message-policy rejection is shown to the user with typed codes before the kernel runs; it does
  not append a kernel evidence record because no mutation was attempted.
- Evidence append is best-effort and should be monitored before regulated rollout.

## Verification before rollout

Run at least:

```text
npm run check:git-delivery-evidence
npm run typecheck
npm run lint
npm run arch:check
npm run arch:check:negative
npm test
```

For browser-visible changes, refresh:

```text
npm run test:e2e:git-delivery-475
npm run test:e2e:git-publish-476
npm run test:e2e:pr-command-center-477
npm run test:e2e:merge-governance-478
```
