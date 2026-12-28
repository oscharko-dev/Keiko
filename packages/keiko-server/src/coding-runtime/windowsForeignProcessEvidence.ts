import { childrenByParent, type UnguardedProcessEntry } from "./windowsProcessTable.js";

/** Keeps exact identities for proven foreign processes that are still present. */
export class WindowsForeignProcessEvidence {
  private previous = new Map<number, string>();
  private foreign = new Map<number, string>();

  public observe(
    table: readonly UnguardedProcessEntry[],
    rootCreatedAt: string,
    run: ReadonlyMap<number, string>,
  ): void {
    const stable = table.filter(
      (entry) =>
        this.previous.get(entry.pid) === entry.createdAt && run.get(entry.pid) !== entry.createdAt,
    );
    const start = BigInt(rootCreatedAt);
    const anchors = stable.filter(
      (entry) => this.includes(entry) || BigInt(entry.createdAt) < start,
    );
    this.foreign = foreignBranches(anchors, childrenByParent(stable));
    this.previous = new Map(table.map((entry) => [entry.pid, entry.createdAt]));
  }

  public includes(entry: UnguardedProcessEntry): boolean {
    return this.foreign.get(entry.pid) === entry.createdAt;
  }
}

function foreignBranches(
  parents: UnguardedProcessEntry[],
  children: ReadonlyMap<number, readonly UnguardedProcessEntry[]>,
): Map<number, string> {
  // The earlier table saw both identities. Seeing the same parent again brackets that
  // observation, even if Windows enumerated the earlier table while processes were changing.
  const foreign = new Map(parents.map((entry) => [entry.pid, entry.createdAt]));
  for (const parent of parents) {
    for (const child of children.get(parent.pid) ?? []) {
      if (foreign.has(child.pid) || BigInt(child.createdAt) <= BigInt(parent.createdAt)) continue;
      foreign.set(child.pid, child.createdAt);
      parents.push(child);
    }
  }
  return foreign;
}
