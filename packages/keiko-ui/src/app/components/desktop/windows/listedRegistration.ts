import type { ProjectWithAvailability } from "@oscharko-dev/keiko-contracts/bff-wire";

/**
 * Whether a repository list shows this registration. A folder the read surface refuses as Keiko's
 * own (the deny list, its program folder or an installation's payload, ADR-0121 D9) is left out:
 * nobody chose it as a repository. A folder refused only because the operating system could not
 * name it (a parent that became inaccessible) may be a person's repository, so it stays listed,
 * unavailable, and can be removed (#4667). A refusal that names no cause stays out.
 */
export function listedRegistration(project: ProjectWithAvailability): boolean {
  return project.readable !== false || project.readDenial === "unresolvable-name";
}

/**
 * A listed registration whose location the operating system cannot name right now: it is shown as
 * unavailable, never as a repository a window can open, and removed from the Coding Workbench's
 * repository list (#4667).
 */
export function unreadableLocation(project: ProjectWithAvailability): boolean {
  return project.readable === false && project.readDenial === "unresolvable-name";
}
