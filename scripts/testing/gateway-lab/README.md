# Gateway-only lab

The gateway-only profile of the all-round lab (#4857), built for #4877. It runs Keiko's own code
with real clients (npm, pip, uv, Maven, Gradle) against a real Sonatype Nexus Repository, in a network where the
only way to a package is the gateway.

```bash
GATEWAY_LAB_USER=<reader> GATEWAY_LAB_PASSWORD=<password> \
  npm run lab:gateway -- --nexus http://127.0.0.1:8081 [--setup] [--keiko-root <checkout>] \
  [--out <dir>] [--grep <case-id>] [--use-nexus-truststore]
```

## How it isolates Keiko

- Keiko and every client get a forward proxy that refuses every destination and records its host.
  Only the gateway's host is in `NO_PROXY`. A refused attempt on a public package host
  (`registry.npmjs.org`, `pypi.org`, `files.pythonhosted.org`, `github.com`, `api.github.com`) fails
  the run, even when every case passed.
- Keiko and the clients reach the gateway only through a recording tap on loopback. A case passes
  only when its client succeeded and the tap saw the gateway serve the package during the case.
- The lab writes its own `.npmrc` and `pip.conf` into a private home under the system temp folder,
  with the gateway as the only source. It never reads or changes the machine's own configuration,
  and the in-app update case installs into a private prefix, never over the installed Keiko.
- The cases load Keiko's built modules of the checkout under test (`--keiko-root`) in-process: the
  update check, the update session with the real command runner, the verifier's dependency install,
  and the repository relay with the build settings of a native Coding run. The Coding-run cases
  start npm, pip and uv with the environment Keiko prepares for a native run; they do not start the
  coding runtime itself. No container runtime is needed for Keiko; only the gateway runs in one.

## Cases

| Id                                 | What it proves                                                                            |
| ---------------------------------- | ----------------------------------------------------------------------------------------- |
| `update-check`                     | The update check reads the latest Keiko release from the gateway                          |
| `in-app-update`                    | The in-app update (`npm install --global`) installs that release from the gateway         |
| `verifier-install`                 | A governed check's dependency install reads the project's packages from the gateway       |
| `coding-run-npm`                   | `npm install` in a Coding run reads through Keiko's repository relay from the gateway     |
| `coding-run-pip`                   | `pip install` in a Coding run reads through Keiko's repository relay from the gateway     |
| `coding-run-uv`                    | `uv pip install` in a Coding run reads through Keiko's repository relay from the gateway  |
| `coding-run-gradle`                | Gradle in a Coding run resolves a build that names no repository through the Maven mirror |
| `coding-run-maven-wrapper`         | The Maven wrapper in a Coding run downloads Maven through the same mirror (needs `mvn`)   |
| `coding-run-maven-unusable-login`  | Maven in a Coding run says why a repository login cannot be used (needs `mvn` and Java)   |
| `coding-run-gradle-unusable-login` | The same for Gradle, which reads Maven repositories through the relayed mirror            |

## The gateway

The lab reaches the gateway over plain `http` (`--nexus http://...`), because its tap records
requests and cannot read TLS.

The lab needs four repositories. With `--setup` and `GATEWAY_LAB_ADMIN_USER` /
`GATEWAY_LAB_ADMIN_PASSWORD` it creates the ones that are absent through the Nexus REST API and
changes nothing else; the report lists what it created.

| Repository             | Type        | Remote                            |
| ---------------------- | ----------- | --------------------------------- |
| `keiko-lab-npm-proxy`  | npm proxy   | `https://registry.npmjs.org`      |
| `keiko-lab-npm-group`  | npm group   | `keiko-lab-npm-proxy`             |
| `keiko-lab-pypi-proxy` | PyPI proxy  | `https://pypi.org`                |
| `keiko-lab-maven`      | Maven proxy | `https://repo1.maven.org/maven2/` |

`--use-nexus-truststore` sets the proxies to trust Nexus's own truststore, for a gateway whose
outbound traffic passes a TLS-inspecting proxy.

Nexus Community Edition serves no package content until its End User License Agreement is
accepted. Metadata reads work before that, so the update check can pass while every download case
fails with `(gateway answered 403)`. The lab never accepts the agreement; the gateway's operator
does, once, in the onboarding wizard or through `PUT /service/rest/v1/system/eula`.

- **Developer machine:** an existing Nexus. Create a reader account for the lab, then run once with
  `--setup`.
- **CI:** a `sonatype/nexus3` service container. The job reads the initial admin password from
  `/nexus-data/admin.password` in the container, accepts the agreement as the gateway's operator,
  and runs the lab with `--setup`.

## Result

`<out>/result.json` and `<out>/summary.md` (default `.keiko-lab/gateway/`): lab version (its number
and a digest of its sources), product version, platform, gateway server, each case with status,
duration and, for a failure, its reason and the gateway's error answers by status code, the refused
egress hosts, and the repositories the lab created. The report holds no credentials, package
content or paths.

Exit codes: `0` every selected case passed and no public host was tried; `1` a case failed or a
public host was tried; `2` no trustworthy result (gateway unreachable, setup failed, a client
missing).

## Negative control

Run the lab with `--keiko-root` pointing at a built checkout without the #4877 fix
(`npm run build:packages` there). On `dev` before #4877, five cases fail and pass with the fix;
`coding-run-npm` passes on both, because the repository relay already served npm in Coding runs.

### Automated update control

The scheduled gateway control builds the parent of the registry repair and the current checkout.
The same lab runs the update check against each build and an isolated loopback metadata fixture.
The candidate must exit 0 after reading the advertised version through the recording tap. The
older checkout must exit 1 because it selected a public registry behind the deny proxy. The
gateway refuses that hostname before CONNECT under ADR-0038. The control checks the exact,
body-free policy reason and requires an empty proxy trace on both runs. Exit 2, unrelated
assertions, different instrument versions and missing reports all fail the control.

Run `node scripts/testing/gateway-lab/negative-control.mjs /path/to/built-parent` from the built
current checkout. The fixture accepts anonymous metadata reads on loopback. The full installation
suite still needs a prepared artifact gateway and its package clients.
