# Running Keiko behind Nexus, Artifactory and corporate proxies

For administrators whose computers reach packages only through an artifact gateway, such as Sonatype
Nexus Repository or JFrog Artifactory, and often only through a corporate forward proxy.

For package managers Keiko reads the same configuration that `npm`, `pip`,
`uv` and Maven read on the computer, so a computer that already installs packages through the
gateway is mostly set up. Keiko never takes a source or a credential from a file inside an opened
project.

## What reads packages

| Path                                               | Source                                                   |
| -------------------------------------------------- | -------------------------------------------------------- |
| Update check and in-app update (npm installations) | npm configuration, for the `@oscharko-dev` scope         |
| Portable update check and download                 | [Release mirror](#portable-release-mirror) or GitHub     |
| Dependency install of a governed check             | npm configuration, `registry` and `@scope:registry`      |
| npm builds in a Coding run                         | npm configuration                                        |
| `pip` and `uv` in a Coding run                     | pip and uv configuration; an index one names serves both |
| Maven builds in a Coding run                       | `~/.m2/settings.xml` and `~/.m2/settings-security.xml`   |

A configured source that Keiko cannot use, for example an unreadable configuration file, is reported
in the Activity Log. The update check and governed checks then stop instead of using a public
registry.

The dependency install of a governed check leaves `package.json` and the lockfile as they are. It does
change `node_modules`: npm installs what they require, directly or indirectly, and removes every
other package there, also one installed by hand without saving it or added with `npm link`.

## 1. Set up the gateway

1. **npm:** a proxy repository for `https://registry.npmjs.org` and a group that contains it. The
   group must serve the `@oscharko-dev` scope and the packages it depends on; a quarantine or
   firewall rule must admit them.
2. **New Keiko releases:** the proxy's metadata age decides how soon a new release becomes visible.
   Keep it short, or invalidate the proxy's cache after a release.
3. **PyPI:** a proxy repository for `https://pypi.org`.
4. **Maven:** a proxy repository for Maven Central and a group, if your builds use Maven.

## 2. Configure each computer

For updates, dependency checks and native runs, use absolute paths or explicit home references
for npm user configuration, global configuration and prefix settings. Use absolute paths for
pip and uv configuration files and their configuration directories. Keiko rejects paths relative
to the launch directory. It also rejects merged npm settings longer than 262,144 characters.
Shorten the configuration or use your package manager in a configured terminal.

1. **npm:** set `registry=` to the npm group in the global npm config (`<npm prefix>/etc/npmrc`) or
   in each person's `~/.npmrc`. Put the person's credential under the group's path in `~/.npmrc`:
   `//<gateway host>/<group path>/:_authToken=<token>`, or `:_auth=` with base64 of
   `user:password`. A separate `@oscharko-dev:registry=` is needed only when Keiko's scope comes
   from another repository. A governed check also reads your own scopes from the registry that
   `@<scope>:registry=` names; a scope whose registry Keiko cannot use fails and is never looked up
   in the default registry.
2. **pip and uv:** set `index-url` in `pip.conf` (`pip.ini` on Windows), or `index-url` or a default
   `[[index]]` in `uv.toml`, to the PyPI repository's `simple/` URL. A credential goes in the URL
   (`https://user:token@host/...`) or, for a named uv index, in `UV_INDEX_<NAME>_USERNAME` and
   `UV_INDEX_<NAME>_PASSWORD`.
   Use `https` for pip to protect the login in transit.
3. **Maven:** a `<mirror>` in `settings.xml` that points at the Maven group, with its `<server>`
   credential.
   In the Maven and npm relay, in npm verification and in the update check, use HTTPS for
   registry sign-in. Keiko refuses an HTTP login through a forward proxy or to an external
   address. A direct HTTP login works only when every address of the registry is private or
   loopback. A proxy exemption selects the direct route. Keiko still checks the addresses on
   each connection. The first time you use this connection, Keiko shows an information notice
   for that registry on this installation. Switch the registry URL to HTTPS to encrypt the login.
4. **Proxy and certificate authority:** set `KEIKO_HTTPS_PROXY`, `KEIKO_NO_PROXY` and
   `KEIKO_CA_BUNDLE_PATH` ([administrator controls](administrator-controls.md)). Put the gateway's
   host in `KEIKO_NO_PROXY` when the computers reach it directly. A `KEIKO_NO_PROXY` rule
   without a port, written as `domain`, `.domain` or `*.domain`, exempts that name and all its
   subdomains. `host:port` applies to that host and port only; `.domain:port` and `*.domain:port`
   also cover the subdomains on that port. `*` exempts everything, but only without a port. If the gateway is reached through
   the proxy and the computers cannot resolve public host names, confirm in the gateway
   configuration file that your proxy applies Keiko's blocked-address policy
   (`egress.acknowledgeProxiedHostnamePolicy: true`). The proxy may be an `http://` or `https://`
   address. For npm, Keiko also trusts the operating system's certificate store and the file in
   `NODE_EXTRA_CA_CERTS`; a governed check and the in-app update also trust the
   `cafile` or `ca` of your npm configuration. The update check and the Coding run's package
   sources do not read those two settings.

For Keiko's gateway requests, `.example.org:443` and `*.example.org:443` bypass the proxy for
the base domain and its subdomains on port 443, including HTTPS with the default port. Other ports
still use the proxy unless another rule applies. A bare `*` bypasses every host on every port.
A wildcard with a port such as `*:443` matches nothing. See [the outbound proxy rules](../adr/ADR-0038-outbound-egress.md).

## 3. Checklist

- [ ] `npm view @oscharko-dev/keiko version` on the computer returns the latest release.
- [ ] `pip download --no-deps six` on the computer succeeds without internet access.
- [ ] Keiko's update check shows the latest release. In the Activity Log, `update.registry.checked`
      shows `registrySource: configured` and no failure.
- [ ] A Coding run that installs an npm and a Python package succeeds. Its
      `coding-runtime.native-build-settings.admitted` line counts the bound sources in
      `relayNpmBoundCount` and `relayPypiBoundCount`, with no `relayRefusalReasons`.
- [ ] A governed check on a project with npm dependencies installs them. If it cannot, the editor's
      Problems panel names the reason: an untrusted certificate, a proxy that refuses or does not
      answer, a registry that does not answer, or a scope whose registry cannot be used. See
      [a governed check cannot install the project's packages](../troubleshooting/governed-check-package-registry.md).

If a step fails, see
[repository dependencies in Coding runs](../troubleshooting/coding-workbench-repository-dependencies.md).

## What a Coding run reads from pip

A run has a private home directory. Keiko copies the index settings (`index-url` and
`extra-index-url`) into the run's configuration. It does not carry over `find-links`,
`PIP_NO_INDEX` or `trusted-host`. If your team installs from a folder of wheels, publish them
to the configured index for Coding runs. For a private certificate authority, follow step 4 above.

## Portable release mirror

Set `KEIKO_PORTABLE_RELEASE_MIRROR=https://mirror.example` in the environment that starts
Keiko and restart it. Use a lowercase HTTPS origin on the default port, without a login,
path, query or fragment. The existing network and proxy policy must admit that destination.
A mirror on a private network address is refused by default, unlike a configured npm
registry. Set `KEIKO_ALLOW_PRIVATE_EGRESS=true` to admit it.
Remove the setting and restart to use GitHub again. A malformed setting or failed mirror
blocks the portable update without a public fallback.

Serve the original GitHub release JSON under `/repos/oscharko-dev/keiko/releases/latest`
and `/repos/oscharko-dev/keiko/releases/<numeric-id>`. Keep the original GitHub asset URLs
in those records. Keiko requests their paths on the mirror, for example
`/oscharko-dev/Keiko/releases/download/v1.2.3/keiko-windows-x64.zip`. Serve all files directly,
including manifests and checksums. Redirects fail the check. Keiko verifies the published
release evidence before installing. The npm registry has its own settings.

## Not supported yet

- A registry address that answers with a redirect. Keiko's update check does not follow it, so that
  no credential reaches another address, and reports the failed read as `failure: http-status` in
  `update.registry.checked`. Set `registry=` to the final address.
- A forward proxy that requires a login
  ([#4879](https://github.com/oscharko-dev/Keiko/issues/4879)).
- Installing packages from `keiko verify` on the command line; it checks what is installed. Only the
  checks inside the Keiko application install a project's packages.
- Package managers other than npm, pip, uv and Maven in a Coding run, for example Yarn Berry, Go,
  Cargo, NuGet, or Gradle repositories declared in build scripts.
