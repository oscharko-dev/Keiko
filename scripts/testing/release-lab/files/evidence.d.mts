export function isChatTurnPath(pathname: string): boolean;

export interface ChatTurnRequest {
  url(): string;
  method(): string;
  postDataJSON(): unknown;
}

interface ChatTurnResponse {
  request(): ChatTurnRequest;
  status(): number;
}

interface ChatTurnPage {
  url(): string;
  on(event: "request" | "requestfailed", listener: (request: ChatTurnRequest) => void): unknown;
  on(event: "response", listener: (response: ChatTurnResponse) => void): unknown;
  off(event: "request" | "requestfailed", listener: (request: ChatTurnRequest) => void): unknown;
  off(event: "response", listener: (response: ChatTurnResponse) => void): unknown;
}

export function isChatTurnRequest(request: ChatTurnRequest, chatId: string): boolean;
export function filesNavigationStartId(request: ChatTurnRequest): string | undefined;

export function observeChatTurns(
  page: ChatTurnPage,
  chatId: string,
  origin?: string,
): {
  has(request: ChatTurnRequest): boolean;
  observations(): readonly {
    readonly path: string;
    readonly status: number | "pending" | "failed" | "malformed";
  }[];
  stop(): void;
};

export interface FilesReadRoute {
  request(): { failure(): { readonly errorText: string } | null };
  abort(reason: string): Promise<void>;
}

type FilesReadSettlement<T extends FilesReadRoute> = (
  action: (route: T) => Promise<void>,
) => Promise<void>;
type FilesReadMatch = (url: URL) => boolean;
type FilesReadHandler<T extends FilesReadRoute> = (route: T) => Promise<void>;

export interface FilesReadRoutePage<T extends FilesReadRoute> {
  route(match: FilesReadMatch, handler: FilesReadHandler<T>): Promise<unknown>;
  unroute(match: FilesReadMatch, handler: FilesReadHandler<T>): Promise<unknown>;
}

export function ownFilesReadRoute<T extends FilesReadRoute>(
  route: T,
): {
  pending(): boolean;
  settle: FilesReadSettlement<T>;
};

export function trackFilesReadRoutes<T extends FilesReadRoute>(
  page: FilesReadRoutePage<T>,
  match: FilesReadMatch,
  read: (
    route: T,
    settle: FilesReadSettlement<T>,
    wait: (gate?: Promise<void>) => Promise<boolean>,
  ) => Promise<void>,
): Promise<{
  failed(): boolean;
  assertHealthy(): void;
  dispose(): Promise<void>;
}>;

export function assertBodyFree(
  rows: readonly unknown[],
  sensitive: readonly string[],
  reason: string,
): void;
export function assertScope(
  scopes: readonly unknown[],
  root: string,
  kind: string,
  paths: readonly string[],
): void;
export function assertDirectoryEvidence(
  rows: readonly unknown[],
  sensitive: readonly string[],
): void;
export function refusedAttempt(rows: readonly object[]): string | undefined;
