// Only server-owned objects carry a request lifetime. A body or a visible card cannot supply one.
const requests = new WeakMap<object, AbortSignal>();
const approvalsIssued = new WeakSet();
const withdrawals = new WeakMap<object, () => void>();

export function bindApprovalRequest(
  request: object | undefined,
  signal: AbortSignal,
  withdraw?: () => void,
): void {
  if (request === undefined || requests.has(request)) return;
  requests.set(request, signal);
  if (withdraw !== undefined) withdrawals.set(request, withdraw);
}

export function withdrawApprovalRequest(request: object): void {
  withdrawals.get(request)?.();
}

export function approvalRequestSignal(request: object | undefined): AbortSignal | undefined {
  return request === undefined ? undefined : requests.get(request);
}

export function carryApprovalRequest<const T extends object>(request: object, next: T): T {
  const signal = approvalRequestSignal(request);
  if (signal !== undefined) bindApprovalRequest(next, signal);
  return next;
}

export function approvalRequestIsLive(
  request: object | undefined,
  expiresAtMs = Infinity,
  nowMs = Date.now(),
): boolean {
  if (request === undefined) return false;
  return expiresAtMs > nowMs && !approvalRequestSignal(request)?.aborted;
}

// Cancellation may also arrive after a decision. A spent claim is still an issued approval.
export function withdrawnBeforeApproval(request: object): boolean {
  return approvalRequestSignal(request)?.aborted === true && !approvalsIssued.has(request);
}

export function issueApprovalOnce<T>(request: object, issue: () => T): T | undefined {
  if (approvalsIssued.has(request) || !approvalRequestIsLive(request)) return undefined;
  approvalsIssued.add(request);
  return issue();
}
