export function critical(register: object): { id: string }[];
export function judgment(
  entry: object,
  automated: boolean,
  today: string,
): { id: string; current: boolean; automated: boolean; passed: boolean };
export function distinguish(entry: object): Promise<void>;
export function runGate(args: readonly string[], timeout?: number): boolean;
