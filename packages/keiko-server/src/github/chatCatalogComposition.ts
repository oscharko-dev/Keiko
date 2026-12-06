import { randomUUID } from "node:crypto";
import { createKeikoToolCatalog, compileToolProjection } from "@oscharko-dev/keiko-tool-catalog";
import {
  NATIVE_TOOL_CATALOG_RUNTIME,
  type ToolDescriptor,
} from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import type {
  ToolConsumerActionIdentity,
  ToolEffectGuard,
} from "@oscharko-dev/keiko-contracts/runtime/governed-tool-bridge";
import { JIRA_MUTATION_OPERATIONS } from "@oscharko-dev/keiko-contracts/runtime/atlassian-connectors";
import { createCatalogToolBinder } from "../tool-catalog/catalogToolDispatch.js";
import type {
  CatalogConsumer,
  CatalogHandlerResult,
  CatalogToolBinder,
  CatalogToolBinderInput,
  CatalogToolBinderOptions,
  CatalogToolHandlerBinding,
} from "../tool-catalog/catalogToolPorts.js";
import { requireDispatch } from "../tool-catalog/catalogToolErrors.js";
import type { ManagedProviderCatalog } from "../tool-catalog/managedProviderCatalog.js";
import type { GitHubChatSource } from "./chatTurn.js";
import {
  githubCatalogAdmission,
  githubCatalogConsumer,
  isGitHubCatalogAction,
  type GitHubCatalogConsumer,
  type GitHubCatalogContext,
} from "./chatCatalogRuntime.js";

type RoundCatalog = Pick<ManagedProviderCatalog<CatalogConsumer>, "catalog" | "projection">;

export function withGitHubProjection(
  primary: RoundCatalog,
  github: GitHubChatSource | undefined,
): RoundCatalog {
  if (github === undefined) return primary;
  const { profile } = primary.projection;
  const entries = [primary.projection, github.managed.projection].flatMap((projection) =>
    projection.tools.map(({ alias, ...descriptor }) => ({ alias, descriptor })),
  );
  const catalog = createKeikoToolCatalog(
    [
      {
        profile,
        adapterDialect: { id: "gateway-json-schema", version: 1 },
        adapterRuntime: NATIVE_TOOL_CATALOG_RUNTIME,
        entries,
      },
    ],
    [],
    { referenceTimeMs: Date.now() },
  );
  return { catalog, projection: compileToolProjection(catalog, profile) };
}

interface Combined<Primary extends CatalogConsumer> extends CatalogConsumer {
  readonly context: Primary["context"];
  readonly action: Primary["action"] | GitHubCatalogConsumer["action"];
  readonly guard:
    | (ToolEffectGuard & { readonly source: "primary"; readonly primary: Primary["guard"] })
    | (GitHubCatalogConsumer["guard"] & { readonly source: "github" });
}

function primaryBinding<Primary extends CatalogConsumer>(
  binding: CatalogToolHandlerBinding<Primary>,
): CatalogToolHandlerBinding<Combined<Primary>> {
  return {
    ...binding,
    execute: (args, context): Promise<CatalogHandlerResult> => {
      const wrapped = context.mutationGuard;
      requireDispatch(wrapped.source === "primary", "denied", "authority-invalid");
      return binding.execute(args, {
        ...context,
        mutationGuard: { ...wrapped.primary, check: context.beforeEffect },
      });
    },
  };
}

function githubBinding<Primary extends CatalogConsumer>(
  binding: CatalogToolHandlerBinding<GitHubCatalogConsumer>,
  github: GitHubCatalogContext,
): CatalogToolHandlerBinding<Combined<Primary>> {
  return {
    ...binding,
    execute: (args, context): Promise<CatalogHandlerResult> => {
      requireDispatch(context.mutationGuard.source === "github", "denied", "authority-invalid");
      return binding.execute(args, {
        ...github,
        signal: AbortSignal.any([github.signal, context.signal]),
        actionId: context.actionId,
        invocationId: context.invocationId,
        beforeEffect: context.beforeEffect,
        mutationGuard: context.mutationGuard,
        pageSequence: context.pageSequence,
        createCursor: context.createCursor,
      });
    },
  };
}

const JIRA_WRITES: ReadonlySet<unknown> = new Set(JIRA_MUTATION_OPERATIONS);
const INVALID = { ok: false, reason: "authority-invalid" } as const;

function mayWrite(action: ToolConsumerActionIdentity): boolean {
  return (
    ("tool" in action && JIRA_WRITES.has(action.tool)) ||
    ("risk" in action && action.risk === "write")
  );
}

/**
 * What the model may already hold from GitHub: a read in this turn, or untrusted observations that
 * the retained conversation history re-supplies. Either one withholds every write.
 */
export type GitHubObservationSource = Pick<GitHubChatSource, "hasRead" | "retainsObservations">;

