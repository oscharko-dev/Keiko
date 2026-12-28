# A governed check cannot install the project's packages

| Field             | Value                                                                                                                                                                                                                                                                                 |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Severity          | High                                                                                                                                                                                                                                                                                  |
| Surface           | Local UI / Workspace                                                                                                                                                                                                                                                                  |
| Stable identifier | `registry-certificate-untrusted`, `registry-certificate-invalid`, `registry-tls-mismatch`, `registry-proxy-refused`, `registry-proxy-unreachable`, `registry-unreachable`, `registry-unusable`, `registry-scope-unusable`, `lockfile-registry-mismatch`, `installed-platform-foreign` |

**Symptom**

A verification run in the editor ends as failed, every check in it is skipped, and the Problems
panel says that the project's packages could not be installed and names the reason.

**Root Cause**

Before the checks run, Keiko installs the project's npm packages from the registries that the
computer's npm configuration names. It ends the install as soon as it is certain that a registry
cannot be used, and it never falls back to the public registry. It also runs no check with installed
packages that belong to another operating system.

**Diagnostic Steps**

The `editor.verification.dependencies` line of the Activity Log carries the reason in
`refusalReason`:

```bash
keiko support export   # prints the path of the private report it writes
keiko support analyze <report.json>
```

`npm ping` in a terminal shows whether npm itself reaches the registry on that computer.

**Resolution**

- `registry-certificate-untrusted`: add the company's certificate authority to the operating
  system's store, or name its PEM file in `KEIKO_CA_BUNDLE_PATH`. Certificate checks stay on.
- `registry-certificate-invalid`: the certificate of the registry or the proxy is not valid: expired, not
  valid yet, revoked, issued for another host name, or with a key that is too weak. Check this
  computer's clock and the address, then ask the server's operator.
- `registry-tls-mismatch`: the address says `https`, and the server does not speak TLS. Correct the
  address.
- `registry-proxy-refused`: the proxy does not allow the registry or asks for a login. Allow the
  registry, or put its host in `KEIKO_NO_PROXY` when it is reached directly.
- `registry-proxy-unreachable`: check the addresses in `KEIKO_HTTPS_PROXY` and, for an `http`
  registry, `KEIKO_HTTP_PROXY`.
- `registry-unreachable`: check the registry's address and the network.
- `registry-unusable`: the npm configuration of the default registry cannot be read, holds a
  placeholder without a value, or its login cannot be used.
- `registry-scope-unusable`: the same for the registry of a single scope (`@<scope>:registry=`), or
  its login would cross a proxy unencrypted. Use an `https` address.
- `lockfile-registry-mismatch`: a package scope has a registry of its own, and the lockfile names
  another registry for a package than the npm configuration does. Create the lockfile again with
  this configuration.
- `installed-platform-foreign`: `node_modules` was installed for another operating system, for
  example by `npm install` inside a Linux container that shares the folder. Remove `node_modules` and
  run `npm ci` (without a lockfile `npm install`) on this computer. Give the container a
  `node_modules` volume of its own, or the next install there replaces the packages again.

Settings: [Keiko behind Nexus, Artifactory and corporate proxies](../trust/package-gateways.md).
