export function holdRepositoryRegistration(
  session: { page: object; baseURL: string },
  attempts: ReadonlyMap<string, object>,
): { install(): Promise<void> };
