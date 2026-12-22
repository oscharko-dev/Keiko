/* eslint-disable */
import { execFileSync, spawnSync } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, hostname, tmpdir } from "node:os";
import { win32 } from "node:path";
import { createHash } from "node:crypto";
// packages/keiko-contracts/dist/text-safety.js
const POSIX_ABSOLUTE_PATH_PATTERN = /(^|[^A-Za-z0-9._~:/-])\/(?!\/)(?=[^\n\r"'`<>]*\/)[^\n\r"'`<>]+/gu;
const WINDOWS_DRIVE_ABSOLUTE_PATH_PATTERN = /(^|[^A-Za-z0-9._~:/-])[A-Za-z]:[\\/](?=[^\n\r"'`<>]*[\\/])[^\n\r"'`<>]+/gu;
const WINDOWS_UNC_ABSOLUTE_PATH_PATTERN = /(^|[^A-Za-z0-9._~:/-])(?:\\\\|\/\/)(?=[^\n\r"'`<>]*[\\/])[^\n\r"'`<>]+/gu;
/**
* Redact filesystem-looking absolute paths, including paths whose directory names contain spaces.
* This intentionally favours over-redaction after an absolute path over leaking a private path tail.
*/
function redactAbsolutePaths(value) {
	return value.replace(POSIX_ABSOLUTE_PATH_PATTERN, (_match, prefix) => `${prefix}[REDACTED_PATH]`).replace(WINDOWS_DRIVE_ABSOLUTE_PATH_PATTERN, (_match, prefix) => `${prefix}[REDACTED_PATH]`).replace(WINDOWS_UNC_ABSOLUTE_PATH_PATTERN, (_match, prefix) => `${prefix}[REDACTED_PATH]`);
}
function containsAbsolutePath(value) {
	return redactAbsolutePaths(value) !== value;
}
// packages/keiko-contracts/dist/activity-log-loss.js
const ACTIVITY_LOG_LOSS_REASONS = [
	"logger-write-failed",
	"logger-unavailable",
	"schema-rejected",
	"persistence-failed",
	"diagnostic-sink-failed",
	"port-sink-failed",
	"port-unwired",
	"client-rejected",
	"client-rate-suppressed",
	"client-buffer-evicted",
	"client-post-throttled",
	"client-post-failed",
	"client-rejection-suppressed",
	"client-error-suppressed",
	"collector-dropped",
	"summary-write-failed"
];
function zeroCounters() {
	return Object.fromEntries(ACTIVITY_LOG_LOSS_REASONS.map((reason) => [reason, 0]));
}
let counters = zeroCounters();
const LOSS_REASON_SET = new Set(ACTIVITY_LOG_LOSS_REASONS);
function isActivityLogLossReason(value) {
	return typeof value === "string" && LOSS_REASON_SET.has(value);
}
/**
* Counts `count` lost events under one closed reason. A non-positive, non-integer or unknown input
* is ignored rather than thrown: this runs inside failure paths that must never gain a new one.
*/
function recordActivityLogLoss(reason, count = 1) {
	if (!isActivityLogLossReason(reason) || !Number.isSafeInteger(count) || count <= 0) return;
	counters[reason] = Math.min(Number.MAX_SAFE_INTEGER, counters[reason] + count);
}
// packages/keiko-contracts/dist/observability.js
/**
* The shape an error KIND may take: a leading letter, then up to 63 more letters, digits,
* underscores, dots, or hyphens — 64 characters total. Long enough for every taxonomy code and
* constructor name this codebase produces, short enough that a sentence — which starts
* accumulating spaces and punctuation within a handful of words — cannot pass.
*/
const ERROR_KIND_PATTERN = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;
/**
* True when `value` is a string conforming to {@link ERROR_KIND_PATTERN}: an identifier, a
* taxonomy code, or a constructor name, never a sentence. A type guard so a caller can narrow
* `unknown` directly instead of re-testing after {@link classifyErrorKind} already did the work.
*/
function isErrorKind(value) {
	return typeof value === "string" && ERROR_KIND_PATTERN.test(value);
}
/**
* Returns `value` unchanged when it is a conforming error kind, else `undefined`. This is the
* exact shape-gated read every package's `code`/`name` reducer performs on a candidate property —
* factored out so those reducers delegate to one shared decision instead of each restating the
* regex test. Reading the property itself (and surviving a hostile accessor that throws) stays the
* caller's job: this function only judges a value already in hand.
*/
function classifyErrorKind(value) {
	return isErrorKind(value) ? value : void 0;
}
const ACTIVITY_LOG_COMPLETENESS_STATES = [
	"complete",
	"partial",
	"unknown"
];
const ACTIVITY_LOG_LOSS_STATES = [
	"none",
	"event-dropped",
	"event-location-unknown",
	"publication-unavailable"
];
const ACTIVITY_LOG_ERROR_KINDS = [
	"unknown",
	"internal",
	"invalid-request",
	"validation-failed",
	"permission-denied",
	"authority-denied",
	"unavailable",
	"timeout",
	"cancelled",
	"rate-limited",
	"conflict",
	"unsafe-target",
	"target-exists",
	"target-mutated",
	"open-failed",
	"read-failed",
	"write-failed",
	"durability-failed",
	"publish-unsupported"
];
const DIAGNOSTIC_SUFFICIENCY_INSUFFICIENT_REASONS = [
	"no-registered-evidence",
	"no-registered-failure",
	"corrupt-evidence",
	"parent-correlation-missing",
	"lifecycle-start-missing",
	"report-budget-exceeded",
	"evidence-not-retained",
	"segment-unreadable"
];
const DIAGNOSTIC_SUFFICIENCY_DEGRADED_REASONS = [
	"truncated-evidence",
	"unsupported-evidence",
	"incomplete-evidence",
	"sequence-anomaly",
	"activity-log-loss",
	"events-dropped",
	"correlation-unknown",
	"evidence-partial",
	"context-truncated"
];
[...DIAGNOSTIC_SUFFICIENCY_INSUFFICIENT_REASONS, ...DIAGNOSTIC_SUFFICIENCY_DEGRADED_REASONS];
new Set(DIAGNOSTIC_SUFFICIENCY_INSUFFICIENT_REASONS);
function isActivityLogErrorKind(value) {
	return typeof value === "string" && ACTIVITY_LOG_ERROR_KINDS.includes(value);
}
const ACTIVITY_LOG_GLOBAL_FIELD_CONTRACTS = {
	completeness: {
		type: "string",
		dataClass: "completeness-state",
		required: true
	},
	loss: {
		type: "string",
		dataClass: "loss-state",
		required: true
	}
};
const ACTIVITY_LOG_EVENT_FAILURE_KINDS = [
	"unregistered-operation",
	"registration-mismatch",
	"missing-identity",
	"invalid-identity",
	"fields-not-object",
	"missing-field",
	"unknown-field",
	"invalid-field-type",
	"invalid-field-bound",
	"invalid-field-vocabulary"
];
var ActivityLogEventValidationError = class extends Error {
	kind;
	constructor(kind) {
		super("activity-log-event-invalid");
		this.name = "ActivityLogEventValidationError";
		this.kind = kind;
	}
};
const ACTIVITY_LOG_DIGEST_VALUE = /^[a-f0-9]{8,128}$/u;
const ACTIVITY_LOG_REDACTION_MARKER = /^\[(?:dropped|redacted):[a-z-]+\]$/u;
const ACTIVITY_LOG_EMAIL_SHAPE = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/u;
const ACTIVITY_LOG_CREDENTIAL_SHAPES = [
	/^sk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{8,}$/u,
	/^gh[pousr]_[A-Za-z0-9]{20,}$/u,
	/^AKIA[A-Z0-9]{16}$/u,
	/^(?:bearer|basic|password|secret|token|api[-_]?key)[-_:][a-z0-9._~+/-]{8,}$/iu
];
const ACTIVITY_LOG_REDUCER_OWNED_FIELDS = /* @__PURE__ */ new Set([
	"clientNote",
	"diagnosticSummary",
	"path",
	"routeTemplate"
]);
function isBodyFreeMachineValue(value) {
	if (value.length === 0 || value.startsWith("{") || value.startsWith("<")) return false;
	for (const character of value) {
		const code = character.codePointAt(0) ?? 0;
		if (code < 33 || code > 126) return false;
	}
	return true;
}
function vocabularyFailure(valid) {
	return valid ? void 0 : "invalid-field-vocabulary";
}
function bodyFreeStringFailure(value) {
	if (ACTIVITY_LOG_REDACTION_MARKER.test(value)) return void 0;
	if (!isBodyFreeMachineValue(value)) return "invalid-field-vocabulary";
	if (ACTIVITY_LOG_EMAIL_SHAPE.test(value) || containsAbsolutePath(value) || value.startsWith("~/") || value.startsWith("~\\")) return "invalid-field-vocabulary";
	return vocabularyFailure(!ACTIVITY_LOG_CREDENTIAL_SHAPES.some((pattern) => pattern.test(value)));
}
function semanticStringFailure(name, contract, value) {
	switch (contract.dataClass) {
		case "completeness-state": return vocabularyFailure(ACTIVITY_LOG_COMPLETENESS_STATES.includes(value));
		case "loss-state": return vocabularyFailure(ACTIVITY_LOG_LOSS_STATES.includes(value));
		case "digest": return vocabularyFailure(ACTIVITY_LOG_DIGEST_VALUE.test(value));
		case "error-kind": return name === "frames" ? bodyFreeStringFailure(value) : vocabularyFailure(ERROR_KIND_PATTERN.test(value));
		case "closed-enum": return vocabularyFailure(contract.values !== void 0);
		default:
			if (ACTIVITY_LOG_REDUCER_OWNED_FIELDS.has(name)) return void 0;
			return bodyFreeStringFailure(value);
	}
}
function stringFieldFailure(name, contract, value) {
	if (contract.maxLength !== void 0 && value.length > contract.maxLength) return "invalid-field-bound";
	if (contract.values !== void 0 && !contract.values.includes(value)) return "invalid-field-vocabulary";
	return semanticStringFailure(name, contract, value);
}
function stringArrayFailure(name, contract, value) {
	if (contract.maxItems !== void 0 && value.length > contract.maxItems) return "invalid-field-bound";
	for (const item of value) {
		if (typeof item !== "string") return "invalid-field-type";
		const failure = stringFieldFailure(name, contract, item);
		if (failure !== void 0) return failure;
	}
}
function numberFieldFailure(contract, value) {
	if (!Number.isFinite(value)) return "invalid-field-type";
	if (contract.type === "integer" && !Number.isSafeInteger(value)) return "invalid-field-type";
	if ((contract.dataClass === "count" || contract.dataClass === "duration" || contract.dataClass === "safe-version") && value < 0) return "invalid-field-bound";
}
function fieldFailure(name, contract, value) {
	if (contract.type === "boolean") return typeof value === "boolean" ? void 0 : "invalid-field-type";
	if (contract.type === "string") return typeof value === "string" ? stringFieldFailure(name, contract, value) : "invalid-field-type";
	if (contract.type === "string-array") return Array.isArray(value) ? stringArrayFailure(name, contract, value) : "invalid-field-type";
	return typeof value === "number" ? numberFieldFailure(contract, value) : "invalid-field-type";
}
function rejectUnknownActivityLogFields(expected, fields) {
	for (const name in fields) if (Object.hasOwn(fields, name) && !Object.hasOwn(expected, name)) throw new ActivityLogEventValidationError("unknown-field");
}
function validateActivityLogFields(registration, fields) {
	const expected = registration.fields;
	rejectUnknownActivityLogFields(expected, fields);
	for (const name in expected) {
		const contract = Object.hasOwn(expected, name) ? expected[name] : void 0;
		if (contract === void 0) continue;
		const value = fields[name];
		if (value === void 0) {
			if (contract.required) throw new ActivityLogEventValidationError("missing-field");
			continue;
		}
		const failure = fieldFailure(name, contract, value);
		if (failure !== void 0) throw new ActivityLogEventValidationError(failure);
	}
}
const ACTIVITY_LOG_ENVELOPE_KEYS = /* @__PURE__ */ new Set([
	"level",
	"correlationId",
	"parentCorrelationId",
	"durationMs",
	"status",
	"errorKind"
]);
const ACTIVITY_LOG_CORRELATION_ID = /^[A-Za-z0-9._-]{8,128}$/u;
const ACTIVITY_LOG_UNKNOWN_CORRELATION_ID = "unknown-correlation-id";
function validOptionalCorrelationId(value) {
	return value === void 0 || ACTIVITY_LOG_CORRELATION_ID.test(value);
}
function normalizedCorrelationId(value, required) {
	if (value === void 0) return required ? ACTIVITY_LOG_UNKNOWN_CORRELATION_ID : void 0;
	return ACTIVITY_LOG_CORRELATION_ID.test(value) ? value : ACTIVITY_LOG_UNKNOWN_CORRELATION_ID;
}
function normalizeActivityLogEnvelope(registration, envelope) {
	const { correlationId, parentCorrelationId, ...other } = envelope;
	const normalizedCorrelation = normalizedCorrelationId(correlationId, registration.causal !== "none");
	const normalizedParentCorrelation = normalizedCorrelationId(parentCorrelationId, registration.causal === "parent-correlation");
	return {
		...other,
		...normalizedCorrelation === void 0 ? {} : { correlationId: normalizedCorrelation },
		...normalizedParentCorrelation === void 0 ? {} : { parentCorrelationId: normalizedParentCorrelation }
	};
}
function validateActivityLogCorrelations(registration, envelope) {
	if (!validOptionalCorrelationId(envelope.correlationId)) throw new ActivityLogEventValidationError("invalid-field-bound");
	if (!validOptionalCorrelationId(envelope.parentCorrelationId)) throw new ActivityLogEventValidationError("invalid-field-bound");
	if (registration.causal !== "none" && envelope.correlationId === void 0) throw new ActivityLogEventValidationError("missing-field");
	if (registration.causal === "parent-correlation" && envelope.parentCorrelationId === void 0) throw new ActivityLogEventValidationError("missing-field");
}
function validateActivityLogOutcome(envelope) {
	if (envelope.errorKind !== void 0 && !isActivityLogErrorKind(envelope.errorKind)) throw new ActivityLogEventValidationError("invalid-field-vocabulary");
	if (envelope.durationMs !== void 0 && (!Number.isFinite(envelope.durationMs) || envelope.durationMs < 0)) throw new ActivityLogEventValidationError("invalid-field-bound");
	if (envelope.status !== void 0 && !Number.isInteger(envelope.status)) throw new ActivityLogEventValidationError("invalid-field-type");
}
function validateActivityLogEnvelope(registration, envelope) {
	if (Object.keys(envelope).some((key) => !ACTIVITY_LOG_ENVELOPE_KEYS.has(key))) throw new ActivityLogEventValidationError("unknown-field");
	validateActivityLogCorrelations(registration, envelope);
	validateActivityLogOutcome(envelope);
}
const ACTIVITY_LOG_EVENT_REGISTRATION = Symbol.for("@oscharko-dev/keiko-contracts/activity-log-event-registration");
const ACTIVITY_LOG_EVENT_REJECTION = Symbol.for("@oscharko-dev/keiko-contracts/activity-log-event-rejection");
new Set(ACTIVITY_LOG_EVENT_FAILURE_KINDS);
/** Marks an event built outside `activityLogEvent()` with its canonical registration. */
function attachActivityLogEventRegistration(event, registration) {
	if (registration !== void 0) Object.defineProperty(event, ACTIVITY_LOG_EVENT_REGISTRATION, {
		value: registration,
		enumerable: false,
		configurable: false,
		writable: false
	});
	return event;
}
function markActivityLogEventRejection(event, rejection) {
	Object.defineProperty(event, ACTIVITY_LOG_EVENT_REJECTION, {
		value: rejection,
		enumerable: false,
		configurable: false,
		writable: false
	});
}
function hasExactOwnKeys(left, right) {
	const leftKeys = Reflect.ownKeys(left);
	const rightKeys = new Set(Reflect.ownKeys(right));
	return leftKeys.length === rightKeys.size && leftKeys.every((key) => rightKeys.has(key));
}
function runtimeProperty(value, key) {
	return Reflect.get(value, key);
}
function rejectedActivityLogEvent(error) {
	const rejection = error instanceof ActivityLogEventValidationError ? error.kind : "registration-mismatch";
	const event = {
		level: "error",
		category: "diagnostic",
		op: "server-log.write-failed",
		extra: {
			completeness: "unknown",
			loss: "event-dropped"
		}
	};
	markActivityLogEventRejection(event, rejection);
	return event;
}
function validDiagnosticValues(contract, value) {
	if (!Array.isArray(value) || value.length === 0) return false;
	const values = value;
	if (new Set(values).size !== values.length || contract.dataClass !== "closed-enum") return false;
	if (contract.type === "boolean") return values.every((entry) => typeof entry === "boolean");
	return contract.type === "string" && contract.values !== void 0 && values.every((entry) => typeof entry === "string" && contract.values?.includes(entry));
}
function diagnosticConditionMatchesContract(contract, candidate) {
	const fieldType = runtimeProperty(contract, "type");
	if ("positive" in candidate) return hasExactOwnKeys(candidate, {
		field: true,
		positive: true
	}) && candidate.positive === true && contract.dataClass === "count" && (fieldType === "integer" || fieldType === "number");
	return "values" in candidate && hasExactOwnKeys(candidate, {
		field: true,
		values: true
	}) && validDiagnosticValues(contract, candidate.values);
}
function validDiagnosticCondition(fields, candidate) {
	if (typeof candidate !== "object" || candidate === null || Array.isArray(candidate)) return false;
	if (!("field" in candidate) || typeof candidate.field !== "string") return false;
	if (!Object.hasOwn(fields, candidate.field)) return false;
	const contract = fields[candidate.field];
	return contract !== void 0 && diagnosticConditionMatchesContract(contract, candidate);
}
/** Shared by operation construction and catalog validation; undefined preserves legacy schemas. */
function isActivityLogDiagnosticWhen(fields, candidate) {
	if (candidate === void 0) return true;
	if (!Array.isArray(candidate) || candidate.length === 0) return false;
	const conditions = candidate;
	const seen = /* @__PURE__ */ new Set();
	return conditions.every((condition) => {
		if (!validDiagnosticCondition(fields, condition) || seen.has(condition.field)) return false;
		seen.add(condition.field);
		return true;
	});
}
/**
* Declares one operation for the generated Activity Log registry. Keep the call at the production
* emitter; the generator records that exact source site and rejects non-literal declarations.
*/
function defineActivityLogOperation(registration) {
	if (!isActivityLogDiagnosticWhen(registration.fields, registration.diagnosticWhen)) throw new ActivityLogEventValidationError("registration-mismatch");
	for (const [name, contract] of Object.entries(ACTIVITY_LOG_GLOBAL_FIELD_CONTRACTS)) {
		const declared = registration.fields[name];
		if (declared !== void 0 && (declared.type !== contract.type || declared.dataClass !== contract.dataClass || declared.required !== contract.required || declared.maxLength !== void 0 || declared.maxItems !== void 0 || declared.values !== void 0)) throw new ActivityLogEventValidationError("registration-mismatch");
	}
	return {
		...registration,
		fields: {
			...ACTIVITY_LOG_GLOBAL_FIELD_CONTRACTS,
			...registration.fields
		}
	};
}
/**
* Binds an emitted field set to its registered operation. Invalid runtime values become a
* body-free rejection sentinel: the physical sink revalidates it, drops it, and emits the one
* independent rejection notice without letting observability change the business operation.
*/
function activityLogEvent(registration, envelope, fields) {
	try {
		const normalizedEnvelope = normalizeActivityLogEnvelope(registration, envelope);
		validateActivityLogEnvelope(registration, normalizedEnvelope);
		const normalizedFields = {
			completeness: "complete",
			loss: "none",
			...fields
		};
		validateActivityLogFields(registration, normalizedFields);
		return attachActivityLogEventRegistration({
			...normalizedEnvelope,
			category: registration.category,
			["op"]: registration.op,
			extra: normalizedFields
		}, registration);
	} catch (error) {
		return rejectedActivityLogEvent(error);
	}
}
// packages/keiko-security/dist/log-port.js
function errorKindProperty(error, key) {
	let value;
	try {
		value = error[key];
	} catch {
		return;
	}
	return classifyErrorKind(value);
}
function securityErrorKind(error) {
	if (typeof error !== "object" || error === null) return "unknown";
	return errorKindProperty(error, "code") ?? errorKindProperty(error, "name") ?? "unknown";
}
const REPORTED_FAILED_SINKS = /* @__PURE__ */ new WeakSet();
const BOUND_SINK_UNDERLYING = /* @__PURE__ */ new WeakMap();
const SECURITY_LOG_SINK_FAILED_OPERATION = defineActivityLogOperation({
	contractKind: "activity-log-operation",
	schemaVersion: 1,
	op: "security.log.sink-failed",
	category: "diagnostic",
	owner: "keiko-security",
	emitter: "log-port.reportFailedSecurityLogSink",
	fields: {
		droppedOpDigest: {
			type: "string",
			dataClass: "digest",
			required: true,
			maxLength: 16
		},
		failureKind: {
			type: "string",
			dataClass: "error-kind",
			required: true,
			maxLength: 64
		}
	},
	causal: "none",
	lifecycle: "loss",
	analyzerProjection: "capability",
	failureClasses: ["activity-log-sink"],
	proofIds: ["security.log.sink-failed.body-free"],
	releaseImpact: "patch"
});
function operationDigest(op) {
	return createHash("sha256").update(op).digest("hex").slice(0, 16);
}
function sinkIdentity(sink) {
	return BOUND_SINK_UNDERLYING.get(sink) ?? sink;
}
function emitSecurityLogEvent(sink, event) {
	if (sink === void 0) {
		recordActivityLogLoss("port-unwired");
		return;
	}
	try {
		sink.write(event);
	} catch (cause) {
		recordActivityLogLoss("port-sink-failed");
		reportFailedSecurityLogSink(sink, event.op, cause);
	}
}
function reportFailedSecurityLogSink(sink, droppedOp, cause) {
	const identity = sinkIdentity(sink);
	if (REPORTED_FAILED_SINKS.has(identity)) return;
	REPORTED_FAILED_SINKS.add(identity);
	const errorKind = securityErrorKind(cause);
	const droppedOpDigest = operationDigest(droppedOp);
	try {
		sink.write(activityLogEvent(SECURITY_LOG_SINK_FAILED_OPERATION, {
			level: "error",
			errorKind: "unavailable"
		}, {
			droppedOpDigest,
			failureKind: errorKind
		}));
		return;
	} catch {}
	warnFailedSecurityLogSink(droppedOpDigest, errorKind);
}
function warnFailedSecurityLogSink(droppedOpDigest, errorKind) {
	try {
		process.emitWarning("Keiko security log sink is failing; log lines are being dropped.", {
			type: "KeikoActivityLog",
			code: "KEIKO_LOG_SINK_FAILED",
			detail: `opDigest=${droppedOpDigest} errorKind=${errorKind}`
		});
	} catch {}
}
const WINDOWS_ANCESTOR_MUTATION_MASK = 0x520d0152;
const LOCAL_SYSTEM_SID = "S-1-5-18";
const BUILTIN_ADMINISTRATORS_SID = "S-1-5-32-544";
const CREATOR_OWNER_SID = "S-1-3-0";
const TRUSTED_INSTALLER_SID = "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464";
const ELEVATED_OWNER_SIDS = /* @__PURE__ */ new Set([LOCAL_SYSTEM_SID, BUILTIN_ADMINISTRATORS_SID]);
const SECURITY_DESCRIPTOR_REVISION = 1;
const SECURITY_DESCRIPTOR_HEADER_LENGTH = 20;
const SE_DACL_PRESENT = 4;
const SE_SELF_RELATIVE = 32768;
const SID_REVISION = 1;
const SID_MAX_SUB_AUTHORITIES = 15;
const SID_FIXED_LENGTH = 8;
const SID_AUTHORITY_DECIMAL_LIMIT = 4294967296;
const ACL_HEADER_LENGTH = 8;
const ACL_REVISIONS = /* @__PURE__ */ new Set([2, 4]);
const ACE_HEADER_LENGTH = 4;
const ACE_MIN_LENGTH = 8;
const INHERIT_ONLY_ACE = 8;
const ACCESS_ALLOWED_TYPES = /* @__PURE__ */ new Set([0, 9]);
const ACCESS_ALLOWED_OBJECT_TYPES = /* @__PURE__ */ new Set([5, 11]);
const ACCESS_DENIED_TYPES = /* @__PURE__ */ new Set([
	1,
	6,
	10,
	12
]);
const ACE_OBJECT_TYPE_PRESENT = 1;
const ACE_INHERITED_OBJECT_TYPE_PRESENT = 2;
const GUID_LENGTH = 16;
const OWNER_PRIVATE = Object.freeze({ kind: "owner-private" });
function refused(reason) {
	return {
		kind: "refused",
		reason
	};
}
function viewOf(bytes) {
	return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}
function formatAuthority(authority) {
	if (authority < SID_AUTHORITY_DECIMAL_LIMIT) return String(authority);
	return `0x${authority.toString(16).toUpperCase().padStart(12, "0")}`;
}
/**
* Parses a binary SID at `offset`, bounded by the end of `bytes`. Returns the canonical string form
* (as ConvertSidToStringSid renders it) and the SID's byte length, or `undefined` when the bytes do
* not hold a valid revision-1 SID with at most 15 sub-authorities. Never throws.
*/
function parseSidBytes(bytes, offset) {
	if (!Number.isSafeInteger(offset) || offset < 0) return void 0;
	if (offset + SID_FIXED_LENGTH > bytes.length) return void 0;
	const view = viewOf(bytes);
	const subAuthorityCount = view.getUint8(offset + 1);
	if (view.getUint8(offset) !== SID_REVISION || subAuthorityCount > SID_MAX_SUB_AUTHORITIES) return;
	const length = SID_FIXED_LENGTH + 4 * subAuthorityCount;
	if (offset + length > bytes.length) return void 0;
	let authority = 0;
	for (let index = 2; index < SID_FIXED_LENGTH; index += 1) authority = authority * 256 + view.getUint8(offset + index);
	const parts = [
		"S",
		String(SID_REVISION),
		formatAuthority(authority)
	];
	for (let index = 0; index < subAuthorityCount; index += 1) parts.push(String(view.getUint32(offset + SID_FIXED_LENGTH + 4 * index, true)));
	return {
		sid: parts.join("-"),
		length
	};
}
function readLayout(bytes) {
	if (bytes.length < SECURITY_DESCRIPTOR_HEADER_LENGTH) return void 0;
	const view = viewOf(bytes);
	const control = view.getUint16(2, true);
	if (view.getUint8(0) !== SECURITY_DESCRIPTOR_REVISION) return void 0;
	if ((control & SE_SELF_RELATIVE) === 0) return void 0;
	return {
		control,
		ownerOffset: view.getUint32(4, true),
		groupOffset: view.getUint32(8, true),
		saclOffset: view.getUint32(12, true),
		daclOffset: view.getUint32(16, true)
	};
}
function isBodyOffset(offset, length) {
	return offset === 0 || offset >= SECURITY_DESCRIPTOR_HEADER_LENGTH && offset < length;
}
function parseAllowedAce(ace, inheritOnly, sidOffset) {
	const sid = parseSidBytes(ace, sidOffset);
	if (sid === void 0) return void 0;
	return {
		kind: "allow",
		inheritOnly,
		mask: viewOf(ace).getUint32(ACE_HEADER_LENGTH, true),
		sid: sid.sid
	};
}
function parseObjectAllowedAce(ace, inheritOnly) {
	const flagsOffset = 8;
	if (12 > ace.length) return void 0;
	const flags = viewOf(ace).getUint32(flagsOffset, true);
	if ((flags & -4) !== 0) return void 0;
	let sidOffset = 12;
	if ((flags & ACE_OBJECT_TYPE_PRESENT) !== 0) sidOffset += GUID_LENGTH;
	if ((flags & ACE_INHERITED_OBJECT_TYPE_PRESENT) !== 0) sidOffset += GUID_LENGTH;
	return parseAllowedAce(ace, inheritOnly, sidOffset);
}
function classifyAce(type, flags, ace) {
	const inheritOnly = (flags & INHERIT_ONLY_ACE) !== 0;
	if (ACCESS_DENIED_TYPES.has(type)) return {
		kind: "deny",
		inheritOnly
	};
	if (ACCESS_ALLOWED_TYPES.has(type)) return parseAllowedAce(ace, inheritOnly, 8);
	if (ACCESS_ALLOWED_OBJECT_TYPES.has(type)) return parseObjectAllowedAce(ace, inheritOnly);
	return {
		kind: "unsupported",
		inheritOnly
	};
}
function readAce(acl, cursor) {
	if (cursor + ACE_HEADER_LENGTH > acl.length) return void 0;
	const view = viewOf(acl);
	const size = view.getUint16(cursor + 2, true);
	if (size < ACE_MIN_LENGTH || size % 4 !== 0 || cursor + size > acl.length) return void 0;
	const entry = classifyAce(view.getUint8(cursor), view.getUint8(cursor + 1), acl.subarray(cursor, cursor + size));
	return entry === void 0 ? void 0 : {
		entry,
		size
	};
}
function parseAcl(bytes, offset) {
	if (offset + ACL_HEADER_LENGTH > bytes.length) return void 0;
	const view = viewOf(bytes);
	const aclSize = view.getUint16(offset + 2, true);
	const aceCount = view.getUint16(offset + 4, true);
	if (!ACL_REVISIONS.has(view.getUint8(offset))) return void 0;
	if (aclSize < ACL_HEADER_LENGTH || offset + aclSize > bytes.length) return void 0;
	const acl = bytes.subarray(offset, offset + aclSize);
	const aces = [];
	let cursor = ACL_HEADER_LENGTH;
	for (let index = 0; index < aceCount; index += 1) {
		const ace = readAce(acl, cursor);
		if (ace === void 0) return void 0;
		aces.push(ace.entry);
		cursor += ace.size;
	}
	return aces;
}
function layoutOffsetsInBounds(layout, length) {
	return [
		layout.ownerOffset,
		layout.groupOffset,
		layout.saclOffset,
		layout.daclOffset
	].every((offset) => isBodyOffset(offset, length));
}
/** The group and SACL are never evaluated (SACL ACEs are audit/label types), but are bounds-checked. */
function unevaluatedPartsWellFormed(bytes, layout) {
	if (layout.groupOffset !== 0 && parseSidBytes(bytes, layout.groupOffset) === void 0) return false;
	return layout.saclOffset === 0 || isAclHeaderInBounds(bytes, layout.saclOffset);
}
function parseDescriptor(bytes) {
	const layout = readLayout(bytes);
	if (layout === void 0 || !layoutOffsetsInBounds(layout, bytes.length)) return void 0;
	const owner = layout.ownerOffset === 0 ? void 0 : parseSidBytes(bytes, layout.ownerOffset);
	if (owner === void 0 || !unevaluatedPartsWellFormed(bytes, layout)) return void 0;
	const dacl = layout.daclOffset === 0 ? null : parseAcl(bytes, layout.daclOffset);
	if (dacl === void 0) return void 0;
	const daclPresent = (layout.control & SE_DACL_PRESENT) !== 0;
	return {
		owner: owner.sid,
		dacl: daclPresent ? dacl : null
	};
}
function isAclHeaderInBounds(bytes, offset) {
	if (offset + ACL_HEADER_LENGTH > bytes.length) return false;
	const view = viewOf(bytes);
	const aclSize = view.getUint16(offset + 2, true);
	return ACL_REVISIONS.has(view.getUint8(offset)) && aclSize >= ACL_HEADER_LENGTH && offset + aclSize <= bytes.length;
}
function isAcceptedOwner(owner, principal, foreignAccess) {
	if (owner === principal.userSid) return true;
	if (foreignAccess === "directory-ancestor" && owner === TRUSTED_INSTALLER_SID) return true;
	if (!ELEVATED_OWNER_SIDS.has(owner)) return false;
	return foreignAccess !== "read" || owner === principal.tokenOwnerSid;
}
function foreignAllowRefusal(mask, foreignAccess) {
	if ((mask & (foreignAccess === "directory-ancestor" ? WINDOWS_ANCESTOR_MUTATION_MASK : 0x520d0156)) !== 0) return "foreign-write";
	return foreignAccess === "none" && mask !== 0 ? "foreign-access" : void 0;
}
function inheritedAceIgnored(ace, foreignAccess) {
	if (!ace.inheritOnly) return false;
	if (foreignAccess === "read" || foreignAccess === "directory-ancestor") return true;
	return foreignAccess === "directory-parent" && ace.kind === "allow" && ace.sid === CREATOR_OWNER_SID;
}
function evaluateDacl(dacl, principal, foreignAccess) {
	const trusted = /* @__PURE__ */ new Set([
		principal.userSid,
		LOCAL_SYSTEM_SID,
		BUILTIN_ADMINISTRATORS_SID
	]);
	if (foreignAccess === "directory-ancestor") trusted.add(TRUSTED_INSTALLER_SID);
	for (const ace of dacl) {
		if (ace.kind === "deny" || inheritedAceIgnored(ace, foreignAccess)) continue;
		if (ace.kind === "unsupported") return "unsupported-ace";
		if (trusted.has(ace.sid)) continue;
		const refusal = foreignAllowRefusal(ace.mask, foreignAccess);
		if (refusal !== void 0) return refusal;
	}
}
/**
* Decides whether a self-relative security descriptor makes its object private to `principal`.
* Structural validation runs first, then the owner rule, then the DACL rules. Never throws: any
* inconsistent offset, size, or SID is "malformed-descriptor". `foreignAccess` defaults to the
* integrity policy; secret material passes `"none"`.
*/
function evaluateWindowsSecurityDescriptor(descriptor, principal, foreignAccess = "read") {
	return evaluateDescriptor(descriptor, principal, foreignAccess);
}
/** Only a directory ancestor may allow the access that creates new sibling directories. */
function evaluateWindowsDirectorySecurityDescriptor(descriptor, principal, foreignAccess) {
	return evaluateDescriptor(descriptor, principal, foreignAccess);
}
function evaluateDescriptor(descriptor, principal, foreignAccess) {
	const parsed = parseDescriptor(descriptor);
	if (parsed === void 0) return refused("malformed-descriptor");
	if (!isAcceptedOwner(parsed.owner, principal, foreignAccess)) return refused("foreign-owner");
	if (parsed.dacl === null) return refused("null-dacl");
	const refusal = evaluateDacl(parsed.dacl, principal, foreignAccess);
	return refusal === void 0 ? OWNER_PRIVATE : refused(refusal);
}
// packages/keiko-security/dist/windows-system-directory.js
/** Thrown when `SystemRoot`/`WINDIR` — or a requested binary name — fails canonical validation. */
var WindowsSystemDirectoryError = class extends Error {
	constructor(message) {
		super(message);
		this.name = "WindowsSystemDirectoryError";
	}
};
/** Thrown when a resolved System32 binary cannot be proven available as a regular file. */
var WindowsSystemBinaryMissingError = class extends Error {
	code = "WINDOWS_SYSTEM_BINARY_MISSING";
	constructor() {
		super("resolved Windows system binary is unavailable as a regular file");
		this.name = "WindowsSystemBinaryMissingError";
	}
};
const DEFAULT_WINDOWS_SYSTEM_ROOT = String.raw`C:\Windows`;
const WINDOWS_OBJECT_MANAGER_SYSTEM_ROOT = String.raw`\\?\GLOBALROOT\SystemRoot`;
const WINDOWS_POWERSHELL_EXECUTABLE_SEGMENTS = [
	"System32",
	"WindowsPowerShell",
	"v1.0",
	"powershell.exe"
];
const DRIVE_ABSOLUTE_WINDOWS_PATH = /^[A-Za-z]:\\/;
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f]/;
const CMD_METACHARACTER = /[()\][%!^"`<>&|;, *?]/u;
CMD_METACHARACTER.source;
function hasPathTraversalSegment(candidate) {
	return candidate.split(/[\\/]/).includes("..");
}
function hasStreamColon(candidate) {
	return candidate.includes(":", 2);
}
function assertCanonicalSystemRoot(candidate) {
	if (CONTROL_CHARACTER.test(candidate)) throw new WindowsSystemDirectoryError("Windows system directory override must not contain a control character");
	if (!DRIVE_ABSOLUTE_WINDOWS_PATH.test(candidate)) throw new WindowsSystemDirectoryError(String.raw`Windows system directory override must be a drive-absolute path, e.g. C:\Windows`);
	if (hasStreamColon(candidate)) throw new WindowsSystemDirectoryError("Windows system directory override must not contain a colon other than the drive letter's");
	if (hasPathTraversalSegment(candidate)) throw new WindowsSystemDirectoryError("Windows system directory override must not contain a \"..\" path segment");
	if (CMD_METACHARACTER.test(candidate)) throw new WindowsSystemDirectoryError("Windows system directory override must not contain a quote or cmd.exe metacharacter");
}
function comparableWindowsPath(path) {
	const normalized = win32.normalize(path);
	const withoutLocalDevicePrefix = /^\\\\\?\\[A-Za-z]:\\/u.test(normalized) ? normalized.slice(4) : normalized;
	let end = withoutLocalDevicePrefix.length;
	while (end > 0 && withoutLocalDevicePrefix.codePointAt(end - 1) === 92) end -= 1;
	return withoutLocalDevicePrefix.slice(0, end).toLowerCase();
}
function sameWindowsSystemDirectoryIdentity(candidate, authoritativeRoot) {
	try {
		const candidateLink = lstatSync(candidate, { bigint: true });
		if (!candidateLink.isDirectory() || candidateLink.isSymbolicLink()) return false;
		const candidateRealPath = realpathSync.native(candidate);
		if (comparableWindowsPath(candidateRealPath) !== comparableWindowsPath(candidate)) return false;
		const candidateStats = statSync(candidateRealPath, { bigint: true });
		const authoritativeStats = statSync(authoritativeRoot, { bigint: true });
		return authoritativeStats.isDirectory() && candidateStats.ino !== 0n && sameKnownDeviceId(candidateStats.dev, authoritativeStats.dev) && candidateStats.ino === authoritativeStats.ino;
	} catch {
		return false;
	}
}
function defaultSystemDirectoryIdentity(candidate, authoritativeRoot) {
	if (process.platform !== "win32") return true;
	return sameWindowsSystemDirectoryIdentity(candidate, authoritativeRoot);
}
function sameKnownDeviceId(left, right) {
	return left === right || left <= 0n || right <= 0n;
}
function assertSystemDirectoryIdentity(candidate, identityCheck) {
	try {
		if (identityCheck(candidate, WINDOWS_OBJECT_MANAGER_SYSTEM_ROOT)) return;
	} catch {}
	throw new WindowsSystemDirectoryError("Windows system directory override does not identify the live OS system root");
}
function systemEnvironmentValue(env, name) {
	let selected;
	for (const key of Object.keys(env)) if (key.toUpperCase() === name && (selected === void 0 || key < selected)) selected = key;
	return selected === void 0 ? void 0 : env[selected];
}
/**
* The trusted Windows system directory: `SystemRoot`, then `WINDIR`, then the hard-coded default —
* validated for canonical shape in every case. Every trusted Windows system-binary resolution in
* the monorepo goes through this function or `resolveWindowsSystemBinary` below, rather than
* re-deriving the environment fallback chain with a weaker check. The result is a point-in-time
* path decision, not a held filesystem object. Immediate-spawn callers should resolve at their
* execution boundary; callers that persist the approved path must retain the documented Windows
* ACL/replacement residual instead of presenting the string as a durable filesystem capability.
*/
function resolveWindowsSystemDirectory(env = process.env, identityCheck = defaultSystemDirectoryIdentity) {
	const candidate = systemEnvironmentValue(env, "SYSTEMROOT") ?? systemEnvironmentValue(env, "WINDIR") ?? DEFAULT_WINDOWS_SYSTEM_ROOT;
	assertCanonicalSystemRoot(candidate);
	assertSystemDirectoryIdentity(candidate, identityCheck);
	return candidate;
}
function defaultWindowsBinaryExists(resolvedPath) {
	if (process.platform !== "win32") return true;
	try {
		const binary = lstatSync(resolvedPath);
		return binary.isFile() && !binary.isSymbolicLink() && comparableWindowsPath(realpathSync.native(resolvedPath)) === comparableWindowsPath(resolvedPath);
	} catch (error) {
		const code = error.code;
		if (code === "ENOENT" || code === "ENOTDIR") return false;
		throw error;
	}
}
function assertSafeSystemPathSegment(segment) {
	if (segment.length === 0 || segment === "." || segment === ".." || /[\\/]/u.test(segment) || CONTROL_CHARACTER.test(segment) || CMD_METACHARACTER.test(segment) || segment.includes(":")) throw new WindowsSystemDirectoryError("Windows system executable segments must be bare names without control characters or command syntax");
}
/**
* Resolve a fixed, literal executable path beneath the authenticated Windows root. This is the
* nested counterpart to `resolveWindowsSystemBinary` for OS tools such as
* `System32/WindowsPowerShell/v1.0/powershell.exe`. Every component is a bare segment, and the
* production path is joined beneath the conventional drive path after that root has been matched
* to the OS-owned GLOBALROOT identity. `CreateProcessW` cannot launch the GLOBALROOT object-manager
* spelling; the validated candidate is therefore both the trust-preserving and executable form.
* The default existence check refuses final symlinks and redirecting reparse forms instead of
* authorizing their targets.
*/
function resolveWindowsSystemExecutable(segments, env = process.env, existsAsFile = defaultWindowsBinaryExists, identityCheck = defaultSystemDirectoryIdentity) {
	if (segments.length === 0) throw new WindowsSystemDirectoryError("Windows system executable path must contain at least one segment");
	for (const segment of segments) assertSafeSystemPathSegment(segment);
	const selectedRoot = resolveWindowsSystemDirectory(env, identityCheck);
	const resolved = win32.join(selectedRoot, ...segments);
	let exists;
	try {
		exists = existsAsFile(resolved);
	} catch {
		throw new WindowsSystemBinaryMissingError();
	}
	if (!exists) throw new WindowsSystemBinaryMissingError();
	return resolved;
}
/**
* The single nested executable contract for inbox Windows PowerShell 5.1.
*
* Keeping these literal segments at the trust-owning layer prevents callers from silently drifting
* to a different executable while retaining the shared SystemRoot validation.
*/
function resolveWindowsPowerShellExecutable(env = process.env, existsAsFile = defaultWindowsBinaryExists, identityCheck = defaultSystemDirectoryIdentity) {
	return resolveWindowsSystemExecutable(WINDOWS_POWERSHELL_EXECUTABLE_SEGMENTS, env, existsAsFile, identityCheck);
}
/**
* A named binary under the validated Windows system directory's `System32`, NEVER from PATH. The
* name must be a bare file name: a caller that could pass a path could escape System32 entirely,
* which is the containment this function exists to provide. On win32, the resolved path must also
* exist as a regular file. A fabricated or symlink-redirected root fails at the preceding identity
* boundary; an authentic root whose binary is absent or cannot be proven regular fails here instead
* of later as a raw spawn error.
* `existsAsFile` and `identityCheck` are hermetic test seams.
*/
function resolveWindowsSystemBinary(binaryName, env = process.env, existsAsFile = defaultWindowsBinaryExists, identityCheck = defaultSystemDirectoryIdentity) {
	if (binaryName.length === 0 || /[\\/]/.test(binaryName) || binaryName === "..") throw new WindowsSystemDirectoryError("binaryName must be a bare System32 file name, not a path");
	if (CONTROL_CHARACTER.test(binaryName) || CMD_METACHARACTER.test(binaryName) || binaryName.includes(":")) throw new WindowsSystemDirectoryError("binaryName must not contain a control character, quote, colon or cmd.exe metacharacter");
	return resolveWindowsSystemExecutable(["System32", binaryName], env, existsAsFile, identityCheck);
}
// packages/keiko-security/dist/windows-sddl.js
const NULL_SID = "S-1-0-0";
const SID_ALIASES = /* @__PURE__ */ new Map([
	["WD", "S-1-1-0"],
	["CO", "S-1-3-0"],
	["CG", "S-1-3-1"],
	["OW", "S-1-3-4"],
	["NU", "S-1-5-2"],
	["IU", "S-1-5-4"],
	["SU", "S-1-5-6"],
	["AN", "S-1-5-7"],
	["ED", "S-1-5-9"],
	["PS", "S-1-5-10"],
	["AU", "S-1-5-11"],
	["RC", "S-1-5-12"],
	["SY", "S-1-5-18"],
	["LS", "S-1-5-19"],
	["NS", "S-1-5-20"],
	["BA", "S-1-5-32-544"],
	["BU", "S-1-5-32-545"],
	["BG", "S-1-5-32-546"],
	["PU", "S-1-5-32-547"],
	["AC", "S-1-15-2-1"]
]);
const RIGHTS = /* @__PURE__ */ new Map([
	["CC", 1],
	["DC", 2],
	["LC", 4],
	["SW", 8],
	["RP", 16],
	["WP", 32],
	["DT", 64],
	["LO", 128],
	["CR", 256],
	["SD", 65536],
	["RC", 131072],
	["WD", 262144],
	["WO", 524288],
	["GA", 268435456],
	["GX", 536870912],
	["GW", 0x40000000],
	["GR", 0x80000000],
	["FA", 2032127],
	["FR", 1179785],
	["FW", 1179926],
	["FX", 1179808],
	["KA", 983103],
	["KR", 131097],
	["KW", 131078],
	["KX", 131097]
]);
const ACE_FLAGS = /* @__PURE__ */ new Map([
	["OI", 1],
	["CI", 2],
	["NP", 4],
	["IO", 8],
	["ID", 16]
]);
const ALLOWED = 0;
const DENIED = 1;
const UNSUPPORTED = 255;
const HEADER_LENGTH = 20;
const MAX_ACL_LENGTH = 65535;
const SELF_RELATIVE = 32768;
const DACL_PRESENT = 4;
const SID_TEXT = String.raw`S-1-(?:\d{1,10}|0x[0-9A-Fa-f]{12})(?:-\d{1,10}){1,15}|[A-Z]{2}`;
const ACCOUNT = new RegExp(`^(?:${SID_TEXT})$`, "u");
const DESCRIPTOR = new RegExp(`^O:(${SID_TEXT})(?:G:(?:${SID_TEXT}))?(?:D:([A-Z_]*)((?:\\([^()]*\\))*))?$`, "u");
function sidBytes(text) {
	const [authority, ...parts] = (text.startsWith("S-") ? text : SID_ALIASES.get(text) ?? NULL_SID).slice(4).split("-").map(Number);
	if (authority === void 0 || parts.some((part) => part > 0xffffffff)) return void 0;
	const bytes = new Uint8Array(8 + 4 * parts.length);
	const view = new DataView(bytes.buffer);
	bytes.set([1, parts.length]);
	view.setUint16(2, Math.floor(authority / 4294967296));
	view.setUint32(4, authority % 4294967296);
	parts.forEach((part, index) => {
		view.setUint32(8 + 4 * index, part, true);
	});
	return [...bytes];
}
/** The union of two-letter names in `text`, or `undefined` when one of them is unknown. */
function named(text, names) {
	if (text.length % 2 !== 0) return void 0;
	let value = 0;
	for (let index = 0; index < text.length; index += 2) {
		const bit = names.get(text.slice(index, index + 2));
		if (bit === void 0) return void 0;
		value = (value | bit) >>> 0;
	}
	return value;
}
function accessMask(text) {
	if (/^0x[0-9A-Fa-f]{1,8}$/u.test(text)) return Number(text);
	return text === "" ? void 0 : named(text, RIGHTS);
}
function aceType(type, rest) {
	if (rest.some((field) => field !== "")) return UNSUPPORTED;
	if (type === "A") return ALLOWED;
	return type === "D" ? DENIED : UNSUPPORTED;
}
function accountBytes(text) {
	return ACCOUNT.test(text) ? sidBytes(text) : void 0;
}
function aceBytes(text) {
	const [type = "", flagText = "", rights = "", object = "", inherited = "", account = "", ...rest] = text.split(";");
	const flags = named(flagText, ACE_FLAGS);
	const mask = accessMask(rights);
	const sid = accountBytes(account);
	if (flags === void 0 || mask === void 0 || sid === void 0) return void 0;
	const header = /* @__PURE__ */ new Uint8Array(8);
	const view = new DataView(header.buffer);
	header.set([aceType(type, [
		object,
		inherited,
		...rest
	]), flags]);
	view.setUint16(2, header.length + sid.length, true);
	view.setUint32(4, mask, true);
	return [...header, ...sid];
}
function aclBytes(aceText) {
	const aces = [];
	const entries = aceText === "" ? [] : aceText.slice(1, -1).split(")(");
	for (const entry of entries) {
		const ace = aceBytes(entry);
		if (ace === void 0) return void 0;
		aces.push(...ace);
	}
	const header = /* @__PURE__ */ new Uint8Array(8);
	if (header.length + aces.length > MAX_ACL_LENGTH) return void 0;
	const view = new DataView(header.buffer);
	header[0] = 2;
	view.setUint16(2, header.length + aces.length, true);
	view.setUint16(4, entries.length, true);
	return [...header, ...aces];
}
function descriptorBytes(owner, dacl) {
	const header = new Uint8Array(HEADER_LENGTH);
	const view = new DataView(header.buffer);
	header[0] = 1;
	view.setUint16(2, SELF_RELATIVE | (dacl === null ? 0 : DACL_PRESENT), true);
	view.setUint32(4, HEADER_LENGTH, true);
	if (dacl !== null) view.setUint32(16, HEADER_LENGTH + owner.length, true);
	return new Uint8Array([
		...header,
		...owner,
		...dacl ?? []
	]);
}
/**
* The self-relative descriptor of `sddl` with its owner and DACL, or `undefined` for text outside the
* grammar. A missing DACL, and the one Windows prints as `NO_ACCESS_CONTROL`, stay a NULL DACL.
*/
function windowsDescriptorFromSddl(sddl) {
	const [, ownerText, daclFlags, aces = ""] = DESCRIPTOR.exec(sddl) ?? [];
	const owner = ownerText === void 0 ? void 0 : sidBytes(ownerText);
	if (owner === void 0) return void 0;
	if (daclFlags === void 0 || daclFlags.endsWith("NO_ACCESS_CONTROL")) return aces === "" ? descriptorBytes(owner, null) : void 0;
	if (!/^P?(?:AR)?(?:AI)?$/u.test(daclFlags)) return void 0;
	const dacl = aclBytes(aces);
	return dacl === void 0 ? void 0 : descriptorBytes(owner, dacl);
}
// packages/keiko-security/dist/windows-powershell-program.js
const ASSEMBLY_NAME = /^[A-Za-z][A-Za-z0-9]{0,63}$/u;
/**
* PowerShell source that defines `$type` and a `pinvoke($name, $returnType, $parameters)` helper
* declaring kernel32 functions in one dynamic assembly. The caller declares its functions, then
* calls `$type.CreateType()`. The name is a fixed identifier, never caller data.
*/
function kernel32PInvokePrelude(assemblyName) {
	if (!ASSEMBLY_NAME.test(assemblyName)) throw new TypeError("assembly name must be an identifier");
	return `  $assembly = [AppDomain]::CurrentDomain.DefineDynamicAssembly([Reflection.AssemblyName]::new('${assemblyName}'), [Reflection.Emit.AssemblyBuilderAccess]::Run)
  $module = $assembly.DefineDynamicModule('${assemblyName}')
  $type = $module.DefineType('${assemblyName}Api', [Reflection.TypeAttributes]'Public, Abstract, Sealed')
  $attributes = [Reflection.MethodAttributes]'Public, Static, PinvokeImpl'
  function pinvoke($name, $returnType, $parameters) {
    $method = $type.DefinePInvokeMethod($name, 'kernel32.dll', $name, $attributes, [Reflection.CallingConventions]::Standard, $returnType, [type[]]$parameters, [Runtime.InteropServices.CallingConvention]::Winapi, [Runtime.InteropServices.CharSet]::Unicode)
    $method.SetImplementationFlags([Reflection.MethodImplAttributes]::PreserveSig)
    return $method
  }
`;
}
/** `-EncodedCommand` form of a fixed program: Base64 of its UTF-16LE text. */
function encodePowerShellProgram(source) {
	return Buffer.from(source, "utf16le").toString("base64");
}
/**
* The only environment a program receives, derived from the identity-validated
* `<SystemRoot>\System32\WindowsPowerShell\v1.0\powershell.exe`.
*/
function trustedPowerShellEnvironment(executable) {
	const root = win32.dirname(win32.dirname(win32.dirname(win32.dirname(executable))));
	return {
		SystemRoot: root,
		WINDIR: root,
		SystemDrive: root.slice(0, 2)
	};
}
/** A runner's stdout/stderr as text, whether it returned a string, a Buffer or nothing. */
function commandOutputText(value) {
	if (value === null) return "";
	return Buffer.isBuffer(value) ? value.toString("utf8") : value;
}
/**
* How long the inbox PowerShell host may take to reach a program's first statement. Three times
* the slowest start measured (20 s, x64 emulation on Windows on ARM); a native host needs a small
* fraction of it. It bounds host start only, never the work of a program.
*/
const WINDOWS_POWERSHELL_HOST_START_TIMEOUT_MS = 6e4;
const MAX_WORK_TIMEOUT_MS = 6e5;
const CONSTRAINED_LANGUAGE_MARKER = "KEIKO_CONSTRAINED_LANGUAGE";
const LANGUAGE_MODE_GUARD = `if ($ExecutionContext.SessionState.LanguageMode -ne 'FullLanguage') { '${CONSTRAINED_LANGUAGE_MARKER}'; exit 0 }`;
/** Last line of every constrained program: output without it is incomplete. */
const WINDOWS_PROGRAM_FINISHED_MARKER = "KEIKO_PROGRAM_FINISHED";
/** First line every bounded program writes; a run without it never executed the program. */
const WINDOWS_PROGRAM_STARTED_MARKER = "KEIKO_PROGRAM_STARTED";
const WATCHDOG_EXIT_STATUS = 0xffffffff;
const SECURITY_WINDOWS_PROGRAM_RUN_OPERATION = defineActivityLogOperation({
	contractKind: "activity-log-operation",
	schemaVersion: 1,
	op: "security.windows-program.run",
	category: "diagnostic",
	owner: "keiko-security",
	emitter: "windows-powershell-program.emitProgramRun",
	fields: {
		program: {
			type: "string",
			dataClass: "closed-enum",
			required: true,
			values: [
				"local-volume",
				"owner-private",
				"process-identity"
			]
		},
		outcome: {
			type: "string",
			dataClass: "closed-enum",
			required: true,
			values: [
				"completed",
				"host-start-timeout",
				"work-timeout",
				"unavailable"
			]
		},
		languageMode: {
			type: "string",
			dataClass: "closed-enum",
			required: true,
			values: [
				"full",
				"constrained",
				"unknown"
			]
		}
	},
	causal: "none",
	lifecycle: "state",
	analyzerProjection: "timeline",
	failureClasses: ["windows-program-latency"],
	proofIds: ["security.windows-program.run.outcome"],
	releaseImpact: "patch"
});
/** The inbox PowerShell host did not reach the program within its start allowance. */
var WindowsProgramHostStartError = class extends Error {
	name = "WindowsProgramHostStartError";
	code = "host-start-timeout";
	constructor() {
		super("Windows PowerShell did not start in time");
	}
};
/** The program started and its own work exceeded the caller's limit. */
var WindowsProgramWorkTimeoutError = class extends Error {
	name = "WindowsProgramWorkTimeoutError";
	code = "work-timeout";
	constructor() {
		super("Windows PowerShell program exceeded its time limit");
	}
};
/**
* A fixed program with its two framing statements: a start marker, then the watchdog that ends
* the process `workTimeoutMs` after that marker. The watchdog is a plain .NET delegate on the
* process's own `Kill`, so it fires on a thread-pool thread even while the program is blocked in a
* system call. `workTimeoutMs` is a number Keiko chose, never caller data.
*/
function boundedPowerShellProgram(source, workTimeoutMs, preparation) {
	if (!Number.isSafeInteger(workTimeoutMs) || workTimeoutMs < 1) throw new TypeError("work timeout must be a positive integer");
	if (workTimeoutMs > MAX_WORK_TIMEOUT_MS) throw new TypeError("work timeout is too large");
	return `${preparation === void 0 ? "" : `${preparation}\n`}[Console]::Out.Write('${WINDOWS_PROGRAM_STARTED_MARKER}' + [char]10); [Console]::Out.Flush()
$keikoWatchdog = [Threading.CancellationTokenSource]::new(${String(workTimeoutMs)})
$null = $keikoWatchdog.Token.Register([Action][Delegate]::CreateDelegate([Action], [Diagnostics.Process]::GetCurrentProcess(), 'Kill'))
${source}`;
}
/**
* The same framing for a program that must also run where application control enforces script rules.
* PowerShell then runs it in Constrained Language Mode, which refuses the .NET methods the marker
* and the watchdog are made of. There both are skipped and only the caller's outer limit bounds the
* program: the caller must end it then. The `source` may use cmdlets and language elements only, and
* a caller must not rely on the start marker.
*/
function boundedConstrainedPowerShellProgram(source, workTimeoutMs, preparation) {
	return `${preparation}
if ($ExecutionContext.SessionState.LanguageMode -eq 'FullLanguage') {
${boundedPowerShellProgram("}", workTimeoutMs)}
${source}`;
}
/** The bounded program as it is sent: a host that refuses .NET methods says so and runs none of it. */
function guardedPowerShellProgram(source, workTimeoutMs, preparation) {
	return `${LANGUAGE_MODE_GUARD}\n${boundedPowerShellProgram(source, workTimeoutMs, preparation)}`;
}
/**
* One line of a constrained program's input: the text as decimal UTF-16 code units, because the
* console code page would change a name outside ASCII and Base64 needs a refused .NET method.
* {@link CONSTRAINED_TEXT_FUNCTIONS} reads it back.
*/
function constrainedInputLine(text) {
	return `${Array.from({ length: text.length }, (_, index) => text.charCodeAt(index)).join(",")}\n`;
}
/**
* `decode` turns one input line back into its text; `emit` writes text as short lines
* `<tag>|<part>`, so no host can wrap them.
*/
const CONSTRAINED_TEXT_FUNCTIONS = `function decode($line) { -join ($line -split ',' | ForEach-Object { [char][int]$_ }) }
function emit($tag, $text) { $text -split '(.{1,64})' | Where-Object { $_ -ne '' } | ForEach-Object { $tag + '|' + $_ } }`;
/** The constrained program with its framing: quiet host, preparation, start marker, end marker. */
function constrainedPowerShellProgram(program) {
	return `$ProgressPreference = 'SilentlyContinue'
$ErrorActionPreference = 'Stop'
${program.preparation}
'${WINDOWS_PROGRAM_STARTED_MARKER}'
${CONSTRAINED_TEXT_FUNCTIONS}
${program.source}
'${WINDOWS_PROGRAM_FINISHED_MARKER}'`;
}
/** The outer limit a bounded program runs under: host start allowance plus its own work limit. */
function boundedPowerShellTimeoutMs(workTimeoutMs) {
	return WINDOWS_POWERSHELL_HOST_START_TIMEOUT_MS + workTimeoutMs;
}
function programRunEnvelope(outcome, durationMs) {
	if (outcome === "completed") return {
		level: "info",
		durationMs
	};
	return {
		level: "warn",
		errorKind: outcome === "unavailable" ? "unavailable" : "timeout",
		durationMs
	};
}
function emitProgramRun(sink, program, outcome, durationMs, languageMode) {
	if (outcome === "completed" && durationMs < 2e3) return;
	emitSecurityLogEvent(sink, activityLogEvent(SECURITY_WINDOWS_PROGRAM_RUN_OPERATION, programRunEnvelope(outcome, durationMs), {
		program,
		outcome,
		languageMode
	}));
}
/**
* Records that a program could not be run at all (the inbox PowerShell could not be resolved, or
* the run failed outside its time limits), for a caller that answers "nothing was learned".
*/
function emitWindowsProgramUnavailable(sink, program) {
	emitProgramRun(sink, program, "unavailable", 0, "unknown");
}
function startedOutput(stdout, languageMode) {
	const marker = `${WINDOWS_PROGRAM_STARTED_MARKER}\n`;
	if (languageMode === "full") return stdout.startsWith(marker) ? stdout.slice(marker.length) : void 0;
	const text = stdout.replaceAll("\r\n", "\n");
	return text.startsWith(marker) ? text.slice(marker.length) : void 0;
}
function endedByWatchdog(status) {
	return status === WATCHDOG_EXIT_STATUS || status === -1;
}
function runnerTimedOut(error) {
	return error !== void 0 && Reflect.get(error, "code") === "ETIMEDOUT";
}
const constrainedRunners = /* @__PURE__ */ new WeakSet();
function programAttempt(run, runner) {
	return run.constrained !== void 0 && constrainedRunners.has(runner) ? constrainedAttempt(run, run.constrained) : {
		languageMode: "full",
		invocation: programInvocation(run, guardedPowerShellProgram(run.source, run.workTimeoutMs, run.preparation), run.input, run.maxOutputBytes + 21 + 1)
	};
}
function constrainedAttempt(run, program) {
	return {
		languageMode: "constrained",
		invocation: programInvocation(run, constrainedPowerShellProgram(program), program.input, program.maxOutputBytes + 21 + 22 + 4)
	};
}
/** The alternative to run after `result`, when the host refused the first program's language. */
function constrainedRetry(run, runner, attempt, result) {
	if (!(attempt.languageMode === "full" && result.error === void 0 && result.status === 0 && commandOutputText(result.stdout).trim() === CONSTRAINED_LANGUAGE_MARKER) || run.constrained === void 0) return void 0;
	constrainedRunners.add(runner);
	return constrainedAttempt(run, run.constrained);
}
/**
* Runs one fixed program under both bounds, or its constrained alternative where the host refuses
* .NET methods. Throws {@link WindowsProgramHostStartError} when the host never reached the program
* and {@link WindowsProgramWorkTimeoutError} when the program's own work exceeded its limit;
* otherwise returns what the program produced for the caller to judge. A slow or timed-out run is
* one body-free `security.windows-program.run` line.
*/
function runBoundedPowerShellProgram(run) {
	const now = run.now ?? (() => performance.now());
	const ask = (attempt) => {
		return run.runner(...attempt.invocation);
	};
	const startedAt = now();
	const first = programAttempt(run, run.runner);
	const result = ask(first);
	const retry = constrainedRetry(run, run.runner, first, result);
	if (retry === void 0) return interpretProgramResult(run, first.languageMode, result, now() - startedAt);
	const answer = ask(retry);
	return interpretProgramResult(run, retry.languageMode, answer, now() - startedAt);
}
function programInvocation(run, program, input, maxBuffer) {
	return [
		run.executable,
		[
			"-NoLogo",
			"-NoProfile",
			"-NonInteractive",
			"-EncodedCommand",
			encodePowerShellProgram(program)
		],
		{
			encoding: "utf8",
			env: trustedPowerShellEnvironment(run.executable),
			input,
			maxBuffer,
			shell: false,
			timeout: boundedPowerShellTimeoutMs(run.workTimeoutMs),
			windowsHide: true
		}
	];
}
function interpretProgramResult(run, languageMode, result, elapsedMs) {
	const report = (outcome) => {
		emitProgramRun(run.securityLogSink, run.program, outcome, Math.round(elapsedMs), languageMode);
	};
	const stdout = startedOutput(commandOutputText(result.stdout), languageMode);
	const timedOut = runnerTimedOut(result.error);
	if (stdout === void 0 && timedOut) {
		report("host-start-timeout");
		throw new WindowsProgramHostStartError();
	}
	if (stdout !== void 0 && (timedOut || endedByWatchdog(result.status))) {
		report("work-timeout");
		throw new WindowsProgramWorkTimeoutError();
	}
	report("completed");
	return {
		...languageMode === "full" ? {
			started: stdout !== void 0,
			stdout: stdout ?? ""
		} : finishedOutput(stdout),
		languageMode,
		error: result.error,
		status: result.status,
		stderr: commandOutputText(result.stderr)
	};
}
function finishedOutput(stdout) {
	const marker = `${WINDOWS_PROGRAM_FINISHED_MARKER}\n`;
	return stdout?.endsWith(marker) === true ? {
		started: true,
		stdout: stdout.slice(0, -marker.length)
	} : {
		started: false,
		stdout: ""
	};
}
// packages/keiko-security/dist/windows-owner-private.js
const WINDOWS_OWNER_PRIVATE_TIMEOUT_MS = 2e4;
const MAX_PATH_CHARS = 32767;
const MAX_LINE_BYTES = 98304;
const FILE_ATTRIBUTE_DIRECTORY = 16;
const SID = /^S-1-\d+(?:-\d+){1,15}$/u;
const SECURITY_WINDOWS_OWNER_PRIVATE_REFUSED_OPERATION = defineActivityLogOperation({
	contractKind: "activity-log-operation",
	schemaVersion: 1,
	op: "security.windows-owner-private.refused",
	category: "security",
	owner: "keiko-security",
	emitter: "windows-owner-private.inspectWindowsOwnerPrivateFiles",
	fields: {
		failureKind: {
			type: "string",
			dataClass: "error-kind",
			required: true,
			maxLength: 64
		},
		phase: {
			type: "string",
			dataClass: "closed-enum",
			required: true,
			values: [
				"input",
				"resolve",
				"inspect",
				"folder",
				"protect"
			]
		}
	},
	causal: "none",
	lifecycle: "failure",
	analyzerProjection: "failure-cluster",
	failureClasses: ["windows-owner-private"],
	proofIds: ["security.windows-owner-private.refused.phase"],
	releaseImpact: "patch"
});
const QUERY$2 = String.raw`
try {
${kernel32PInvokePrelude("KeikoOwnerPrivate")}  $null = pinvoke 'CreateFileW' ([Microsoft.Win32.SafeHandles.SafeFileHandle]) @([string], [uint32], [uint32], [IntPtr], [uint32], [uint32], [IntPtr])
  $null = pinvoke 'GetFileInformationByHandle' ([bool]) @([Microsoft.Win32.SafeHandles.SafeFileHandle], [IntPtr])
  $api = $type.CreateType()
  $create = $api.GetMethod('CreateFileW')
  $info = $api.GetMethod('GetFileInformationByHandle')
  $id = [Security.Principal.WindowsIdentity]::GetCurrent()
  [Console]::Out.Write('P|' + $id.User.Value + '|' + $id.Owner.Value + [char]10)
} catch { exit 1 }
function u32($v) { return [BitConverter]::ToUInt32([BitConverter]::GetBytes([int32]$v), 0) }
$index = 0
while ($true) {
  $line = [Console]::In.ReadLine()
  if ([string]::IsNullOrEmpty($line)) { break }
  if ($index -ge 4096 -or $line.Length -gt 65536) { exit 1 }
  $out = "E|$index"
  try {
    $p = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($line))
    if ($p.StartsWith('\\') -or $p.StartsWith('//')) { throw 'unsupported' }
    $h = $create.Invoke($null, @($p, [uint32]0x20080, [uint32]7, [IntPtr]::Zero, [uint32]3, [uint32]0x02200000, [IntPtr]::Zero))
    if ($h.IsInvalid) { throw 'open' }
    try {
      $buf = [Runtime.InteropServices.Marshal]::AllocHGlobal(52)
      try {
        if (-not $info.Invoke($null, @($h, $buf))) { throw 'info' }
        $fields = @(0, 28, 40, 44, 48) | ForEach-Object { u32 ([Runtime.InteropServices.Marshal]::ReadInt32($buf, $_)) }
      } finally { [Runtime.InteropServices.Marshal]::FreeHGlobal($buf) }
      $stream = [IO.FileStream]::new($h, [IO.FileAccess]::Read)
      $sd = $stream.GetAccessControl().GetSecurityDescriptorBinaryForm()
      $out = "F|$index|" + ($fields -join '|') + '|' + [Convert]::ToBase64String($sd)
    } finally { $h.Dispose() }
  } catch { $out = "E|$index" }
  [Console]::Out.Write($out + [char]10)
  $index += 1
}`;
const CONSTRAINED_PREPARATION = String.raw`Import-Module "$PSHOME\Modules\Microsoft.PowerShell.Security\Microsoft.PowerShell.Security.psd1"
Import-Module "$PSHOME\Modules\Microsoft.PowerShell.Management\Microsoft.PowerShell.Management.psd1"`;
const CONSTRAINED_QUERY = String.raw`$account = "$(& "$env:SystemRoot\System32\whoami.exe" /user /fo csv /nh)"
if ($account -notmatch '"(S-1-[0-9-]+)"$') { exit 1 }
'P|' + $Matches[1]
$index = 0
foreach ($line in $input) {
  try {
    $p = decode $line
    $sddl = (Microsoft.PowerShell.Security\Get-Acl -LiteralPath $p -ErrorAction Stop).Sddl
    $item = Microsoft.PowerShell.Management\Get-Item -LiteralPath $p -Force -ErrorAction Stop
    emit "S|$index" $sddl
    "F|$index|" + [int]$item.Attributes
  } catch { "E|$index" }
  $index += 1
}`;
function systemBinaryEnvironment(executable) {
	const root = win32.dirname(win32.dirname(executable));
	return {
		SystemRoot: root,
		WINDIR: root,
		SystemDrive: root.slice(0, 2)
	};
}
const ICACLS_WILDCARD_OR_INVALID = /[*?"<>|]/u;
function assertInspectablePaths(paths) {
	if (!paths.every((path) => path.length > 0 && path.length <= MAX_PATH_CHARS && !/[\0\r\n]/u.test(path) && !ICACLS_WILDCARD_OR_INVALID.test(path) && /^[A-Za-z]:[\\/]/u.test(path)) || paths.length > 4096) throw new TypeError("windows-owner-private-input-invalid");
}
function parsePrincipal(line) {
	const [tag, userSid, tokenOwnerSid, ...rest] = (line ?? "").split("|");
	if (tag !== "P" || rest.length > 0 || userSid === void 0 || tokenOwnerSid === void 0) throw new Error("windows-owner-private-output-invalid");
	if (!SID.test(userSid) || !SID.test(tokenOwnerSid)) throw new Error("windows-owner-private-output-invalid");
	return {
		userSid,
		tokenOwnerSid
	};
}
function unsigned(value) {
	if (value === void 0 || !/^\d{1,10}$/u.test(value)) throw new Error("windows-owner-private-output-invalid");
	const parsed = BigInt(value);
	if (parsed > 4294967295n) throw new Error("windows-owner-private-output-invalid");
	return parsed;
}
function parseFacts(line, index) {
	const fields = (line ?? "").split("|");
	if (fields.length === 2 && fields[0] === "E" && fields[1] === String(index)) return { kind: "unavailable" };
	const [tag, at, attributes, serial, links, high, low, descriptor, ...rest] = fields;
	if (tag !== "F" || at !== String(index) || rest.length > 0 || descriptor === void 0) throw new Error("windows-owner-private-output-invalid");
	if (!/^[A-Za-z0-9+/]+={0,2}$/u.test(descriptor)) throw new Error("windows-owner-private-output-invalid");
	return {
		kind: "facts",
		attributes: Number(unsigned(attributes)),
		volumeSerial: unsigned(serial),
		links: Number(unsigned(links)),
		fileIndex: unsigned(high) << 32n | unsigned(low),
		descriptor: new Uint8Array(Buffer.from(descriptor, "base64"))
	};
}
function parseInspection(stdout, count) {
	const lines = stdout.split("\n");
	if (lines.at(-1) !== "" || lines.length !== count + 2) throw new Error("windows-owner-private-output-invalid");
	return {
		principal: parsePrincipal(lines[0]),
		files: Array.from({ length: count }, (_, index) => parseFacts(lines[index + 1], index))
	};
}
/** Every folder on the way to each path before the path itself, each object once. */
function pathsFromTheRoot(paths) {
	const ordered = /* @__PURE__ */ new Set();
	for (const path of paths) {
		const chain = [path];
		for (let at = path; win32.dirname(at) !== at; at = win32.dirname(at)) chain.push(win32.dirname(at));
		for (const entry of chain.reverse()) ordered.add(entry);
	}
	return [...ordered];
}
/** One object's lines: its descriptor text in parts, then its attributes; or `E` for neither. */
function parsePathFacts(lines, index) {
	const last = lines.at(-1);
	if (last === `E|${String(index)}`) return void 0;
	const attributes = new RegExp(`^F\\|${String(index)}\\|(\\d{1,10})$`, "u").exec(last ?? "")?.[1];
	const prefix = `S|${String(index)}|`;
	const parts = lines.slice(0, -1);
	if (attributes === void 0 || !parts.every((part) => part.startsWith(prefix))) throw new Error("windows-owner-private-output-invalid");
	const descriptor = windowsDescriptorFromSddl(parts.map((part) => part.slice(prefix.length)).join(""));
	return descriptor === void 0 ? void 0 : {
		attributes: Number(unsigned(attributes)),
		descriptor
	};
}
function parsePathInspection(stdout, count) {
	const [principal = "", ...lines] = stdout.split("\n").slice(0, -1);
	const userSid = principal.slice(2);
	if (!principal.startsWith("P|") || !SID.test(userSid)) throw new Error("windows-owner-private-output-invalid");
	const objects = [];
	let open = [];
	for (const line of lines) {
		open.push(line);
		if (line.startsWith("S|")) continue;
		objects.push(parsePathFacts(open, objects.length));
		open = [];
	}
	if (open.length > 0 || objects.length !== count) throw new Error("windows-owner-private-output-invalid");
	return {
		userSid,
		objects
	};
}
const identifyPath = (path) => lstatSync(path, { bigint: true });
/** The object a path names now, or `undefined` when it names none. */
function identityOf(path, identify) {
	try {
		return identify(path);
	} catch {
		return;
	}
}
/** A real folder in which nobody else may replace, rename or remove an entry, itself included. */
function keepsItsEntries(facts, principal) {
	if (facts === void 0) return false;
	return (facts.attributes & 1040) === FILE_ATTRIBUTE_DIRECTORY && evaluateWindowsDirectorySecurityDescriptor(facts.descriptor, principal, "directory-ancestor").kind === "owner-private";
}
/**
* The facts of the constrained program. An object counts only below folders that keep their entries:
* from the moment its own folder was judged, nobody else can make its path name another object,
* unless its own permissions allow that, and then its verdict refuses it anyway. That is why Node may
* read the identity and why the order from the root down matters. `before` closes the one gap left:
* the person's own program saving the file anew while it is inspected.
*/
function pathInspection(stdout, request) {
	const ordered = pathsFromTheRoot(request.paths);
	const { userSid, objects } = parsePathInspection(stdout, ordered.length);
	const principal = {
		userSid,
		tokenOwnerSid: userSid
	};
	const kept = /* @__PURE__ */ new Set();
	const facts = new Map(ordered.map((path, index) => [path, objects[index]]));
	const reachable = (path) => {
		const parent = win32.dirname(path);
		return parent === path || kept.has(parent);
	};
	for (const path of ordered) if (reachable(path) && keepsItsEntries(facts.get(path), principal)) kept.add(path);
	if (request.paths.some((path) => facts.get(path) !== void 0 && !reachable(path))) reportUntrustedFolder(request.securityLogSink);
	return {
		principal,
		files: request.paths.map((path, index) => identifiedFacts(reachable(path) ? facts.get(path) : void 0, request.before[index], identityOf(path, request.identify)))
	};
}
function identifiedFacts(facts, before, after) {
	if (facts === void 0 || before === void 0 || after === void 0) return { kind: "unavailable" };
	const { dev, ino, nlink } = after;
	if (before.dev !== dev || before.ino !== ino) return { kind: "unavailable" };
	return {
		kind: "facts",
		...facts,
		volumeSerial: dev,
		fileIndex: ino,
		links: Number(nlink)
	};
}
/** A file could be read, but not trusted: a folder above it is a link, unreadable or open to others. */
function reportUntrustedFolder(sink) {
	emitSecurityLogEvent(sink, activityLogEvent(SECURITY_WINDOWS_OWNER_PRIVATE_REFUSED_OPERATION, {
		level: "warn",
		errorKind: "unsafe-target"
	}, {
		failureKind: "untrusted-folder",
		phase: "folder"
	}));
}
function inspectionRequest(paths, options) {
	const identify = options.identify ?? identifyPath;
	const normalized = paths.map((path) => win32.normalize(path));
	return {
		paths: normalized,
		securityLogSink: options.securityLogSink,
		identify,
		before: normalized.map((path) => identityOf(path, identify))
	};
}
function constrainedProgram(paths) {
	const ordered = pathsFromTheRoot(paths);
	return {
		preparation: CONSTRAINED_PREPARATION,
		source: CONSTRAINED_QUERY,
		input: ordered.map(constrainedInputLine).join(""),
		maxOutputBytes: MAX_LINE_BYTES * (ordered.length + 1)
	};
}
function ownerPrivateProgram(paths, executable, securityLogSink) {
	const input = paths.map((path) => `${Buffer.from(path, "utf8").toString("base64")}\n`).join("");
	return {
		program: "owner-private",
		executable,
		source: QUERY$2,
		input: `${input}\n`,
		workTimeoutMs: WINDOWS_OWNER_PRIVATE_TIMEOUT_MS,
		maxOutputBytes: MAX_LINE_BYTES * (paths.length + 1),
		constrained: constrainedProgram(paths.map((path) => win32.normalize(path))),
		securityLogSink
	};
}
function inspectProgramResult(result, request) {
	const constrained = result.languageMode === "constrained";
	if ([
		!result.started,
		result.error !== void 0,
		result.status !== 0,
		!constrained && result.stderr !== ""
	].some(Boolean)) throw new Error("windows-owner-private-unavailable");
	return constrained ? pathInspection(result.stdout, request) : parseInspection(result.stdout, request.paths.length);
}
function reportPrivateRefusal(options, phase, error) {
	emitSecurityLogEvent(options.securityLogSink, activityLogEvent(SECURITY_WINDOWS_OWNER_PRIVATE_REFUSED_OPERATION, {
		level: "error",
		errorKind: phase === "input" ? "invalid-request" : "unavailable"
	}, {
		failureKind: securityErrorKind(error),
		phase
	}));
	throw error;
}
/**
* Inspects every path through one PowerShell process. Throws (after a body-free security event)
* when the inspection itself is unavailable; a single file that cannot be opened and inspected is
* reported as `unavailable` and must be refused by the caller.
*/
function inspectWindowsOwnerPrivateFiles(paths, options) {
	let phase = "input";
	try {
		assertInspectablePaths(paths);
		phase = "resolve";
		const executable = options.resolvePowerShell?.() ?? resolveWindowsPowerShellExecutable();
		phase = "inspect";
		const request = inspectionRequest(paths, options);
		return inspectProgramResult(runBoundedPowerShellProgram({
			...ownerPrivateProgram(paths, executable, options.securityLogSink),
			runner: options.runner ?? spawnSync
		}), request);
	} catch (error) {
		return reportPrivateRefusal(options, phase, error);
	}
}
function systemBinaryOptions(executable) {
	return {
		encoding: "utf8",
		env: systemBinaryEnvironment(executable),
		input: "",
		maxBuffer: MAX_LINE_BYTES,
		shell: false,
		timeout: WINDOWS_OWNER_PRIVATE_TIMEOUT_MS,
		windowsHide: true
	};
}
function acceptedSystemCommand(result) {
	if (result.error !== void 0 || result.status !== 0) throw new Error("windows-owner-private-protect-failed");
	return commandOutputText(result.stdout);
}
function runSystemBinary(runner, executable, args) {
	return acceptedSystemCommand(runner(executable, args, systemBinaryOptions(executable)));
}
const CURRENT_USER_ARGUMENTS = [
	"/user",
	"/fo",
	"csv",
	"/nh"
];
function currentUserSid(output) {
	const sid = /"(S-1-\d+(?:-\d+){1,15})"$/u.exec(output.trim())?.[1];
	if (sid === void 0) throw new Error("windows-owner-private-protect-failed");
	return sid;
}
function ownerPrivateGrantArguments(path, sid, inheritToChildren) {
	const access = inheritToChildren === true ? "(OI)(CI)(F)" : "(F)";
	return [
		path,
		"/inheritance:r",
		"/grant:r",
		`*${sid}:${access}`,
		`*S-1-5-18:${access}`,
		`*S-1-5-32-544:${access}`
	];
}
/**
* Replaces the DACL of a file or directory with a protected one granting full control to the current
* user, SYSTEM and Administrators only, so a private path Keiko writes does not inherit a profile or
* drive ACL that lets other accounts reach it. icacls receives SIDs only and is judged by its exit
* status. Callers protect a path they just created in their own directory and still verify a file on
* read. A directory's new DACL is not inheritable, so each file below it is protected itself, unless
* the caller asks for `inheritToChildren`.
*/
function protectWindowsOwnerPrivateFile(path, options) {
	changeWindowsDacl(path, options, ["whoami.exe", "icacls.exe"], (binary, runner) => {
		const sid = currentUserSid(runSystemBinary(runner, binary("whoami.exe"), CURRENT_USER_ARGUMENTS));
		const icacls = binary("icacls.exe");
		runSystemBinary(runner, icacls, [path, "/reset"]);
		runSystemBinary(runner, icacls, ownerPrivateGrantArguments(path, sid, options.inheritToChildren));
	});
}
function changeWindowsDacl(path, options, binaries, change) {
	let phase = "input";
	try {
		assertInspectablePaths([path]);
		phase = "resolve";
		const resolve = options.resolveSystemBinary ?? ((name) => resolveWindowsSystemBinary(name));
		const resolved = new Map(binaries.map((name) => [name, resolve(name)]));
		phase = "protect";
		change((name) => {
			const binary = resolved.get(name);
			if (binary === void 0) throw new Error("windows-owner-private-protect-failed");
			return binary;
		}, options.runner ?? spawnSync);
	} catch (error) {
		reportPrivateRefusal(options, phase, error);
	}
}
/**
* The verdict for one file the caller has OPENED: its own descriptor must be the very object that
* was inspected (same volume serial and file index), a regular file and not a reparse point, and
* its security descriptor must satisfy the owner-private policy. `foreignAccess` selects the
* integrity policy (default) or the confidentiality policy of secret material.
*/
function windowsOwnerPrivateVerdict(facts, principal, opened, foreignAccess = "read") {
	if (facts.kind === "unavailable") return {
		kind: "refused",
		reason: "unavailable"
	};
	if ((facts.attributes & 1040) !== 0) return {
		kind: "refused",
		reason: "not-regular-file"
	};
	if (facts.volumeSerial !== opened.dev || facts.fileIndex !== opened.ino) return {
		kind: "refused",
		reason: "replaced"
	};
	return evaluateWindowsSecurityDescriptor(facts.descriptor, principal, foreignAccess);
}
// packages/keiko-security/dist/windows-local-volume.js
/**
* The limit on the volume query itself, counted from the program's first statement (#4358). It is
* what cuts off a query against an unreachable or stalled path. The inbox PowerShell host coming up
* is bounded separately, see windows-powershell-program.ts.
*/
const WINDOWS_LOCAL_VOLUME_TIMEOUT_MS = 1e4;
const SUCCESS = "KEIKO_LOCAL_VOLUME_OK";
const SECURITY_WINDOWS_LOCAL_VOLUME_REFUSED_OPERATION = defineActivityLogOperation({
	contractKind: "activity-log-operation",
	schemaVersion: 1,
	op: "security.windows-local-volume.refused",
	category: "security",
	owner: "keiko-security",
	emitter: "windows-local-volume.assertWindowsLocalVolume",
	fields: {
		failureKind: {
			type: "string",
			dataClass: "error-kind",
			required: true,
			maxLength: 64
		},
		phase: {
			type: "string",
			dataClass: "closed-enum",
			required: true,
			values: [
				"input",
				"resolve",
				"host-start",
				"verify"
			]
		},
		verdict: {
			type: "string",
			dataClass: "closed-enum",
			required: true,
			values: ["not-local", "unverifiable"]
		}
	},
	causal: "none",
	lifecycle: "failure",
	analyzerProjection: "failure-cluster",
	failureClasses: ["windows-local-volume"],
	proofIds: ["security.windows-local-volume.refused.phase"],
	releaseImpact: "patch"
});
const QUERY$1 = String.raw`
$encoded = [Console]::In.ReadLine()
if ([string]::IsNullOrWhiteSpace($encoded) -or $encoded.Length -gt 65536) { exit 1 }
try { $p = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($encoded)) } catch { exit 1 }
if ([string]::IsNullOrWhiteSpace($p) -or $p.StartsWith('\\') -or $p.StartsWith('//')) { exit 1 }
$p = [IO.Path]::GetFullPath($p)
while (-not [IO.Directory]::Exists($p)) {
  $parent = [IO.Path]::GetDirectoryName($p)
  if ([string]::IsNullOrEmpty($parent) -or $parent -eq $p) { exit 1 }
  $p = $parent
}
try {
${kernel32PInvokePrelude("KeikoLocalVolume")}  $create = pinvoke 'CreateFileW' ([Microsoft.Win32.SafeHandles.SafeFileHandle]) @([string], [uint32], [uint32], [IntPtr], [uint32], [uint32], [IntPtr])
  $tagInfo = pinvoke 'GetFileInformationByHandleEx' ([bool]) @([Microsoft.Win32.SafeHandles.SafeFileHandle], [int], [IntPtr], [uint32])
  $finalName = pinvoke 'GetFinalPathNameByHandleW' ([uint32]) @([Microsoft.Win32.SafeHandles.SafeFileHandle], [Text.StringBuilder], [uint32], [uint32])
  $volumePath = pinvoke 'GetVolumePathNameW' ([bool]) @([string], [Text.StringBuilder], [uint32])
  $driveType = pinvoke 'GetDriveTypeW' ([uint32]) @([string])
  $api = $type.CreateType()
  $create = $api.GetMethod('CreateFileW')
  $tagInfo = $api.GetMethod('GetFileInformationByHandleEx')
  $finalName = $api.GetMethod('GetFinalPathNameByHandleW')
  $volumePath = $api.GetMethod('GetVolumePathNameW')
  $driveType = $api.GetMethod('GetDriveTypeW')
  $handle = $create.Invoke($null, @($p, [uint32]0x80, [uint32]7, [IntPtr]::Zero, [uint32]3, [uint32]0x2200000, [IntPtr]::Zero))
  if ($handle.IsInvalid) { exit 1 }
  try {
    $tag = [Runtime.InteropServices.Marshal]::AllocHGlobal(8)
    try {
      if (-not $tagInfo.Invoke($null, @($handle, [int]9, $tag, [uint32]8)) -or (([Runtime.InteropServices.Marshal]::ReadInt32($tag, 0) -band 0x400) -ne 0)) { exit 1 }
    } finally { [Runtime.InteropServices.Marshal]::FreeHGlobal($tag) }
    $final = [Text.StringBuilder]::new(32768)
    $length = $finalName.Invoke($null, @($handle, $final, [uint32]$final.Capacity, [uint32]0))
    if ($length -eq 0 -or $length -ge $final.Capacity) { exit 1 }
    $canonical = $final.ToString()
    if ($canonical.StartsWith('\\?\')) { $canonical = $canonical.Substring(4) }
    if (-not $canonical.TrimEnd('\').Equals($p.TrimEnd('\'), [StringComparison]::OrdinalIgnoreCase)) { exit 1 }
    $volume = [Text.StringBuilder]::new(32768)
    if (-not $volumePath.Invoke($null, @($p, $volume, [uint32]$volume.Capacity))) { exit 1 }
    $kind = $driveType.Invoke($null, @($volume.ToString()))
    if ($kind -ne 2 -and $kind -ne 3 -and $kind -ne 6) { exit 1 }
    [Console]::Out.Write('KEIKO_LOCAL_VOLUME_OK')
  } finally { $handle.Dispose() }
} catch { exit 1 }`;
const CONSTRAINED$1 = {
	preparation: String.raw`Import-Module "$PSHOME\Modules\CimCmdlets\CimCmdlets.psd1"`,
	source: String.raw`foreach ($line in $input) {
  $drive = decode $line
  if ($drive -notmatch '^[A-Za-z]:$') { continue }
  CimCmdlets\Get-CimInstance -ClassName Win32_LogicalDisk -Filter "DeviceID='$drive'" -ErrorAction Stop | ForEach-Object { 'D|' + $_.DriveType + '|' + $_.VolumeSerialNumber }
}
try { CimCmdlets\Get-CimInstance -ClassName Win32_Volume -ErrorAction Stop | ForEach-Object { 'V|' + $_.DriveType + '|' + $_.SerialNumber } } catch { 'V|unavailable' }`,
	maxOutputBytes: 65536
};
const LOCAL_DRIVE_TYPES = /* @__PURE__ */ new Set([
	"2",
	"3",
	"6"
]);
function nearestFolder(path) {
	for (let at = win32.normalize(path);; at = win32.dirname(at)) {
		const facts = statSync(at, {
			bigint: true,
			throwIfNoEntry: false
		});
		if (facts?.isDirectory() === true) return {
			path: at,
			finalPath: realpathSync.native(at),
			volumeSerial: facts.dev
		};
		if (win32.dirname(at) === at) return void 0;
	}
}
function driveOf(path) {
	return /^[A-Za-z]:(?=[\\/])/u.exec(path)?.[0] ?? "";
}
function samePath(left, right) {
	const comparable = (path) => path.replace(/\\+$/u, "").toLowerCase();
	return comparable(left) === comparable(right);
}
function reportedVolume(line) {
	const drive = /^D\|(\d{1,2})\|([0-9A-Fa-f]{0,8})$/u.exec(line);
	const volume = /^V\|(\d{1,2})\|(\d{1,10})$/u.exec(line);
	const [, type, serial = ""] = drive ?? volume ?? [];
	if (type === void 0) return [];
	return [{
		source: drive === null ? "volume" : "drive",
		local: LOCAL_DRIVE_TYPES.has(type),
		serial: serial === "" ? -1n : BigInt(drive === null ? serial : `0x${serial}`)
	}];
}
/**
* The constrained answer. The drive is judged first, so Node never opens a folder on a network drive
* and cannot be held up by one. Then the folder's own path must be its final path (a link, a
* substituted drive and a network drive answer with another one), and the volume that holds it must
* be of a local kind. Two volumes with one serial number must both be local.
*/
function assertLocalByVolume(stdout, path, folder) {
	if (driveOf(path) === "") throw new Error(NOT_LOCAL_MESSAGE);
	const volumes = stdout.split("\n").flatMap(reportedVolume);
	const drives = volumes.filter(({ source }) => source === "drive");
	if (drives.length === 0) throw new WindowsLocalVolumeQueryNotRunError(void 0);
	if (!drives.every(({ local }) => local)) throw new Error(NOT_LOCAL_MESSAGE);
	const facts = folder(path);
	if (facts === void 0 || !samePath(facts.finalPath, facts.path)) throw new Error(NOT_LOCAL_MESSAGE);
	const serial = facts.volumeSerial & 4294967295n;
	const holding = volumes.filter((volume) => volume.serial === serial);
	if (holding.length === 0) throw new WindowsLocalVolumeQueryNotRunError(void 0);
	if (!holding.every(({ local }) => local)) throw new Error(NOT_LOCAL_MESSAGE);
}
function assertUsablePath(path) {
	if (path.length === 0 || /[\0\r\n]/u.test(path)) throw new Error("Windows managed root locality is unavailable");
}
function commandFailed(result) {
	return [
		!result.started,
		result.error !== void 0,
		result.status !== 0,
		result.stderr !== "",
		result.stdout !== SUCCESS
	].some(Boolean);
}
/**
* A refusal of the check in the `input`, `host-start` and `verify` phases. The message and the
* cause are those of the refusal itself. A `resolve`-phase failure keeps its own error class (the
* launcher matches it), and `windowsLocalVolumeVerdict` reads it as `unverifiable`.
*/
var WindowsLocalVolumeError = class extends Error {
	verdict;
	phase;
	constructor(message, verdict, phase, cause) {
		super(message, { cause });
		this.name = "WindowsLocalVolumeError";
		this.verdict = verdict;
		this.phase = phase;
	}
};
var WindowsLocalVolumeQueryNotRunError = class extends Error {
	name = "WindowsLocalVolumeQueryNotRunError";
	code = "query-not-run";
	constructor(cause) {
		super("Windows managed root could not be verified as a local volume: the check did not run", { cause });
	}
};
function learnedNothing(error) {
	return error instanceof WindowsProgramWorkTimeoutError || error instanceof WindowsLocalVolumeQueryNotRunError;
}
function refusalVerdict(phase, error) {
	if (phase === "resolve" || phase === "host-start") return "unverifiable";
	return learnedNothing(error) ? "unverifiable" : "not-local";
}
function localVolumeErrorKind(phase, error) {
	if (phase === "input") return "invalid-request";
	if (phase === "resolve") return "unavailable";
	if (phase === "host-start" || error instanceof WindowsProgramWorkTimeoutError) return "timeout";
	if (error instanceof WindowsLocalVolumeQueryNotRunError) return "unavailable";
	return "unsafe-target";
}
const HOST_START_MESSAGE = "Windows managed root could not be verified as a local volume: Windows PowerShell did not start in time";
const NOT_LOCAL_MESSAGE = "Windows managed root must be on a local volume";
function refusalMessage(error) {
	if (error instanceof WindowsProgramHostStartError) return HOST_START_MESSAGE;
	if (error instanceof WindowsProgramWorkTimeoutError) return NOT_LOCAL_MESSAGE;
	return error instanceof Error ? error.message : NOT_LOCAL_MESSAGE;
}
function reportLocalVolumeRefusal(sink, detected, error) {
	const phase = error instanceof WindowsProgramHostStartError ? "host-start" : detected;
	const verdict = refusalVerdict(phase, error);
	emitSecurityLogEvent(sink, activityLogEvent(SECURITY_WINDOWS_LOCAL_VOLUME_REFUSED_OPERATION, {
		level: "error",
		errorKind: localVolumeErrorKind(phase, error)
	}, {
		failureKind: securityErrorKind(error),
		phase,
		verdict
	}));
	if (phase === "resolve") throw error;
	throw new WindowsLocalVolumeError(refusalMessage(error), verdict, phase, error);
}
function localVolumeProgram(path, executable, options) {
	return {
		program: "local-volume",
		executable,
		source: QUERY$1,
		input: `${Buffer.from(path, "utf8").toString("base64")}\n`,
		workTimeoutMs: WINDOWS_LOCAL_VOLUME_TIMEOUT_MS,
		maxOutputBytes: 256,
		constrained: {
			...CONSTRAINED$1,
			input: constrainedInputLine(driveOf(path))
		},
		securityLogSink: options.securityLogSink
	};
}
function assertVerifiedLocalVolume(result, path, options) {
	if (!result.started || result.error !== void 0 || result.status === null) throw new WindowsLocalVolumeQueryNotRunError(result.error);
	if (result.languageMode === "constrained") {
		if (result.status !== 0) throw new WindowsLocalVolumeQueryNotRunError(void 0);
		assertLocalByVolume(result.stdout, path, options.folder ?? nearestFolder);
		return;
	}
	if (commandFailed(result)) throw new Error(NOT_LOCAL_MESSAGE);
}
function assertWindowsLocalVolume(path, options = {}) {
	if ((options.platform ?? process.platform) !== "win32") return;
	let phase = "input";
	try {
		assertUsablePath(path);
		phase = "resolve";
		const executable = options.resolvePowerShell?.() ?? resolveWindowsPowerShellExecutable();
		phase = "verify";
		assertVerifiedLocalVolume(runBoundedPowerShellProgram({
			...localVolumeProgram(path, executable, options),
			runner: options.runner ?? spawnSync
		}), path, options);
	} catch (error) {
		reportLocalVolumeRefusal(options.securityLogSink, phase, error);
	}
}
// packages/keiko-security/dist/windows-process-identity.js
/** The limit on the process query itself, counted from the program's first statement. */
const WINDOWS_PROCESS_IDENTITY_TIMEOUT_MS = 3e3;
const WINDOWS_PROCESS_IDENTITY_MAX_OUTPUT_BYTES = 98304;
const MAX_PID = 0xfffffffc;
const PREPARATION$1 = "Import-Module CimCmdlets -ErrorAction Stop";
const QUERY = `
$line = [Console]::In.ReadLine()
if ($line -notmatch '^[0-9]{1,10}$') { exit 1 }
try {
  [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
  $process = Get-CimInstance -ClassName Win32_Process -Filter ("ProcessId=" + $line) -ErrorAction Stop
  if ($null -ne $process -and $null -ne $process.CommandLine) { [Console]::Out.Write($process.CommandLine) }
} catch { exit 1 }`;
const CONSTRAINED = {
	preparation: String.raw`Import-Module "$PSHOME\Modules\CimCmdlets\CimCmdlets.psd1"`,
	source: String.raw`foreach ($line in $input) {
  if ($line -notmatch '^[0-9]{1,10}$') { exit 1 }
  $process = CimCmdlets\Get-CimInstance -ClassName Win32_Process -Filter ('ProcessId=' + $line) -ErrorAction Stop
  if ($process.CommandLine) { emit 'C' (([int[]][char[]]$process.CommandLine) -join ',') }
}`,
	maxOutputBytes: 229376
};
function commandLineOf(result) {
	if (result.stdout === "") return void 0;
	if (result.languageMode === "full") return result.stdout;
	const lines = result.stdout.trimEnd().split("\n");
	if (!lines.every((line) => line.startsWith("C|"))) return void 0;
	const units = lines.map((line) => line.slice(2)).join("");
	if (!/^\d{1,5}(?:,\d{1,5})*$/u.test(units)) return void 0;
	return units.split(",").map((unit) => String.fromCharCode(Number(unit))).join("");
}
function queryCommandLine(pid, options) {
	const result = runBoundedPowerShellProgram({
		program: "process-identity",
		executable: options.resolvePowerShell?.() ?? resolveWindowsPowerShellExecutable(),
		source: QUERY,
		preparation: PREPARATION$1,
		input: `${String(pid)}\n`,
		workTimeoutMs: WINDOWS_PROCESS_IDENTITY_TIMEOUT_MS,
		maxOutputBytes: WINDOWS_PROCESS_IDENTITY_MAX_OUTPUT_BYTES,
		constrained: {
			...CONSTRAINED,
			input: `${String(pid)}\n`
		},
		runner: options.runner ?? spawnSync,
		securityLogSink: options.securityLogSink
	});
	return result.started && result.error === void 0 && result.status === 0 ? commandLineOf(result) : void 0;
}
/**
* The command line of process `pid`, or `undefined` when it could not be read: no such process, a
* host that did not start, a query that ran out of time, or a blocked PowerShell. Never throws.
*/
function readWindowsProcessCommandLine(pid, options) {
	if (!Number.isSafeInteger(pid) || pid < 1 || pid > MAX_PID) return void 0;
	try {
		return queryCommandLine(pid, options);
	} catch (error) {
		if (!(error instanceof WindowsProgramHostStartError || error instanceof WindowsProgramWorkTimeoutError)) emitWindowsProgramUnavailable(options.securityLogSink, "process-identity");
		return;
	}
}
// packages/keiko-security/dist/loopback-browser-url.js
const LOOPBACK_URL = /^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d{1,5})?(?:[/#][\w.~:/?#[\]@!$&()*+,;=%-]*)?$/u;
function isLoopbackBrowserUrl(url) {
	return LOOPBACK_URL.test(url);
}
// packages/keiko-security/dist/windows-url-opener.js
const PREPARATION = "Import-Module Microsoft.PowerShell.Management -ErrorAction Stop";
/**
* The limit on `Start-Process` itself, counted from the program's first statement. It applies in Full
* Language Mode only.
*/
const WINDOWS_URL_OPENER_TIMEOUT_MS = 5e3;
function openerSource(app) {
	return `$keikoUrl = ''
foreach ($line in $input) { $keikoUrl = $line; break }
if ($keikoUrl -eq '') { exit 3 }
${app === void 0 ? "Start-Process -FilePath $keikoUrl" : `Start-Process -FilePath '${app}' -ArgumentList $keikoUrl`}`;
}
/**
* The identity-validated inbox PowerShell command that opens `url` in the default browser, or in
* `app` when one of the fixed browser executables is named. The URL is returned as `stdin`, never
* placed in `args`.
*/
function resolveWindowsUrlOpener(url, env = process.env, app) {
	if (!isLoopbackBrowserUrl(url)) throw new TypeError("windows-url-opener-url-invalid");
	return {
		command: resolveWindowsPowerShellExecutable(env),
		args: [
			"-NoProfile",
			"-NonInteractive",
			"-EncodedCommand",
			encodePowerShellProgram(boundedConstrainedPowerShellProgram(openerSource(app), WINDOWS_URL_OPENER_TIMEOUT_MS, PREPARATION))
		],
		stdin: `${url}\n`,
		timeoutMs: boundedPowerShellTimeoutMs(WINDOWS_URL_OPENER_TIMEOUT_MS)
	};
}
// ../../../tmp/probe2/src.mjs
const results = {};
const began = Date.now();
const system = win32.join(process.env.SystemRoot ?? "C:\\Windows", "System32");
let calls = [];
const asProduct = (command, args, options) => {
	const at = Date.now();
	const run = spawnSync(command, args, options);
	calls.push({
		ms: Date.now() - at,
		status: run.status,
		error: run.error?.code,
		stdout: String(run.stdout ?? "").slice(0, 2500),
		stderr: String(run.stderr ?? "").slice(0, 700)
	});
	return run;
};
const secondWay = () => {
	let asked = false;
	return (command, args, options) => {
		if (asked) return asProduct(command, args, options);
		asked = true;
		return {
			status: 0,
			stdout: "KEIKO_CONSTRAINED_LANGUAGE\r\n",
			stderr: ""
		};
	};
};
const events = [];
const securityLogSink = { write: (event) => void events.push({
	op: event.op,
	...event.extra,
	errorKind: event.errorKind,
	durationMs: event.durationMs
}) };
function step(name, work) {
	calls = [];
	let answer;
	try {
		answer = work();
	} catch (error) {
		answer = `threw ${error?.name}: ${error?.message}`;
	}
	results[name] = {
		answer,
		calls
	};
}
const verdict = (path, runner) => {
	const { principal, files } = inspectWindowsOwnerPrivateFiles([path], {
		runner,
		securityLogSink
	});
	const answer = windowsOwnerPrivateVerdict(files[0], principal, lstatSync(path, { bigint: true }));
	return answer.kind === "refused" ? answer.reason : answer.kind;
};
const local = (path, runner) => {
	try {
		assertWindowsLocalVolume(path, {
			runner,
			securityLogSink
		});
		return "local";
	} catch (error) {
		return `refused ${error.verdict}`;
	}
};
const env = {
	SystemRoot: process.env.SystemRoot,
	WINDIR: process.env.SystemRoot,
	SystemDrive: "C:"
};
const powershell = win32.join(system, "WindowsPowerShell", "v1.0", "powershell.exe");
const raw = (source, input = "") => asProduct(powershell, [
	"-NoLogo",
	"-NoProfile",
	"-NonInteractive",
	"-EncodedCommand",
	Buffer.from(source, "utf16le").toString("base64")
], {
	env,
	input,
	encoding: "utf8",
	timeout: 9e4,
	windowsHide: true
}).status;
const icacls = (...args) => execFileSync(win32.join(system, "icacls.exe"), args, { stdio: "ignore" });
const root = mkdtempSync(win32.join(homedir(), "keiko-probe-"));
let subst;
try {
	const inner = win32.join(root, "Müller [1] 日本");
	mkdirSync(inner);
	const file = win32.join(inner, "private.json");
	writeFileSync(file, "{}");
	step("whoami from node", () => asProduct(win32.join(system, "whoami.exe"), [
		"/user",
		"/fo",
		"csv",
		"/nh"
	], {
		env,
		input: "",
		encoding: "utf8"
	}).status);
	step("whoami in powershell", () => raw(String.raw`$r = & "$env:SystemRoot\System32\whoami.exe" /user /fo csv /nh; 'count=' + @($r).Count; foreach ($l in @($r)) { '[' + $l + ']' }; 'exit=' + $LASTEXITCODE; 'codes=' + (([int[]][char[]]"$r") -join ',')`));
	step("whoami in powershell, own input", () => raw(String.raw`$r = $null | & "$env:SystemRoot\System32\whoami.exe" /user /fo csv /nh; '[' + "$r" + '] exit=' + $LASTEXITCODE`, "x\n"));
	step("protect", () => {
		protectWindowsOwnerPrivateFile(file, {
			securityLogSink,
			runner: asProduct
		});
		return "done";
	});
	step("owner as product", () => verdict(file, asProduct));
	step("owner second way", () => verdict(file, secondWay()));
	const sid = /"(S-1-[0-9-]+)"/u.exec(results["whoami from node"].calls[0]?.stdout ?? "")?.[1] ?? "S-1-0-0";
	const thirdWay = () => {
		const second = secondWay();
		return (command, args, options) => {
			const patched = Buffer.from(args.at(-1), "base64").toString("utf16le").replace(/\$account = [^\n]*\n[^\n]*\n[^\n]*\n/u, () => `'P|${sid}'\n`);
			return second(command, [...args.slice(0, -1), Buffer.from(patched, "utf16le").toString("base64")], options);
		};
	};
	step("owner third way", () => verdict(file, thirdWay()));
	const shared = win32.join(inner, "shared.json");
	writeFileSync(shared, "{}");
	step("share the file", () => icacls(shared, "/grant", "*S-1-5-32-545:(M)"));
	step("shared third way", () => verdict(shared, thirdWay()));
	const junction = win32.join(root, "junction");
	step("make the junction", () => symlinkSync(inner, junction, "junction"));
	step("junction third way", () => verdict(win32.join(junction, "private.json"), thirdWay()));
	for (const [name, runner] of [["as product", () => asProduct], ["second way", secondWay]]) {
		step(`volume ${name}`, () => local(win32.join(root, "not", "there"), runner()));
		step(`volume junction ${name}`, () => local(junction, runner()));
		step(`volume share ${name}`, () => local(String.raw`\\localhost\C$\Windows`, runner()));
		step(`volume temp ${name}`, () => local(tmpdir(), runner()));
		step(`process ${name}`, () => readWindowsProcessCommandLine(process.pid, {
			runner: runner(),
			securityLogSink
		}));
		step(`no process ${name}`, () => String(readWindowsProcessCommandLine(4294967e3, {
			runner: runner(),
			securityLogSink
		})));
	}
	for (const letter of [
		"Q:",
		"R:",
		"T:"
	]) if (spawnSync(win32.join(system, "subst.exe"), [letter, inner]).status === 0) {
		subst = letter;
		break;
	}
	if (subst !== void 0) {
		step("subst final path", () => realpathSync.native(`${subst}\\private.json`));
		step("subst owner third way", () => verdict(`${subst}\\private.json`, thirdWay()));
		step("subst volume as product", () => local(`${subst}\\`, asProduct));
		step("subst volume second way", () => local(`${subst}\\`, secondWay()));
	}
	const openerEnv = Object.fromEntries([
		"PATH",
		"HOME",
		"USERPROFILE",
		"SystemRoot",
		"WINDIR",
		"TEMP",
		"TMP",
		"LOCALAPPDATA",
		"APPDATA"
	].filter((name) => process.env[name] !== void 0).map((name) => [name, process.env[name]]));
	const opener = resolveWindowsUrlOpener("http://127.0.0.1:9/#probe", process.env);
	const open = (change = (program) => program, changedEnv = openerEnv) => {
		const program = change(Buffer.from(opener.args.at(-1), "base64").toString("utf16le"));
		return asProduct(opener.command, [...opener.args.slice(0, -1), Buffer.from(program, "utf16le").toString("base64")], {
			env: changedEnv,
			input: opener.stdin,
			encoding: "utf8",
			timeout: opener.timeoutMs,
			windowsHide: true
		}).status;
	};
	const byPath = (program) => program.replace(/Import-Module Microsoft\.PowerShell\.Management/u, String.raw`Import-Module "$PSHOME\Modules\Microsoft.PowerShell.Management\Microsoft.PowerShell.Management.psd1"`);
	const noBlock = (program) => program.replace(/if \(\$ExecutionContext[\s\S]*?\n\}\n/u, "");
	const traced = (program) => program.replaceAll("\n$keikoUrl = ''", "\n'mode=' + $ExecutionContext.SessionState.LanguageMode\n$keikoUrl = ''").replace(/\nStart-Process/u, "\n'read=' + $keikoUrl\nStart-Process") + "\n'opened=' + $?";
	step("opener as product", () => open());
	step("opener traced", () => open(traced));
	step("opener by path", () => open((program) => traced(byPath(program))));
	step("opener without the block", () => open((program) => traced(noBlock(program))));
	step("opener by path without the block", () => open((program) => traced(byPath(noBlock(program)))));
	step("opener with everything", () => open(traced, process.env));
	const cache = win32.join(root, "cache");
	mkdirSync(cache);
	const small = {
		SystemRoot: process.env.SystemRoot,
		WINDIR: process.env.SystemRoot,
		SystemDrive: "C:"
	};
	const systemModules = win32.join(system, "WindowsPowerShell", "v1.0", "Modules");
	const lookup = "$a = Get-Acl -LiteralPath 'C:\\'";
	const load = String.raw`Import-Module "$PSHOME\Modules\Microsoft.PowerShell.Security\Microsoft.PowerShell.Security.psd1"`;
	const variants = {
		"today": [small, lookup],
		"plus LOCALAPPDATA": [{
			...small,
			LOCALAPPDATA: process.env.LOCALAPPDATA
		}, lookup],
		"plus own cache path": [{
			...small,
			PSModuleAnalysisCachePath: win32.join(cache, "analysis")
		}, lookup],
		"system modules only": [{
			...small,
			PSModulePath: systemModules
		}, lookup],
		"system modules only, own cache path": [{
			...small,
			PSModulePath: systemModules,
			PSModuleAnalysisCachePath: win32.join(cache, "analysis2")
		}, lookup],
		"plus TEMP": [{
			...small,
			TEMP: process.env.TEMP,
			TMP: process.env.TMP
		}, lookup],
		"loaded by path": [small, `${load}\n${lookup}`],
		"loaded by path, full command name": [small, `${load}\n${lookup.replace("Get-Acl", "Microsoft.PowerShell.Security\\Get-Acl")}`],
		"loaded by name": [small, `Import-Module Microsoft.PowerShell.Security\n${lookup}`],
		"full command name only": [small, lookup.replace("Get-Acl", "Microsoft.PowerShell.Security\\Get-Acl")],
		"CIM loaded by path": [small, String.raw`Import-Module "$PSHOME\Modules\CimCmdlets\CimCmdlets.psd1"` + "\n$a = CimCmdlets\\Get-CimInstance -ClassName Win32_LogicalDisk"]
	};
	for (const [name, [variantEnv, source]] of Object.entries(variants)) step(`time: ${name}`, () => {
		const program = `${source}\n'found=' + ($null -ne $a) + ' mode=' + $ExecutionContext.SessionState.LanguageMode + ' modules=' + $env:PSModulePath`;
		const once = () => asProduct(powershell, [
			"-NoLogo",
			"-NoProfile",
			"-NonInteractive",
			"-EncodedCommand",
			Buffer.from(program, "utf16le").toString("base64")
		], {
			env: variantEnv,
			input: "",
			encoding: "utf8",
			timeout: 9e4,
			windowsHide: true
		}).status;
		return [once(), once()];
	});
	step("alternatives", () => raw(String.raw`$ErrorActionPreference='Continue'
Import-Module "$PSHOME\Modules\Microsoft.PowerShell.Management\Microsoft.PowerShell.Management.psd1"
Import-Module "$PSHOME\Modules\Microsoft.PowerShell.Security\Microsoft.PowerShell.Security.psd1"
'mode=' + $ExecutionContext.SessionState.LanguageMode
try { 'reparse=' + [int](Microsoft.PowerShell.Management\Get-Item -LiteralPath "$HOME\..\All Users" -Force).Attributes } catch { 'reparse failed' }
try { 'homeattributes=' + [int](Microsoft.PowerShell.Management\Get-Item -LiteralPath "$env:SystemDrive\Users" -Force).Attributes } catch { 'attributes failed' }
try { 'exists=' + (Microsoft.PowerShell.Management\Test-Path -LiteralPath 'C:\Windows' -PathType Container) } catch { 'exists failed' }`));
	results.short = {
		tmp: tmpdir(),
		final: realpathSync.native(tmpdir()),
		hostname: hostname()
	};
} catch (error) {
	results.stopped = `${error?.name}: ${error?.message}`;
} finally {
	if (subst !== void 0) spawnSync(win32.join(system, "subst.exe"), [subst, "/d"]);
	rmSync(root, {
		recursive: true,
		force: true
	});
}
results.events = events;
results.totalMs = Date.now() - began;
const text = JSON.stringify(results, null, 2);
writeFileSync(process.argv[2], `${text}\n`);
console.log(text);
export {};
