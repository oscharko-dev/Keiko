const TICKS_AT_UNIX_EPOCH = 621_355_968_000_000_000n;

/**
 * The same record of the system's last start that the PowerShell query reads, asked from Windows' own
 * event tool. Both must give the same text for one start, because either may answer before a crash and
 * the other after it: the number of the record, a slash, and the UTC ticks of its time. A time that
 * cannot be taken over to the last digit is no answer.
 */
export function bootSessionFromEvent(xml: string): string | undefined {
  const system = /<System>([\s\S]*?)<\/System>/u.exec(xml)?.[1];
  if (system === undefined || !KERNEL_START_EVENT.every((part) => part.test(system)))
    return undefined;
  const record = /<EventRecordID>([1-9]\d{0,19})<\/EventRecordID>/u.exec(system)?.[1];
  const ticks = utcTicks(system);
  return record === undefined || ticks === undefined ? undefined : `${record}/${ticks}`;
}

const KERNEL_START_EVENT = [
  /<EventID\b[^>]*>12<\/EventID>/u,
  /<Provider\b[^>]*\bName=['"]Microsoft-Windows-Kernel-General['"]/u,
];

function utcTicks(system: string): string | undefined {
  const time =
    /<TimeCreated\b[^>]*\bSystemTime=['"](\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)\.(\d{7})(?:00)?Z['"]/u.exec(
      system,
    );
  if (time === null) return undefined;
  const [, second = "", fraction = ""] = time;
  const epochMs = Date.parse(`${second}Z`);
  if (Number.isNaN(epochMs)) return undefined;
  return String(BigInt(epochMs) * 10_000n + BigInt(fraction) + TICKS_AT_UNIX_EPOCH);
}
