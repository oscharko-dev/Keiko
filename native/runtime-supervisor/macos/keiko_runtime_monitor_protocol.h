#ifndef KEIKO_RUNTIME_MONITOR_PROTOCOL_H
#define KEIKO_RUNTIME_MONITOR_PROTOCOL_H

#include <stdint.h>
#include <stddef.h>
#include <unistd.h>

#include "keiko_runtime_protocol.h"

#define KEIKO_MONITOR_SOCKET "/var/run/com.oscharko.keiko.runtime-monitor.sock"
#define KEIKO_MONITOR_VERSION 1u
#define KEIKO_RECOVERY_HANDLE_BYTES KRP_RECOVERY_HANDLE_BYTES

enum keiko_monitor_command {
  KEIKO_MONITOR_PING = 1,
  KEIKO_MONITOR_ARM = 2,
  KEIKO_MONITOR_STOP = 3,
  KEIKO_MONITOR_RECONCILE = 4,
  KEIKO_MONITOR_PING_BOUNDED = 5,
  KEIKO_MONITOR_ARM_BOUNDED = 6,
  KEIKO_MONITOR_ARM_QUALIFY_MEMORY = 7,
  KEIKO_MONITOR_ARM_QUALIFY_PROCESSES = 8
};

enum keiko_monitor_response {
  KEIKO_MONITOR_ACTIVE = 1,
  KEIKO_MONITOR_ARMED = 2,
  KEIKO_MONITOR_ROOT_OBSERVED = 3,
  KEIKO_MONITOR_ZERO_LIVE = 4,
  KEIKO_MONITOR_ERROR = 5,
  KEIKO_MONITOR_NEEDS_FULL_DISK_ACCESS = 6,
  KEIKO_MONITOR_STARTING = 7,
  KEIKO_MONITOR_FAILED = 8,
  // Compatibility, deliberately without a KEIKO_MONITOR_VERSION bump (review finding on #3159):
  // an older supervisor paired with a newer daemon receives 9 on one narrow path and does not
  // recognise it. Its reconcile() already routes every unrecognised reply into ERROR_TREE_OBSERVE,
  // so it fails closed and reports an observation error instead of misreading the tree as reaped.
  // Bumping the version instead would make the daemon reject EVERY v1 supervisor outright — a hard
  // break for the mixed-install case, to avoid a soft, fail-closed degradation in it.
  //
  // KEIKO-0433: RECONCILE against a handle that IS known but already owned by a live connection
  // used to answer KEIKO_MONITOR_ZERO_LIVE — the same code as "no such session". Those demand
  // distinct refusals: one means the tree is already supervised and the caller should back off;
  // an unknown handle supplies no empty-tree proof and receives KEIKO_MONITOR_ERROR. Appended,
  // never renumbered: the wire protocol is
  // shared with already-built binaries, so reassigning an existing value would be breaking.
  KEIKO_MONITOR_ALREADY_ACTIVE = 9,
  KEIKO_MONITOR_BOUNDED_ARMED = 10,
  KEIKO_MONITOR_ZERO_LIVE_MEMORY_BOUND = 11,
  KEIKO_MONITOR_ZERO_LIVE_PROCESS_BOUND = 12,
  KEIKO_MONITOR_ZERO_LIVE_RESOURCE_UNAVAILABLE = 13
};

enum keiko_runtime_resource_reason {
  KEIKO_RESOURCE_NONE = 0,
  KEIKO_RESOURCE_MEMORY_BOUND = 1,
  KEIKO_RESOURCE_PROCESS_BOUND = 2,
  KEIKO_RESOURCE_OBSERVATION_UNAVAILABLE = 3
};

struct keiko_monitor_request {
  unsigned char magic[4];
  uint16_t version;
  uint16_t command;
  char recovery_handle[KEIKO_RECOVERY_HANDLE_BYTES];
  uint32_t supervisor_pid;
};

struct keiko_monitor_reply {
  unsigned char magic[4];
  uint16_t version;
  uint16_t kind;
  uint32_t live_processes;
};

#endif
