import type { CodingRunLiveness } from "./codingRunLiveness.js";
import type { EditorAgentAuthorityRegistry } from "../editor/agentAuthorityRegistry.js";
import type { CodingRunPauseCall, CodingRunPausePass } from "./codingRunPauseHold.js";
import { CodingRuntimeAuthorityService } from "./runtimeAuthorityService.js";
import {
  capabilitiesForRun,
  createInMemoryRuntimeCapabilityStore,
  type RuntimeCapabilityAudience,
  type RuntimeCapabilityResolution,
} from "./runtimeCapabilityStore.js";

const MAX_RECENT_SETTLEMENTS = 32;

/** Indexes credentials and supervisors by their server-allocated run identities. */
export class RuntimeRunAuthorities {
  private readonly capabilities = createInMemoryRuntimeCapabilityStore();
  private readonly active = new Map<string, CodingRuntimeAuthorityService>();
  private readonly recent = new Map<string, CodingRuntimeAuthorityService>();

  public constructor(private readonly registry: EditorAgentAuthorityRegistry) {}

  public begin(runId: string): CodingRuntimeAuthorityService {
    if (this.active.has(runId) || this.recent.has(runId)) throw new Error("active-run-conflict");
    const authority = new CodingRuntimeAuthorityService(
      this.registry,
      undefined,
      undefined,
      undefined,
      capabilitiesForRun(this.capabilities, runId),
    );
    this.active.set(runId, authority);
    return authority;
  }

  public running(runId: string): CodingRuntimeAuthorityService | undefined {
    return this.active.get(runId);
  }

  public known(runId: string): CodingRuntimeAuthorityService | undefined {
    return this.active.get(runId) ?? this.recent.get(runId);
  }

  public authenticate(
    capability: string,
    audience: RuntimeCapabilityAudience,
  ): RuntimeCapabilityResolution {
    const result = this.capabilities.authenticate(capability, Date.now());
    if (!result.ok) return result;
    return result.binding.audience === audience && this.active.has(result.binding.runId)
      ? result
      : { ok: false, reason: "invalid" };
  }

  /** Enters the pause gate of the run a capability names (`CodingRuntimeAuthorityService`). */
  public enterPause(capability: string, call: CodingRunPauseCall): CodingRunPausePass | undefined {
    const result = this.capabilities.authenticate(capability, Date.now());
    if (!result.ok) return undefined;
    return this.active.get(result.binding.runId)?.enterPause(capability, call);
  }

  /** Enters the pause gate of a live run by its id, for the MCP relay's run-bound binding. */
  public enterRunPause(runId: string, call: CodingRunPauseCall): CodingRunPausePass | undefined {
    const authority = this.active.get(runId);
    return authority?.enterRunPause(runId, call, () => this.active.get(runId) === authority);
  }

  /** Watches a live run's authority by its id, for the MCP relay's run-bound binding. */
  public watchRun(runId: string): CodingRunLiveness | undefined {
    const authority = this.active.get(runId);
    return authority?.watchRun(runId, () => this.active.get(runId) === authority);
  }

  public soleRun(): string | undefined {
    return this.active.size === 1 ? this.active.keys().next().value : undefined;
  }

  public release(runId: string): void {
    const authority = this.active.get(runId);
    if (authority === undefined) return;
    this.active.delete(runId);
    this.capabilities.forgetRun(runId);
    // A call held in this run's pause no longer authenticates: it wakes and ends (#4698 R10).
    authority.wakeHeldCalls();
    this.recent.set(runId, authority);
    const oldest = this.recent.keys().next().value;
    if (this.recent.size > MAX_RECENT_SETTLEMENTS && oldest !== undefined)
      this.recent.delete(oldest);
  }
}
