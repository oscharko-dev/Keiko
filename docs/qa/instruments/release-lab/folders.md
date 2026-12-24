# Folder package qualification

Use only trusted release inputs. For LAB-0141 put both the verified portable ZIP and the corresponding
generic `.standalone.zip` in a private `LAB-0141/` folder. For LAB-0113 use the portable ZIP and
the `.npm.zip` from the transport prerelease in `LAB-0113/`. Put an `assets.json` in each folder
with `target`, `version`, `source` and either `npm` or `standalone`. The latter two values are the
lowercase SHA-256 digests of the portable and corresponding folder ZIP from the verified releases.
Run the command once per target. macOS executable permissions are read from the archive metadata.

```sh
node scripts/testing/release-lab/qualify.mjs cases --case LAB-0141 --case LAB-0113 \
  --evidence "$PRIVATE_CAPTURE_ROOT" --out "$PRIVATE_RESULT"
```

The archive checks verify a private copy and extract one entry at a time from that copy. They
validate the original setup manifest and exact source digest. The owner execute bit must survive
the repack. LAB-0141 compares the portable payload embedded in the
standalone archive. LAB-0113 compares retained Node files, exclusions, npm, the native retrieval
runtime and its license. It checks the locked public package origins and integrity fields. Removing
or changing a retained entry, adding pruned headers, and altering download metadata must each trip
the corresponding comparison.

The archive command identifies both ZIP digests and verifies the recorded files.
LAB-0141 passed the v1.7.0 payload comparisons and controls for macOS arm64, macOS x64
and Windows x64. LAB-0113 passed the v1.6.0 macOS arm64 archive, lockfile and controls.
Both archive receipts use lab version
`1+d502a8740b74cd8c62f0f06bb4b478c09dd8f6cbdc32a09c254bc111d45bfb21`.

## Native folder checks

The native command uses the same capture inputs and a disposable root. Run it on a non-root macOS
account whose physical CPU and Node architecture match the archive target. It runs light and dark
Chromium sessions against the same ZIP digests. The driver directly invokes the extracted Start
and Stop scripts and binds the live health response, launch ID and process to the bundled Node
executable. After the shipped Start script launches Keiko, the driver explicitly opens an isolated
Chromium profile and pairs the page through the application's session route. The first launch must
show Gateway Setup with no Settings rail. After Stop, the driver writes one unactivated Chat model
to the private application-state gateway configuration. The profile stores only model metadata.
The next Start gets a synthetic parser value in its child environment and has no provider listener
or permitted provider connection. The separately paired UI opens Settings and shows the
organization-managed Updates heading. The native receipt carries the target, platform, theme,
source ZIP, folder ZIP and bundled Node digests.

```sh
node scripts/testing/release-lab/qualify.mjs native-folders --case LAB-0141 --case LAB-0113 \
  --evidence "$PRIVATE_CAPTURE_ROOT" --out "$PRIVATE_NATIVE_RESULT"
```

LAB-0141 confines writes to the private application state and its exact CLI lifecycle guard under
the disposable home. The installed CLI must refuse to create a guard for a second state directory,
and the real Start must publish the assigned guard. A packaged Node probe must fail to write to the
folder or connect to a second, listening loopback port. Both Start drivers reserve one additional
private inbound listener for the installed BFF runtime. A named preload maps only that real
ephemeral listen call to the reserved port and binds its successful callback to the observed PID
and launch ID. Seatbelt denies an unassigned listener and protected observer-file writes.
The shipped scripts must start a healthy process, render the installed workspace and update status,
and stop with lifecycle evidence. After Stop, the driver checks final folder contents, the two
allowed paths in the private home, and observed process
descendants. The preload records Node TCP attempts. Swallowed filesystem write attempts, native
descendant dial attempts and detached descendants that leave the observed tree remain open.

LAB-0113 checks the same guard boundary after the clean first Start and Stop. For native LAB-0113,
add `registry/` under `LAB-0113/` with the genuine tgz bytes from the shipped
lockfile. Name each file `<sha512-in-hex>.tgz`, using the corresponding `sha512-` integrity value
decoded to hex. The local mirror serves only paths in the lock and records the paths requested.
It serves each tarball from the same private copy whose full integrity it verified. Include every target-specific dependency npm
requests, including Keiko and the target Coding runtime. The lab sets the folder's own `.npmrc`
in the private extracted copies. It checks the exact bundled Node and npm command line, the
installation marker, the target runtime version and the runtime executable's digest against the
same locked tarball. A separate offline control runs the same bundled `npm ci` in two disposable
projects with the same synthetic dependency and lock. Both installs must complete. Only the run
with `--ignore-scripts=false` may create the dependency's harmless `postinstall` marker. The shipped
install must pass `--ignore-scripts`. Its lab script shell records any attempted invocation and
refuses execution.

The driver exercises an intentionally corrupted transfer before the clean install and requires an
integrity refusal, no marker and no live UI. The successful install runs inside an enclosing npm
workspace and shows Gateway Setup. After Stop and mirror closure, the driver seeds the private
profile and starts offline from the same folder to check Settings and Updates. Its
receipt carries the lockfile and target runtime digests, the count of requested locked tarballs
and the server's runtime readiness on both launches. Runtime execution and model admission require
separate evidence.

