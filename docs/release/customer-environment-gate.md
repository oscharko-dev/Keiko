# Customer environment release gate

A stable tag push starts portable assembly, the published reference controls and npm staging in
parallel. The staged customer profiles start as soon as the single npm tarball is uploaded.
They install that exact archive into fresh consumers with npm lifecycle scripts disabled. The
controls use exact versions from npm. All five profiles use GitHub standard runners.
The native runtime qualification and the five staged customer profiles use the existing
[stable tag build]'s artifact ID and SHA-256. The publisher verifies both customer matrices and
the aggregate receipt in the exact authorized tag build before publishing the qualified bytes.

[stable tag build]: ../qa/hotfix-lane.md#release-side

| Profile                     | Customer behavior required                                                                                                                                                                                                                                                                           | Historical control                                                                                                 |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| Windows application control | A standard-account Workbench run succeeds while enforced AppLocker refuses the unsigned process supervisor. The outcome is `process-guard-unavailable`.                                                                                                                                              | npm 1.7.2 must fail at the start of the run with an observed AppLocker block. No published release passes yet.     |
| macOS Seatbelt              | A standard-account Workbench run succeeds on a machine without Keiko's Endpoint Security extension. The installed run records its own operation under Seatbelt.                                                                                                                                      | npm 1.7.2 is the reference. The existing macOS native boundary qualification continues to exercise kernel denials. |
| Workbench recovery          | After an interrupted model turn the restarted installation retains the recovery record. Acknowledging recovery and starting a new task yields a distinct successful run. A concurrent gateway settings change makes the Workbench refresh a stale readiness check while the recovery record remains. | npm 1.7.1 retains a recovery record and refuses the successor with a withheld model check.                         |
| Pod turns                   | One installed server completes 120 grounded questions with a connected, indexed synthetic Knowledge Pod. The activity log accounts for the tool-authority registrations.                                                                                                                             | npm 1.7.1 completes the first 64 questions and refuses question 65 through the authority registry.                 |
| Workbench memory            | A 16 GiB Windows runner completes a real Workbench run while a bounded allocation holds physical available memory between 3.125 and 4.25 GiB. The model endpoint is the loopback LiteLLM fixture.                                                                                                    | npm 1.7.0 waits on memory admission in the same range. npm 1.7.1 already contains the memory fix.                  |

The Windows case requires an enforced OS denial for an unsigned canary and for the shipped
supervisor on each package version. The gate records Workbench success and the unavailable process
guard separately. The Windows result supplies no positive OS sandbox attestation.

The lab produces closed receipts for exact version, archive digest, Git commit, GitHub attempt and
lab version. The required job refuses missing, extra, stale or unexpected outcomes. A historical
package must reproduce the expected failure class before the control passes. The job summary
records elapsed minutes per case and runner minutes from the GitHub job timestamps. Any failed or
skipped profile blocks publication. Rerun the whole **Portable assets** workflow on the stable tag
to produce a fresh result set. A rerun of **Release** reuses the already authorized tag-build evidence.

After npm 1.7.2 is published, the owner can dispatch **Coding Workbench customer-shape
qualification** on the gate branch with `calibrate_customer_environment` enabled. This runs the
published controls with no staged candidate. `customer_profile` narrows a calibration to one
profile; a tag build always runs all five. `customer_candidate` names an exact unreleased commit of
one of this repository's branches: the run packs it as a tag build does and qualifies that archive
instead of the published controls. A candidate run approves nothing for publication. The tag build runs the independent controls and the staged profiles as overlapping branches. The fixtures use a loopback LiteLLM-compatible endpoint,
synthetic data and disposable user state. The workflow retains only closed verdicts and timings.

## Release timing

The tag build summaries record installed-case elapsed time and GitHub runner minutes per profile.
The critical path through the tag build is the longest of portable assembly, the reference
controls, native npm qualification and the staged customer profiles. The release log marks
successful npm root version, integrity and dist-tag verification. The tag-push run creation and
that marker bound the overall elapsed time. The target is below 60 minutes.

For 1.7.1, the package had passed the registry check by 56 minutes 58 seconds, when registry
smoke began. The whole npm publish step ended at 57 minutes 34 seconds. The
[tag build](https://github.com/oscharko-dev/Keiko/actions/runs/50686619024) took 23 minutes 28 seconds.
The [Release run](https://github.com/oscharko-dev/Keiko/actions/runs/50689175512) began 32 seconds
later. Its serial path included 4 minutes 36 seconds of npm staging and 7 minutes 33 seconds for
the longest native qualification. The hotfix lane moved both into the tag build. The new
critical path and the RED/GREEN profile runner minutes need hosted measurement.
