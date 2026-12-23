# Autonomous quality gates

Keiko ships autonomously only when repository-owned and live-promoted required checks provide
independent, exact-current-head evidence that proves the candidate clean. For that required
evidence, a missing, skipped, neutral, stale, cancelled, timed-out, quota-paced, or differently
produced result is blocking. Advisory output carries no merge authority; every finding it does emit
is still repaired. Acknowledgement, dismissal, admin bypass, and threshold relaxation are not repair
paths.

## Enforced thresholds

- Sonar unresolved pull-request issues and new violations: `0`.
- Sonar new-code coverage: `>= 85%`.
- Sonar new-code duplication: `<= 3%` until Issue #2874 can safely synchronize a `<= 1%` OSS gate.
- Sonar new-code ratings: maintainability `A`, reliability `A`, and security `A`.
- Sonar security hotspots reviewed: `100%` on new code and overall.
- Semantic clone groups introduced by the diff: `0` at `>= 100` tokens and `>= 10` lines.
- Secrets introduced anywhere in the pull-request commit range: `0`.
- TypeScript and lint: strict, no `any`, explicit returns, and `0` warnings.
- Complexity and function size: cyclomatic complexity `<= 10` and `<= 50` non-comment lines per
  function.
- Package/file coverage: no committed per-file or per-package ratchet regression.
- Deterministic performance proxies: every governed bundle, retrieval-latency, retrieval-quality,
  context-quality, and immutable performance-evidence regression fails in repository-owned gates.
- Automated-review findings: `0` unresolved blocking findings and all conversations resolved.

The 85% coverage floor is constitutional, not aspirational. Per-file floors and package ratchets
prevent a high aggregate from hiding untested changed code. Mutation testing remains the deeper
scheduled/manual proof for security-critical code; it is not placed on every pull-request critical
path because its multi-hour runtime would turn availability into merge authority.

## Parallel gate topology

The protected `ci` context aggregates independent jobs and fails closed if any dependency is not
successful:

- core quality: typecheck, formatting, architecture, contract, package, security, retrieval,
  evidence, and regression gates;
- the whole-repository lint (`Repository lint`);
- sharded package/UI/script coverage, reassembled in one job that on `dev` also runs the full Sonar
  analysis over the reassembled evidence (ADR-0131 amendment 2026-11-21);
- the release build, shipped-dependency audit, SBOM, package-install, and runtime smoke lane;
- Linux/macOS cross-platform smoke, plus the same full Windows proof unless the trusted
  base-revision classifier positively identifies every changed pull-request path as
  non-Windows-relevant; pushes, merge groups, and manual runs always use the full matrix. The
  Windows proof also runs the recursive-search suites (walker, search, index, containment and
  Files) under native separators, letter case and reparse points (#4432), as a required step;
- the UI lint, typecheck, build, browser smoke, and release-evidence lane;
- Fallow semantic duplicate analysis over changed files only; and
- Gitleaks over every addition in the pull-request commit range, including intermediate commits.

The aggregate permits only the documented editor fast-path and documentation-only skips. For a pull
request positively classified as non-Windows-relevant, the Windows matrix leg is not created; the
successful cross-platform matrix result therefore carries no separate Windows skip result. Every
selected dependency that fails, is cancelled, or is skipped makes `ci` fail. Network and 5xx
failures from npm's audit endpoint receive bounded retries; a real advisory or an exhausted retry
budget remains a hard failure.

The jobs run concurrently. Full mutation, extended end-to-end, and reference-machine performance
measurements remain scheduled or release-owned; fast deterministic proxies and affected-area tests
stay on every pull request.

## Hosted supplemental checks

Socket remains independently required. SonarCloud is no longer a protected context: pull requests
are held by the `SonarJS rules on the changed files` step and by the SonarCloud analysis of their
changed files inside `ci` (ADR-0131 amendment 2026-12-05; the local `gates:sonar` scan is a
supplement the author runs, never a pull-request check), and `dev` is analyzed in full after integration (ADR-0131 amendment 2026-11-21). CodeRabbit uses the assertive profile on every
`dev` pull request and every subsequent push with auto-pause disabled. Its status is not required
because PR #2876 proved quota can omit a review while reporting success. When CodeRabbit emits an
inline finding, GitHub's conversation-resolution requirement blocks merge until the thread is
resolved. Repair remains mandatory policy, but GitHub's resolved bit alone is not proof of a code
change in this quota-tolerant interim topology.

Keiko for Quality is retired by [ADR-0176](../adr/ADR-0176-retire-keiko-for-quality.md) and is
not a producer here. CodeRabbit is the only review producer that publishes findings on a pull
request.

CodSpeed and Greptile are retired under ADR-0169. Their Apps, workflows, policies, validators, and
protected contexts are absent. The canaries proved that Greptile quota could omit current-head
review and that shared-runner CodSpeed comparisons could report materially different regressions
for unchanged inputs. Neither provider produced dependable merge evidence.

Actual performance merge authority stays with `npm run check:retrieval-latency`,
`npm run check:retrieval-quality`, `npm run check:grounded-retrieval-quality`,
`npm run check:context-quality`, `npm run check:editor-bundle-size`,
`npm run check:editor-release-evidence`, and, after integration (#4808),
`npm run check:perf-evidence`. The exact pull-request E2E checks are `npm run test:e2e:smoke`,
`npm run test:e2e:smoke:firefox`, `npm run test:e2e:smoke:webkit`,
`npm run test:e2e:editor-run-verification-2215`, `npm run test:e2e:editor-debugging-2348`, and
`npm run test:e2e:editor-m11-closeout-2533`. The stable protected set contains nine App-bound checks
and no hosted performance dashboard or quota-paced reviewer status.

Hosted products are not described as open-source merely because their service is free for a public
repository. The merge-critical foundation is repository-owned and implemented with open-source
tooling. No payment method or paid entitlement may be introduced to restore a retired provider.

## Sonar independence

Since the ADR-0131 amendment of 2026-11-21 the full SonarCloud analysis runs on every push to
`dev`, and `scripts/check-sonar-main-quality-gate.mjs` verifies it; since the amendment of
2026-12-19 both run in `sonar-dev-analysis.yml` after the CI run completed, as a signal that gates no
release; pull
requests are held by `check:sonar-rules` and by the SonarCloud analysis of their changed files
inside `ci`; the local `gates:sonar` scan supplements them without being enforced by a workflow.
`scripts/check-sonar-pr-quality-gate.mjs` validates that pull-request analysis in `coverage-sonar`
(ADR-0131 amendment 2026-12-05). The repository validator binds the exact current head, native gate status,
custom gate definition, metric values, unresolved issue count, and new-violation count. No review
bot or retired aggregate participates in that decision.