On macOS arm64, the original v1.7.0 standalone folder passed LAB-0141 and its controls in both
themes. The original v1.6.0 npm folder also passed LAB-0113 in both themes. Its first launch used
53 locked tarballs. Its offline restart retained the exact 1.1.11 runtime and the native readiness
reported on first launch. Both receipts use lab version
`1+ac0b8fa2734aab0af7eed9b6a2ba770f9ea52c56d02eeae153ec79dc281ccf91`.
Native execution on Intel Mac and Windows remains open.

## LAB-0154 portable update admission and staging

```sh
node "$lab/qualify.mjs" cases --case LAB-0154 --evidence "$PRIVATE/portable" \
  --out "$PRIVATE/portable-update.json"
```

Use the official portable release files for the host's macOS architecture. Under `LAB-0154/current/`
provide `assets.json` with `target`, `version` and `source`, the SHA-256 from the signed manifest.
Include `keiko-<target>.zip` and `<target>-portable-manifest.json`. The driver
requires currently valid release trust and exact archive bytes before it runs the bundled Node and
the shipped `portable setup` command. Setup uses a disposable, user-owned managed root on the
home volume. The driver keeps the verified extracted source read-only during setup.

The installed server must admit the actual registration. A separate disposable registration with
a changed launcher digest must fail admission and attestation. The normal native-copy verifier
receives copies of the installed launcher and supervisor bound to their digests from the verified
archive. Both controls must reject changed bytes and an extra hard link. The lab records local
`codesign` display evidence and the closed registration and copy outcomes.

The case also requires a strictly newer release under `LAB-0154/candidate/` with the
same three files, the official `<target>-SHA256SUMS.txt`, and the corresponding immutable GitHub
release JSON saved as `release.json`. The current release's bundled Node runs its installed
preflight, candidate authority and stager. The transport fixture serves only the captured release
bytes at the normal fetch boundary under network denial. It supplies no trusted keys, approval
decisions, clocks or platform verification results.

The authentic candidate must stage with its declared negative Apple signing and notarization
evidence. The staged bundle's local signing inspection must find no Developer ID team. Handing a
modified signed manifest to preflight must block candidate issuance. A replayed candidate claim,
an archive modified in transit and a symlinked stage path must each fail their owning guard. The
driver checks that the original archives still match their signed digests.

These observations cover the real managed setup, native-copy verification, unsigned update
staging and stage-path custody. Native coordinator process ownership, atomic cutover, relaunch,
live GitHub transport and qualification on a supported external volume require separate evidence.

The macOS arm64 run passed setup, staging and the negative controls using native v1.6.0 setup and
the official v1.7.0 candidate. Its receipt uses lab version
`1+13f98a71ec2c677b34b5b865bba8a7349efccf4a3e342edc046aba4fb70ca0f2`.
The v1.7.0 to v1.7.1 update also passed admission, native-copy verification, unsigned staging
and their negative controls on macOS arm64 with lab version
`1+5e3c3b769e7932218f3eff64f7aedffe33f3c90f97fec9a1ed3433e7f6036e5c`.

## LAB-0430 native portable cutover

Use the official macOS arm64 1.7.0 and 1.7.1 captures in the LAB-0154 layout.
The installed Updates window must fetch the live 1.7.1 release, start the real native
handoff and verify the full receipt sequence. The successor must serve health on the old
loopback origin from a distinct launcher generation. The negative control occupies the
disposable backup path, then requires a visible failure before commit and verifies that the
original generation and registration remain active. Each arm uses a private managed
installation. The browser observes the opener handoff and the pre-cutover UI. The
post-cutover witness consists of native ownership, durable receipts and same-origin health.
A named loopback model metadata fixture refuses startup traffic with HTTP 503. The
update uses the live release path throughout.

```sh
node "$lab/qualify.mjs" cases --case LAB-0430 --evidence "$PRIVATE/portable" \
  --out "$PRIVATE/portable-cutover.json"
```

The installed macOS arm64 run passed in Light and Dark with lab version
`1+b6c85b00fb44a13ac367034ab1a707d82d011923797808ff627b7f9118833c15`.
Each positive arm fetched GitHub release `490479042` asset `912902963`, replaced the
directory on the same volume, observed a distinct successor on the original origin and
validated all 14 native receipts. Each backup-path control refused the update before
commit and preserved the original generation. macOS x64, external volumes and a paired
browser session after cutover remain open.

## LAB-0413 published standalone companions

Use a private capture from when the selected release was the official latest release. The
case pins the v1.7.0 and v1.7.1 publications separately. Save the latest-release response
and the matching immutable release record as `latest.json` and `release.json` alongside all
six portable and standalone ZIPs for macOS arm64, macOS x64 and Windows x64.

```sh
node "$lab/qualify.mjs" cases --case LAB-0413 --evidence "$PRIVATE/standalone" \
  --out "$PRIVATE/standalone-publication.json"
```

The lab verifies each published size and SHA-256, binds each companion manifest to its
portable archive and records the three exact asset pairs. Controls mix release IDs, remove a
companion, add an extra Linux archive, change a companion's version and alter the expected
digest for a real captured archive.

All six archives and negative controls passed for v1.7.1 release `490479042` and v1.7.0 release
`490207902` with lab version
`1+416e2d45f115c65afc64919a43a65a72dfedda6248179b9dbc854390c02aa3cb`.
Native launch and byte-for-byte payload comparison have separate cases.
