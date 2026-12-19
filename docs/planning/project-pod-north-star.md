# Project Pod — North Star

The north star of the Project Pod epic [#4765](https://github.com/oscharko-dev/Keiko/issues/4765): what a Project Pod is for and the one procedure it serves.

**The idea in one paragraph.** Many applications carry their business rules only in code,
configuration and old tickets; the specification is missing and the people who knew the reasons
have moved on. A Project Pod turns such an application into one local knowledge base that people
and agents can query, and supports one repeatable procedure to preserve, migrate or rebuild it,
whatever the source and the target: a mainframe system, an ageing JVM service, a CMS site built by
business experts. The procedure never changes; only swappable language packs do. Success means no
module goes live without evidence that it behaves like the one it replaces.

**What it asks for.**

1. **Understand before translating.** Business logic becomes a reviewable specification with exact
   source references before any target code is written.
2. **A neutral core with language packs.** The core knows neutral relations and specification
   formats; each pack maps one language onto them and declares what it can extract and how
   precisely.
3. **People confirm the specification.** A derived rule is a proposal until a person confirms it.
4. **Equivalence is proven, not assumed.** The same confirmed scenarios and recorded data run green
   against old and new before a person releases a module; coverage is always reported.
5. **Sovereign and open.** Everything stays on the customer's machines with the customer's own
   models; context is served read-only through MCP to any agent or tool the customer chooses; every
   derived artefact leaves a body-free audit trail.

**The procedure.** 1. Connect sources (code, configuration, schemas, tickets, wiki). 2. Build the
inventory and graph. 3. Derive the data model. 4. Specify behaviour (decision tables, scenarios,
glossary, screens) with provenance. 5. Sign off each rule. 6. Capture intended behaviour as
executable scenarios and recorded input/output pairs. 7. Build the target module by module. 8. Cut over and track progress. Each stage ends at a gate; the next starts only when it holds.

**Honest limits.** Dynamic calls, reflection and generated code resolve only partly; packs mark
such relations as uncertain. Data models are reliable from schemas, less so from untyped code. The
procedure guarantees that nothing passes unverified and every gap is visible, not that every module
converts without human work.

**Where Keiko stops.** Keiko carries stages 1 to 5 and 8, and stages 6 and 7 for small and medium
applications in the Coding Workbench. Large or regulated programmes that need data-centre dual
runs, large-scale fuzzing or formal proofs use dedicated migration tooling that reads the Project
Pod through MCP.

Plan and order: [#4765](https://github.com/oscharko-dev/Keiko/issues/4765) and its children #4766–#4773 and #4775.
