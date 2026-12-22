// What an inspection reports about one Windows object. Two programs gather these facts
// (windows-owner-private.ts through a handle, windows-owner-private-by-path.ts by path under script
// rules); the verdicts are the same functions for both.
import type { WindowsDescriptorPrincipal } from "./windows-security-descriptor.js";

/** The facts of one object. */
export interface WindowsObjectFacts {
  readonly attributes: number;
  readonly volumeSerial: bigint;
  readonly fileIndex: bigint;
  readonly links: number;
  readonly descriptor: Uint8Array;
}

/**
 * `facts`: they belong to the object with that identity. `untrusted-folder`: they were read, but by a
 * path that another account may point somewhere else, so they prove nothing in the object's favour and
 * are refused like `unavailable`; a caller may still act on what they hold against it. `unavailable`:
 * nothing could be read.
 */
export type WindowsOwnerPrivateFacts =
  | ({ readonly kind: "facts" } & WindowsObjectFacts)
  | { readonly kind: "untrusted-folder"; readonly facts: WindowsObjectFacts }
  | { readonly kind: "unavailable" };

export interface WindowsOwnerPrivateInspection {
  readonly principal: WindowsDescriptorPrincipal;
  /** In the order of the requested paths. */
  readonly files: readonly WindowsOwnerPrivateFacts[];
}

export const FILE_ATTRIBUTE_DIRECTORY = 0x10;
export const FILE_ATTRIBUTE_REPARSE_POINT = 0x400;
export const OWNER_PRIVATE_OUTPUT_INVALID = "windows-owner-private-output-invalid";

/** One unsigned 32-bit number of a program's output. */
export function unsignedField(value: string | undefined): bigint {
  const parsed = /^\d{1,10}$/u.test(value ?? "") ? BigInt(value ?? "") : -1n;
  if (parsed < 0n || parsed > 0xffffffffn) throw new Error(OWNER_PRIVATE_OUTPUT_INVALID);
  return parsed;
}
