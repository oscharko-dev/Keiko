// Which operating system an installed npm tree was built for (FU-1219-52.3). A package with native
// parts names one optional package per platform (`@esbuild/linux-x64`, `@esbuild/darwin-arm64`), and
// npm installs only those of the platform it installs for. Its hidden lockfile records each one it
// installed with the `os` it is bound to and leaves out the others, so a tree that an install inside
// a Linux container left in a Mac's folder shows there. A check on such a tree fails on a missing
// binary, which is not a failure of the project.
//
// The tree is only named foreign where the record proves it: a package has optional packages bound
// to an operating system, none of those installed runs on this one, and another one it names is not
// installed. A tree that holds this system's variant beside others (a build for several platforms),
// or everything a package names (`npm install --force` of an older npm), stays as it is. The CPU is
// not compared: Rosetta and Windows on Arm run x64 packages, and the project's Node.js may be built
// for another CPU than Keiko's.
//
// Pure: the caller reads and parses the hidden lockfile within its own cap.

type Entry = Readonly<Record<string, unknown>>;

const INSTALL_FOLDER = "node_modules/";

function isEntry(value: unknown): value is Entry {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// The entry `name` resolves to from the package at `location`, looked up as Node.js does: in the
// package's own `node_modules` first, then in each one above it up to the root's.
function resolvedEntry(packages: Entry, location: string, name: string): Entry | undefined {
  let folder = location;
  for (;;) {
    const parent = folder === "" ? "" : `${folder}/`;
    const entry = packages[`${parent}${INSTALL_FOLDER}${name}`];
    if (isEntry(entry)) return entry;
    if (folder === "") return undefined;
    folder = folder.slice(0, Math.max(0, folder.lastIndexOf(INSTALL_FOLDER) - 1));
  }
}

// npm's own rule for the `os` field (npm-install-checks): none of the negated values, and one of
// the others where there are any. Undefined when the entry is bound to no operating system.
function runsOn(entry: Entry, os: string): boolean | undefined {
  const listed: unknown = typeof entry.os === "string" ? [entry.os] : entry.os;
  if (!Array.isArray(listed) || listed.length === 0) return undefined;
  const values: readonly unknown[] = listed;
  if (
    !values.every(
      (value): value is string => typeof value === "string" && /^!?[a-z][a-z0-9]*$/u.test(value),
    )
  ) {
    return undefined;
  }
  if (values.length === 1 && values[0] === "any") return undefined;
  if (values.includes(`!${os}`)) return false;
  return values.includes(os) || values.every((value) => value.startsWith("!"));
}

function lacksVariantFor(packages: Entry, location: string, entry: Entry, os: string): boolean {
  if (!isEntry(entry.optionalDependencies)) return false;
  const named = Object.keys(entry.optionalDependencies);
  const installed = named
    .map((name) => resolvedEntry(packages, location, name))
    .filter((variant) => variant !== undefined);
  const platforms = installed.map((variant) => ({
    optional: variant.optional === true,
    compatible: runsOn(variant, os),
  }));
  return (
    installed.length < named.length &&
    platforms.some(({ optional, compatible }) => optional && compatible === false) &&
    !platforms.some(({ compatible }) => compatible === true)
  );
}

/** Whether npm's hidden lockfile proves that its tree was installed for another system than `os`. */
export function builtForAnotherSystem(hiddenLockfile: Entry | undefined, os: string): boolean {
  const packages = hiddenLockfile?.packages;
  return (
    isEntry(packages) &&
    Object.entries(packages).some(
      ([location, entry]) => isEntry(entry) && lacksVariantFor(packages, location, entry, os),
    )
  );
}
