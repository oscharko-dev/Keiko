import type {
  DesktopChatSourceDelivery,
  DesktopChatSourceRef,
} from "@oscharko-dev/keiko-contracts/bff-wire";

// What the sources of an open buffered request delivered, under the window's status key. A leaf
// module: the grounded paths append, the request's status read returns it.

// Bounds what one store holds: the oldest request goes first, and a request keeps its newest
// deliveries. A window that polls late misses only movement, never content.
const MAX_REQUESTS = 64;
const MAX_DELIVERIES_PER_REQUEST = 64;

interface RequestDeliveries {
  searchingAgain?: boolean;
  sequence: number;
  readonly deliveries: DesktopChatSourceDelivery[];
}

const requestsByOwner = new WeakMap<object, Map<string, RequestDeliveries>>();

function requestDeliveries(owner: object, statusKey: string): RequestDeliveries {
  const requests = requestsByOwner.get(owner) ?? new Map<string, RequestDeliveries>();
  requestsByOwner.set(owner, requests);
  const existing = requests.get(statusKey);
  if (existing !== undefined) return existing;
  const oldest = requests.keys().next().value;
  if (requests.size >= MAX_REQUESTS && oldest !== undefined) requests.delete(oldest);
  const created: RequestDeliveries = { sequence: 0, deliveries: [] };
  requests.set(statusKey, created);
  return created;
}

/** Appends one delivery and returns its number within the request. */
export function keepSourceDelivery(
  owner: object,
  statusKey: string,
  source: DesktopChatSourceRef,
  passages: number,
): number {
  const entry = requestDeliveries(owner, statusKey);
  entry.sequence += 1;
  entry.deliveries.push({ sequence: entry.sequence, source, passages });
  if (entry.deliveries.length > MAX_DELIVERIES_PER_REQUEST) entry.deliveries.shift();
  return entry.sequence;
}

export function readSourceDeliveries(
  owner: object,
  statusKey: string,
): readonly DesktopChatSourceDelivery[] {
  return [...(requestsByOwner.get(owner)?.get(statusKey)?.deliveries ?? [])];
}

export function setFollowUpSearch(owner: object, statusKey: string, active: boolean): void {
  const request = active
    ? requestDeliveries(owner, statusKey)
    : requestsByOwner.get(owner)?.get(statusKey);
  if (request !== undefined) request.searchingAgain = active;
}

export function followUpSearchActive(owner: object, statusKey: string): boolean {
  return requestsByOwner.get(owner)?.get(statusKey)?.searchingAgain === true;
}

export interface SourceDeliveryReporter {
  (source: DesktopChatSourceRef, passages: number): void;
  readonly followUpSearch?: ((active: boolean) => void) | undefined;
}

// A tool the model calls during the answer knows only its turn's correlation id, and its provider
// may have been composed before the request. The request binds its reporter under that id.
const reportersByCorrelation = new Map<string, SourceDeliveryReporter>();

export function bindSourceDeliveryReporter(
  correlationId: string,
  reporter: SourceDeliveryReporter,
): void {
  const oldest = reportersByCorrelation.keys().next().value;
  if (reportersByCorrelation.size >= MAX_REQUESTS && oldest !== undefined)
    reportersByCorrelation.delete(oldest);
  reportersByCorrelation.set(correlationId, reporter);
}

export function sourceDeliveryReporter(
  correlationId: string | undefined,
): SourceDeliveryReporter | undefined {
  return correlationId === undefined ? undefined : reportersByCorrelation.get(correlationId);
}

export function releaseSourceDeliveryReporter(correlationId: string | undefined): void {
  if (correlationId !== undefined) reportersByCorrelation.delete(correlationId);
}