export function combinedAuthority<Primary extends CatalogConsumer>(
  primary: CatalogToolBinderInput<Primary>,
  github: GitHubCatalogContext,
  activate: GitHubObservationSource,
): CatalogToolBinderInput<Combined<Primary>>["authorityPort"] {
  type Authority = CatalogToolBinderInput<Combined<Primary>>["authorityPort"];
  const local = githubCatalogAdmission(github).authorityPort;
  const permitted = (action: ToolConsumerActionIdentity): boolean =>
    !mayWrite(action) || !(activate.hasRead() || activate.retainsObservations());
  return {
    preview: (capability, action): ReturnType<Authority["preview"]> => {
      if (isGitHubCatalogAction(action)) return local.preview(github.authority, action);
      return permitted(action) ? primary.authorityPort.preview(capability, action) : INVALID;
    },
    admit: (capability, action): ReturnType<Authority["admit"]> => {
      if (isGitHubCatalogAction(action)) {
        const admitted = local.admit(github.authority, action);
        return admitted.ok
          ? {
              ok: true,
              mutationGuard: { source: "github", ...admitted.mutationGuard },
            }
          : admitted;
      }
      if (!permitted(action)) return INVALID;
      const admitted = primary.authorityPort.admit(capability, action);
      return admitted.ok
        ? {
            ok: true,
            mutationGuard: {
              source: "primary",
              primary: admitted.mutationGuard,
              check: () => permitted(action) && admitted.mutationGuard.check(),
            },
          }
        : admitted;
    },
  };
}

function combinedConsumer<Primary extends CatalogConsumer>(
  primary: CatalogToolBinderInput<Primary>,
  context: GitHubCatalogContext,
): CatalogToolBinderInput<Combined<Primary>>["consumerPort"] {
  const port = primary.consumerPort;
  return {
    scope: (current) => ({
      primary: port.scope(current),
      github: githubCatalogConsumer.scope(context),
    }),
    staleReason: port.staleReason,
    requiredEffects: (action): ToolDescriptor["effects"] =>
      isGitHubCatalogAction(action) ? ["connector-access"] : port.requiredEffects(action),
    captureAction: (handler, value, override, profile): Combined<Primary>["action"] | undefined => {
      const github = githubCatalogConsumer.captureApprovedAction(value);
      if (github !== undefined && github.githubOperation === handler.binding?.catalogAction)
        return github;
      const original = primary.handlerBindings.find(
        (binding) => binding.descriptorDigest === handler.descriptor.descriptorDigest,
      );
      // Chat has no private native-Read override in this binder; a future one must compose it.
      if (override !== undefined) return undefined;
      return port.captureAction(
        { descriptor: handler.descriptor, binding: original },
        value,
        undefined,
        profile,
      );
    },
    captureApprovedAction: (value) =>
      githubCatalogConsumer.captureApprovedAction(value) ?? port.captureApprovedAction(value),
  };
}

function combinedApproval<Primary extends CatalogConsumer>(
  primary: CatalogToolBinderInput<Primary>["approvalPort"],
): CatalogToolBinderInput<Combined<Primary>>["approvalPort"] {
  return {
    available: (action, context) =>
      !isGitHubCatalogAction(action) && primary.available(action, context),
    request: (action, context) =>
      isGitHubCatalogAction(action) ? Promise.resolve(undefined) : primary.request(action, context),
    preflight: (action, context) =>
      isGitHubCatalogAction(action)
        ? Promise.resolve()
        : (primary.preflight?.(action, context) ?? Promise.resolve()),
  };
}

/**
 * For a turn without an active GitHub scope. Earlier GitHub content can still be before the model,
 * through the stored history, after the Pod was unbound or became unavailable. The primary
 * authority then offers and admits no write either.
 */
export function withoutWritesAfterGitHub<Primary extends CatalogConsumer>(
  primary: CatalogToolBinderInput<Primary>,
  retained: () => boolean,
): CatalogToolBinderInput<Primary> {
  const { authorityPort } = primary;
  const withheld = (action: ToolConsumerActionIdentity): boolean => mayWrite(action) && retained();
  return {
    ...primary,
    authorityPort: {
      preview: (capability, action) =>
        withheld(action) ? INVALID : authorityPort.preview(capability, action),
      admit: (capability, action) =>
        withheld(action) ? INVALID : authorityPort.admit(capability, action),
    },
  };
}

/** One production binder shares the primary scope and its budget across both providers. */
export function bindWithGitHub<Primary extends CatalogConsumer>(
  initial: RoundCatalog,
  primary: CatalogToolBinderInput<Primary>,
  options: CatalogToolBinderOptions<Primary>,
  github: GitHubChatSource,
): CatalogToolBinder {
  const active = github.active();
  // Preserve the projection identity even if a pending reservation was revoked before binding.
  const combined = withGitHubProjection(initial, github);
  if (active === undefined) {
    return createCatalogToolBinder(
      {
        ...withoutWritesAfterGitHub(primary, github.retainsObservations),
        projection: combined.projection,
      },
      { ...options, catalog: combined.catalog },
    );
  }
  const context = active.context;
  return createCatalogToolBinder<Combined<Primary>>(
    {
      ...primary,
      projection: combined.projection,
      handlerBindings: [
        ...primary.handlerBindings.map((binding) => primaryBinding<Primary>(binding)),
        ...github.managed.handlerBindings.map((binding) =>
          githubBinding<Primary>(binding, context),
        ),
      ],
      consumerPort: combinedConsumer(primary, context),
      authorityPort: combinedAuthority(primary, context, github),
      approvalPort: combinedApproval<Primary>(primary.approvalPort),
    },
    { ...options, catalog: combined.catalog, mintId: randomUUID },
  );
}
