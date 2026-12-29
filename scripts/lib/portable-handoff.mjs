import { parseStableVersion, compareStableVersions } from "./stable-version.mjs";
// The portable signing authority commits to one visibility gap. The run,
// draft and registry facts are re-read by the observer before it accepts it.
import {
  createPortableReleaseTrust,
  verifyPortableReleaseTrust,
} from "@oscharko-dev/keiko-security/portable-release-trust";

export const PORTABLE_WAIT_MS = 60 * 60 * 1000;
const purpose = "keiko-portable-draft-after-npm-v1";

// The observer may only defer for the first hour. An owner retry of the
// protected job can authenticate the original draft during artifact retention.
// A retry cannot reopen or extend the observation window.
const retentionMs = 7 * 24 * 60 * 60 * 1000;

const recoveredPurpose = "keiko-portable-recovery-after-npm-v1";

export function signedHandoff(
  details,
  privateKeyPem,
  trustedKeys,
  now = new Date(),
  recovered = false,
) {
  const statement = recovered
    ? { ...details, purpose: recoveredPurpose }
    : { ...details, purpose, waitUntil: new Date(now.valueOf() + PORTABLE_WAIT_MS).toISOString() };
  const request = seal(statement, privateKeyPem, now);
  verifyHandoff(request, trustedKeys, now, recovered);
  return request;
}

function seal(details, privateKeyPem, now) {
  return createPortableReleaseTrust(details, {
    metadataVersion: details.release.releaseId,
    privateKeyPem,
    signedAt: now.toISOString(),
    expiresAt: new Date(now.valueOf() + retentionMs).toISOString(),
  });
}

const reservationPurpose = "keiko-portable-draft-before-npm-v1";

export function draftAuthorization(details, privateKeyPem, trustedKeys, now = new Date()) {
  const request = seal({ ...details, purpose: reservationPurpose }, privateKeyPem, now);
  return verifyAuthorization(request, trustedKeys, now);
}

export function verifyAuthorization(request, trustedKeys, now = new Date()) {
  verifySignature(request, trustedKeys, now);
  if (request.purpose !== reservationPurpose || request.waitUntil !== undefined)
    throw new Error("expected this publisher's draft reservation");
  return request;
}

export function verifyHandoff(request, trustedKeys, now = new Date(), recovery = false) {
  verifySignature(request, trustedKeys, now);
  if (recovery && request.purpose === recoveredPurpose && request.waitUntil === undefined)
    return request;
  assertWindow(request, now, recovery);
  return request;
}

function verifySignature(request, trustedKeys, now) {
  const verified = verifyPortableReleaseTrust(request, { trustedKeys, now });
  if (!verified.ok)
    throw new Error("invalid portable handoff signing evidence: " + verified.reason);
}

function assertWindow(request, now, recovery) {
  const { signedAt, expiresAt } = request.releaseTrust;
  const start = Date.parse(signedAt);
  if (
    request.purpose !== purpose ||
    start > now.valueOf() ||
    !Number.isSafeInteger(request.attempt) ||
    request.attempt < 1 ||
    Date.parse(expiresAt) !== start + retentionMs ||
    Date.parse(request.waitUntil) !== start + PORTABLE_WAIT_MS ||
    (!recovery && now.valueOf() >= Date.parse(request.waitUntil))
  )
    throw new Error("invalid portable handoff purpose or time");
}

export function requirePredecessor(latest, tag) {
  const prior = latest?.tag_name;
  const source = parseStableVersion(prior);
  const target = parseStableVersion(tag);
  if (
    !source ||
    !target ||
    !prior.startsWith("v") ||
    !Number.isSafeInteger(latest.id) ||
    latest.id < 1 ||
    compareStableVersions(source, target) >= 0
  )
    throw new Error("expected the previous complete GitHub Latest before npm publication");
  return { tag: prior, id: latest.id };
}
