# ADR-0185: Host-agnostic Jira provider and governed connector HTTP

## Status

Accepted for #4610 Part A under Epic #4601.

## Context

Jira's Data Center adapter and HTTP port contracts already live in `keiko-connectors`. Keiko's
server also owned the Jira operation registry, tool metadata, result projections, and concrete
HTTP implementation. A second host needs access to those same implementations.

## Decision

### D1 — Jira provider and adapters

`keiko-connectors` owns the operation registry, descriptors, schemas, discovery, shared tool
guidance, result projections, and connector adapters. It may import `keiko-contracts`,
`keiko-security`, and the pure `keiko-tool-catalog` through their package exports. Connection
resolution, mutation execution, store access, dispatch faults, and activity reporting use
composition ports. The provider compiles declarations on demand. Descriptor bounds remain fixed
by the shared contract values that the Keiko composition enforces. Host modules that use individual
Jira helpers import the corresponding package subpaths, preserving their existing load boundaries.

### D2 — Governed HTTP

`keiko-connector-runtime` owns the concrete Atlassian HTTP ports, saved-target admission, and
request lifecycle. It uses `keiko-model-gateway/internal/http` for `gatewayFetch`, DNS, and the
existing egress policy helpers. Its other dependencies are contracts, security, and connectors.
Keiko supplies the credential and target-admission stores, lifecycle callbacks, Activity Log
sink, and vetted diagnostic projection at composition. Catalog binding, approvals, journals,
routes, and stores remain in `keiko-server`. The current protocol and tool admission remain
governed by [ADR-0181](ADR-0181-shared-managed-mcp-host.md).

The Activity Log identity binds the catalog's registration and emission sites. The development
build retains the published 1.5.14 registry and code-module inventory at their exact release
identity so historical diagnostics remain readable across the relocation.

### D3 — Distribution and follow-up

The product bundle includes both packages. The Jira provider's host-independent entry point
constructs the same catalog that Keiko uses. The standalone composition, its stdio protocol
surface and packaging, and the GitHub connector are planned under #4610 Part B and the remaining
children of Epic #4601.

## Verification

The canonical catalog fingerprint binds operation identity, contract digest, schemas, description,
and shared guidance. The hermetic provider test lists tools without opening a connection.
The package graph, import policy, and their negative fixtures keep host and direct egress
dependencies outside the provider. The Activity Log scenario tests cover registered operation
semantics through the Keiko composition. Product-package assembly verifies the bundled surface.

## Amends

- [ADR-0019](ADR-0019-modular-package-architecture.md) for the package graph.
- [ADR-0128](ADR-0128-atlassian-connector-authority-and-security-design.md) for provider and HTTP ownership.
- [ADR-0181](ADR-0181-shared-managed-mcp-host.md) for catalog ownership and composition.
