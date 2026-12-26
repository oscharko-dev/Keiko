export function holdRepositoryRegistration(
  session: { page: object; baseURL: string },
  attempts: ReadonlyMap<string, object>,
): { install(): Promise<void> };
export function assertRepositorySearchRoot(
  reply: { readonly results?: readonly unknown[] | undefined },
  root: string,
): void;
export function selectChatRepositoryFile(
  chat: object,
  first: string,
  second: string,
): Promise<void>;
export function assertRepositoryDialogSettlement(
  rows: readonly object[],
  id: string,
  outcome: string,
): void;
export function assertRepositoryDialogBodyFree(
  rows: readonly object[],
  correlations: ReadonlySet<string>,
  roots: Readonly<Record<string, string>>,
): void;
