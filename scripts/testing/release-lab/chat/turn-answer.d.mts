export interface ChatTurnRequest {
  method(): string;
  url(): string;
  headers(): Record<string, string>;
  failure(): { readonly errorText: string } | null;
  frame(): { page(): unknown };
  response(): Promise<ChatTurnResponse | null>;
}

/** What a case reads of a turn's answer, whichever way it was delivered. */
export interface ChatTurnAnswer {
  request(): ChatTurnRequest;
  url(): string;
  status(): number;
  ok(): boolean;
  headers(): Record<string, string>;
  headerValue(name: string): Promise<string | null>;
  text(): Promise<string>;
  json(): Promise<unknown>;
}

export type ChatTurnResponse = ChatTurnAnswer;

interface TurnOptions {
  readonly timeout?: number;
}

interface ClosingRow {
  readonly op: string;
  readonly correlationId?: string;
  readonly method?: string;
  readonly path?: string;
  readonly status?: number;
  readonly aborted?: boolean;
  readonly ending?: string;
}

export function observeChatTurnPages(context: object): void;
export function isCarriedAnswer(answer: ChatTurnAnswer): boolean;
export function carriedTurnRequests(answer: ChatTurnAnswer): number | undefined;
export function chatTurnAnswer(
  response: ChatTurnResponse,
  options?: TurnOptions,
): Promise<ChatTurnAnswer>;
export function waitForChatTurn(
  page: object,
  matches: (request: ChatTurnRequest) => boolean,
  options?: TurnOptions,
): Promise<ChatTurnAnswer>;
export function answerToChatTurn(
  request: ChatTurnRequest,
  options?: TurnOptions,
): Promise<ChatTurnAnswer>;
export function onChatTurnAnswer(
  page: object,
  listeners: {
    answered(answer: ChatTurnAnswer): void;
    refused?(request: ChatTurnRequest): void;
    failed?(request: ChatTurnRequest, error: Error): void;
  },
): () => void;
export function chatTurnLeft(request: ChatTurnRequest): boolean;
export function chatTurnClosures(rows: readonly ClosingRow[], path: string): readonly ClosingRow[];
