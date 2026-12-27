export function pair(mac: unknown, windows: unknown, ids: string[], version: string): unknown[];
export function desktopPair(values: { mac: string; windows: string; case: string[] }): Promise<{
  passed: true;
  negativeControl: "passed";
  cases: number;
  hosts: { platform: string; receiptSha256: string }[];
}>;
