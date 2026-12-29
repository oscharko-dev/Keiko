import { randomUUID } from "node:crypto";
import {
  createAskHumanOwner,
  type AskHumanAnswerDraft,
  type AskHumanRequestRecord,
  type HumanChannel,
} from "@oscharko-dev/keiko-ask-human";
import type {
  AskHumanAsker,
  AskHumanCallResult,
  AskHumanPresentedRequest,
  AskHumanResponse,
  AskHumanRespondOutcome,
  AskHumanResumption,
} from "@oscharko-dev/keiko-contracts/runtime/ask-human";
import type { AskHumanFormPort } from "@oscharko-dev/keiko-mcp";
import { issueFormTicket, claimFormTicket } from "./capabilities.js";
import { formSigningKey, redactLocalProof } from "./credentials.js";
import type { LocalState } from "./state.js";
import { createSqliteAskHumanStore } from "./store.js";

const surface = "standalone" as const;

// Presentation is a projection of the durable open rows. The list, terminal and page can already
// read a committed row, and settlement removes it from that projection in the commit.
const localChannel: HumanChannel = {
  present: (): Promise<void> => Promise.resolve(),
  withdraw: (): Promise<void> => Promise.resolve(),
};

export interface LocalRequests {
  readonly ask: (input: unknown, asker?: AskHumanAsker) => Promise<AskHumanCallResult>;
  readonly status: (requestId: string) => Promise<AskHumanResumption>;
  readonly listOpen: () => Promise<readonly AskHumanRequestRecord[]>;
  readonly readOpen: (requestId: string) => Promise<AskHumanRequestRecord | undefined>;
  readonly respond: (requestId: string, value: AskHumanResponse) => Promise<AskHumanRespondOutcome>;
  readonly retryDraft: (value: AskHumanResponse) => AskHumanAnswerDraft;
  readonly recover: (correlationId: string) => Promise<void>;
  readonly drain: () => Promise<void>;
}

function requestTarget(requestId: string): {
  surface: typeof surface;
  requestId: string;
  correlationId: string;
} {
  return { surface, requestId, correlationId: randomUUID() };
}

function trackRequests(): {
  readonly follow: <T>(work: Promise<T>) => Promise<T>;
  readonly drain: () => Promise<void>;
} {
  const pending = new Set<Promise<void>>();
  return {
    follow: <T>(work: Promise<T>): Promise<T> => {
      const completed = work.then(
        () => undefined,
        () => undefined,
      );
      pending.add(completed);
      void completed.then(() => pending.delete(completed));
      return work;
    },
    drain: async (): Promise<void> => {
      await Promise.all(pending);
    },
  };
}

export function createLocalRequests(state: LocalState, requestsPerRun: number): LocalRequests {
  const store = createSqliteAskHumanStore(state.db);
  const owner = createAskHumanOwner({
    store,
    channel: localChannel,
    log: state.log,
    limits: { requestsPerRun },
    redactTransportProof: redactLocalProof,
  });
  const calls = trackRequests();
  const runId = randomUUID();
  return {
    ask: (input, asker): Promise<AskHumanCallResult> =>
      calls.follow(
        owner.ask(
          {
            surface,
            runId,
            correlationId: randomUUID(),
            ...(asker === undefined ? {} : { asker }),
          },
          input,
        ),
      ),
    status: (id): Promise<AskHumanResumption> => calls.follow(owner.resume(requestTarget(id))),
    listOpen: () => store.listOpen(surface),
    readOpen: async (id): Promise<AskHumanRequestRecord | undefined> => {
      const request = await store.readRequest(id);
      return request?.surface === surface && request.settlement === undefined ? request : undefined;
    },
    respond: (id, value): Promise<AskHumanRespondOutcome> =>
      calls.follow(owner.respond(requestTarget(id), value)),
    retryDraft: owner.retryDraft,
    recover: async (correlationId): Promise<void> => {
      await owner.recover({ surface, correlationId });
    },
    drain: calls.drain,
  };
}

export function localForms(state: LocalState, requests: LocalRequests): AskHumanFormPort {
  return {
    signingKey: formSigningKey(state.db),
    readOpen: async (id): Promise<AskHumanPresentedRequest | undefined> => {
      const record = await requests.readOpen(id);
      return record === undefined
        ? undefined
        : { ...record, createdAt: new Date(record.createdAt).toISOString() };
    },
    issue: (ticket, expires) => issueFormTicket(state.db, ticket, expires, Date.now()),
    claim: (ticket) => claimFormTicket(state.db, ticket, Date.now()),
    respond: requests.respond,
  };
}
