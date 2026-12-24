import { randomBytes } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { installedBin } from "./installed-desktop.mjs";
import { assertOwners, check } from "./proof.mjs";

export const PRESSURE = {
  KEIKO_LOG_RETENTION_BYTES: "196608",
  KEIKO_LOG_SEGMENT_BYTES: "32768",
};

// Exercise the selected release's writer, including its publication reserve. The
// backing store is the disposable one currently serving this browser.
export async function incidentStore(artifact, stateDir) {
  const pkg = resolve(
    dirname(installedBin(artifact)),
    "..",
    "..",
    "node_modules",
    "@oscharko-dev",
    "keiko-activity-log",
    "dist",
  );
  const owner = await import(pathToFileURL(join(pkg, "index.js")).href);
  const { classifyLine } = await import(pathToFileURL(join(pkg, "reader", "index.js")).href);
  const claims = await import(pathToFileURL(join(pkg, "support-incident-store.js")).href);
  const { capacity, retentionBytes } = owner.supportIncidentRetentionPolicy(stateDir);
  check(
    retentionBytes === Number(PRESSURE.KEIKO_LOG_RETENTION_BYTES) && capacity > 2 && capacity < 100,
    "desktop-retention-policy",
  );
  claims.ensureSupportIncidentDirectory(stateDir);
  const records = () => owner.listSupportIncidents(stateDir, { readOnly: true });
  const live = new Set();
  const read = (slot) => {
    const claim = claims.readSupportIncidentSlotClaim(stateDir, slot);
    if (!claim || !live.has(claim.incidentId)) return claim?.incidentId;
    check(
      Date.now() - claim.claimedAtMs < owner.SUPPORT_INCIDENT_IN_FLIGHT_GRACE_MS,
      "desktop-reservation-expired",
    );
    return claim.incidentId;
  };
  const reserve = (slot) => {
    const id = randomBytes(16).toString("hex");
    check(claims.claimSupportIncidentSlot(stateDir, slot, id), "desktop-claim-denied");
    live.add(id);
    return id;
  };
  return {
    classifyLine,
    capacity,
    records,
    read,
    reserve,
    close: owner.closeFileServerLogSinks,
    complete: (id) => owner.dismissSupportIncident(stateDir, id),
    release: (slot, id) => claims.releaseSupportIncidentSlot(stateDir, slot, id),
    publish: () => owner.recordUserReportedIncident(stateDir),
  };
}

export function fillQuota(store) {
  // Populate the durable pool before starting the grace period of the live writer.
  const completed = [];
  function publish() {
    const incident = store.publish();
    check(incident.status === "created", "desktop-incident-publication");
    completed.push(incident.incidentId);
  }
  while (completed.length < store.capacity - 1) publish();
  const slot = Array.from({ length: store.capacity + 1 }, (_, i) => i).find(
    (index) => !store.read(index),
  );
  check(slot !== undefined, "desktop-live-reservation");
  const held = store.reserve(slot);
  publish();
  publish();
  const survivors = store.records();
  check(
    survivors.length === store.capacity - 1 &&
      completed.some((id) => !survivors.some((item) => item.incidentId === id)),
    "desktop-missed-rollover",
  );
  assertOwners([held], [store.read(slot)]);
  return { slot, held };
}

// Once completed records have rolled over, reserve every released slot with the
// same exclusive claim API used during publication. Even the spare is in flight.
export function holdAll(store, { slot, held }) {
  for (const incident of store.records()) store.complete(incident.incidentId);
  check(store.records().length === 0, "desktop-pending-records");
  const owners = Array.from({ length: store.capacity + 1 }, (_, index) =>
    index === slot ? held : store.reserve(index),
  );
  const read = () => owners.map((_, index) => store.read(index));
  // A claim stays in flight for one minute only. Call this while no exporter is choosing a slot.
  const renew = () => {
    for (const [index, id] of owners.entries()) {
      store.release(index, id);
      owners[index] = store.reserve(index);
    }
  };
  assertOwners(owners, read());
  const publication = store.publish();
  check(
    publication.status === "rejected" && publication.reason === "quota-exhausted",
    "desktop-quota-not-full",
  );
  return { owners, read, renew };
}
