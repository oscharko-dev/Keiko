interface ActiveLocalKnowledgeIndexingRun {
  readonly capsuleId: string;
  readonly controller: AbortController;
  jobId?: string;
}

export class LocalKnowledgeIndexingBusyError extends Error {
  constructor() {
    super("An indexing job for this capsule is already starting.");
    this.name = "LocalKnowledgeIndexingBusyError";
  }
}

export class LocalKnowledgeIndexingRegistry {
  private readonly runsByCapsule = new Map<string, ActiveLocalKnowledgeIndexingRun>();
  private readonly runsByJobId = new Map<string, ActiveLocalKnowledgeIndexingRun>();

  /**
   * Takes the capsule for one run, or refuses while another run holds it. The controller of
   * a run is the only way to interrupt it, so it is never replaced. Only the run that was given one
   * attaches its job and calls `complete`.
   */
  start(capsuleId: string): AbortController {
    if (this.runsByCapsule.has(capsuleId)) throw new LocalKnowledgeIndexingBusyError();
    const controller = new AbortController();
    this.runsByCapsule.set(capsuleId, { capsuleId, controller });
    return controller;
  }

  attachJobId(capsuleId: string, jobId: string): void {
    const run = this.runsByCapsule.get(capsuleId);
    if (run === undefined) {
      return;
    }
    if (run.jobId !== undefined) {
      this.runsByJobId.delete(run.jobId);
    }
    run.jobId = jobId;
    this.runsByJobId.set(jobId, run);
  }

  cancel(capsuleId: string): boolean {
    const run = this.runsByCapsule.get(capsuleId);
    if (run === undefined) {
      return false;
    }
    run.controller.abort();
    return true;
  }

  isActiveCapsule(capsuleId: string): boolean {
    return this.runsByCapsule.has(capsuleId);
  }

  /** The job of the run that holds the capsule; undefined without a run or before its job started. */
  activeJobId(capsuleId: string): string | undefined {
    return this.runsByCapsule.get(capsuleId)?.jobId;
  }

  isActiveJob(jobId: string): boolean {
    return this.runsByJobId.has(jobId);
  }

  complete(capsuleId: string): void {
    const run = this.runsByCapsule.get(capsuleId);
    if (run === undefined) {
      return;
    }
    if (run.jobId !== undefined) {
      this.runsByJobId.delete(run.jobId);
    }
    this.runsByCapsule.delete(capsuleId);
  }

  reset(): void {
    for (const run of this.runsByCapsule.values()) {
      run.controller.abort();
    }
    this.runsByCapsule.clear();
    this.runsByJobId.clear();
  }
}

export const localKnowledgeIndexingRegistry = new LocalKnowledgeIndexingRegistry();
