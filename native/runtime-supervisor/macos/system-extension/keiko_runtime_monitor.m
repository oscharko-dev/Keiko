#import <EndpointSecurity/EndpointSecurity.h>
#import <Security/Security.h>

#include "../keiko_runtime_monitor_protocol.h"

#include <bsm/libbsm.h>
#include <errno.h>
#include <fcntl.h>
#include <libproc.h>
#include <mach/mach.h>
#include <os/log.h>
#include <pthread.h>
#include <poll.h>
#include <signal.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <sys/proc_info.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/sysctl.h>
#include <sys/un.h>
#include <time.h>
#include <unistd.h>

#define KEIKO_MAX_SESSIONS 16u
#define KEIKO_MAX_PROCESSES 4096u
#define KEIKO_RESOURCE_MAX_PROCESSES 1024u
#define KEIKO_QUALIFICATION_RSS_BYTES (UINT64_C(100) * 1024u * 1024u)
// KEIKO-0283: deadline for a newly accepted peer to deliver its handshake frame, after which the
// connection is dropped and its slot released. Generous next to the client's own 1s connect
// timeout, so only a peer that never writes at all is caught.
#define KEIKO_HANDSHAKE_TIMEOUT_SECONDS 5
#define KEIKO_MAX_CONNECTIONS 32u

struct monitor_session {
  int active;
  int descriptor;
  uid_t uid;
  pid_t supervisor_pid;
  audit_token_t supervisor_token;
  char recovery_handle[KEIKO_RECOVERY_HANDLE_BYTES];
  audit_token_t processes[KEIKO_MAX_PROCESSES];
  size_t process_count;
  uint64_t resource_generation;
  uint64_t resident_limit_bytes;
  size_t process_limit;
  enum keiko_runtime_resource_reason resource_reason;
  int stopping;
  int root_observed;
  int supervisor_exited;
  int observation_failed;
  int stale_signal_observed;
};

static struct monitor_session sessions[KEIKO_MAX_SESSIONS];
static pthread_mutex_t sessions_lock = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t endpoint_state_lock = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t connection_lock = PTHREAD_MUTEX_INITIALIZER;
static es_client_t *endpoint_client;
static size_t connection_count;
// Protected by sessions_lock; sequence failure is irreversible for this monitor instance.
static uint64_t last_event_sequence;
static int event_sequence_initialized;
static int event_stream_failed;
static uint64_t resource_generation;
static uint64_t host_resident_limit_bytes;
static int resource_sampler_ready;

enum endpoint_state {
  ENDPOINT_STATE_STARTING = 1,
  ENDPOINT_STATE_NEEDS_FULL_DISK_ACCESS = 2,
  ENDPOINT_STATE_ACTIVE = 3,
  ENDPOINT_STATE_FAILED = 4
};

static enum endpoint_state endpoint_state = ENDPOINT_STATE_STARTING;

_Static_assert(sizeof(struct keiko_monitor_request) == 44, "monitor request layout");
_Static_assert(sizeof(struct keiko_monitor_reply) == 12, "monitor reply layout");

static void kill_session_processes(struct monitor_session *session);

static int tree_observation_complete(const struct monitor_session *session) {
  return event_sequence_initialized && !event_stream_failed && !session->observation_failed &&
         (session->root_observed || session->supervisor_exited);
}

static uint16_t zero_live_reply(enum keiko_runtime_resource_reason reason) {
  switch (reason) {
    case KEIKO_RESOURCE_MEMORY_BOUND: return KEIKO_MONITOR_ZERO_LIVE_MEMORY_BOUND;
    case KEIKO_RESOURCE_PROCESS_BOUND: return KEIKO_MONITOR_ZERO_LIVE_PROCESS_BOUND;
    case KEIKO_RESOURCE_OBSERVATION_UNAVAILABLE: return KEIKO_MONITOR_ZERO_LIVE_RESOURCE_UNAVAILABLE;
    case KEIKO_RESOURCE_NONE: return KEIKO_MONITOR_ZERO_LIVE;
  }
  return KEIKO_MONITOR_ERROR;
}

static int reply_to(struct monitor_session *session, uint16_t kind) {
  struct keiko_monitor_reply reply;
  ssize_t sent;
  if (session->descriptor < 0) return 0;
  if (kind == KEIKO_MONITOR_ZERO_LIVE)
    kind = tree_observation_complete(session) ? zero_live_reply(session->resource_reason)
                                              : KEIKO_MONITOR_ERROR;
  memset(&reply, 0, sizeof(reply));
  memcpy(reply.magic, "KES1", 4);
  reply.version = KEIKO_MONITOR_VERSION;
  reply.kind = kind;
  reply.live_processes = (uint32_t)session->process_count;
  sent = send(session->descriptor, &reply, sizeof(reply), MSG_DONTWAIT);
  if (sent == (ssize_t)sizeof(reply)) return 1;
  session->stopping = 1;
  kill_session_processes(session);
  (void)shutdown(session->descriptor, SHUT_RDWR);
  return 0;
}

// KEIKO-0419: this daemon emitted no diagnostic output of any kind, so an Endpoint Security
// client that failed to start, a Full-Disk-Access refusal, and a governance kill-switch fan-out
// were all equally invisible — the operator saw only that the runtime "was not active". os_log is
// the unified-logging mechanism for a System Extension; `log show --predicate 'subsystem ==
// "com.oscharko.keiko.runtime-monitor"'` is the read side.
//
// Redaction (AGENTS.md §7, evidence is body-free): pids, counts, states and error codes only.
// Never a process command line, argv, environment or file content. Event callbacks log only the
// first irreversible observation failure, never routine fork/exec/exit traffic. Decision points only.
static os_log_t keiko_monitor_log_handle;

static void keiko_monitor_log_init(void) {
  keiko_monitor_log_handle = os_log_create("com.oscharko.keiko.runtime-monitor", "daemon");
}

static os_log_t keiko_monitor_log(void) {
  static pthread_once_t once = PTHREAD_ONCE_INIT;
  pthread_once(&once, keiko_monitor_log_init);
  return keiko_monitor_log_handle;
}

static const char *endpoint_state_name(enum endpoint_state state) {
  switch (state) {
    case ENDPOINT_STATE_STARTING:
      return "starting";
    case ENDPOINT_STATE_ACTIVE:
      return "active";
    case ENDPOINT_STATE_NEEDS_FULL_DISK_ACCESS:
      return "needs-full-disk-access";
    case ENDPOINT_STATE_FAILED:
      return "failed";
    default:
      return "unknown";
  }
}

static void set_endpoint_state(enum endpoint_state state) {
  pthread_mutex_lock(&endpoint_state_lock);
  endpoint_state = state;
  pthread_mutex_unlock(&endpoint_state_lock);
  os_log(keiko_monitor_log(), "endpoint state -> %{public}s", endpoint_state_name(state));
}

enum endpoint_sequence_failure {
  ENDPOINT_SEQUENCE_UNAVAILABLE = 1,
  ENDPOINT_SEQUENCE_DISCONTINUOUS = 2
};

static void invalidate_event_stream(enum endpoint_sequence_failure reason, uint32_t version,
                                    uint64_t observed) {
  size_t index;
  if (event_stream_failed) return;
  event_stream_failed = 1;
  os_log_error(keiko_monitor_log(),
               "endpoint sequence integrity lost: reason=%{public}u, version=%{public}u, "
               "last=%{public}llu, observed=%{public}llu",
               (unsigned)reason, version, (unsigned long long)last_event_sequence,
               (unsigned long long)observed);
  set_endpoint_state(ENDPOINT_STATE_FAILED);
  for (index = 0; index < KEIKO_MAX_SESSIONS; ++index) {
    if (sessions[index].active) (void)reply_to(&sessions[index], KEIKO_MONITOR_ERROR);
  }
}

static void record_endpoint_sequence(const es_message_t *message) {
  if (event_stream_failed) return;
  // The SDK makes global_seq_num available only from message version four.
  if (message->version < 4) {
    invalidate_event_stream(ENDPOINT_SEQUENCE_UNAVAILABLE, message->version, 0);
    return;
  }
  if (event_sequence_initialized &&
      (last_event_sequence == UINT64_MAX || message->global_seq_num != last_event_sequence + 1)) {
    invalidate_event_stream(ENDPOINT_SEQUENCE_DISCONTINUOUS, message->version,
                            message->global_seq_num);
    return;
  }
  last_event_sequence = message->global_seq_num;
  event_sequence_initialized = 1;
}

static enum endpoint_state current_endpoint_state(void) {
  enum endpoint_state state;
  pthread_mutex_lock(&endpoint_state_lock);
  state = endpoint_state;
  pthread_mutex_unlock(&endpoint_state_lock);
  return state;
}

static uint16_t endpoint_status_reply(void) {
  switch (current_endpoint_state()) {
    case ENDPOINT_STATE_ACTIVE:
      return KEIKO_MONITOR_ACTIVE;
    case ENDPOINT_STATE_NEEDS_FULL_DISK_ACCESS:
      return KEIKO_MONITOR_NEEDS_FULL_DISK_ACCESS;
    case ENDPOINT_STATE_STARTING:
      return KEIKO_MONITOR_STARTING;
    case ENDPOINT_STATE_FAILED:
      return KEIKO_MONITOR_FAILED;
  }
  return KEIKO_MONITOR_FAILED;
}

static int handle_valid(const char handle[KEIKO_RECOVERY_HANDLE_BYTES]) {
  size_t index;
  for (index = 0; index < KEIKO_RECOVERY_HANDLE_BYTES; ++index) {
    char value = handle[index];
    if (!((value >= '0' && value <= '9') || (value >= 'a' && value <= 'f'))) return 0;
  }
  return 1;
}

static int session_contains(const struct monitor_session *session, pid_t pid) {
  size_t index;
  for (index = 0; index < session->process_count; ++index)
    if (audit_token_to_pid(session->processes[index]) == pid) return 1;
  return 0;
}

static int same_process(audit_token_t left, audit_token_t right) {
  return audit_token_to_pid(left) == audit_token_to_pid(right) &&
         audit_token_to_pidversion(left) == audit_token_to_pidversion(right);
}

static size_t session_process_index(const struct monitor_session *session, audit_token_t token) {
  size_t index;
  for (index = 0; index < session->process_count; ++index)
    if (same_process(session->processes[index], token)) return index;
  return SIZE_MAX;
}

static int signal_process(audit_token_t token) {
  // This libproc SPI validates pidversion and signals one kernel-held process reference.
  // Its return value is errno directly. ESRCH is not an observed exit: exec also changes version.
  return proc_signal_with_audittoken(&token, SIGKILL);
}

static void signal_session_process(struct monitor_session *session, audit_token_t token) {
  int result = signal_process(token);
  if (result == ESRCH) {
    if (!session->stale_signal_observed) {
      session->stale_signal_observed = 1;
      os_log(keiko_monitor_log(),
             "session token-bound signal awaits lifecycle: processes=%{public}zu",
             session->process_count);
    }
    return;
  }
  if (result == 0 || session->observation_failed) return;
  session->observation_failed = 1;
  os_log_error(keiko_monitor_log(),
               "session token-bound signal refused: result=%{public}d, processes=%{public}zu",
               result, session->process_count);
}

static void signal_session_members(struct monitor_session *session) {
  size_t index;
  for (index = 0; index < session->process_count; ++index)
    signal_session_process(session, session->processes[index]);
}

static void kill_session_processes(struct monitor_session *session) {
  // KEIKO-1005: a SIGKILL fan-out is a security-relevant decision. Log the session's
  // supervisor_pid and the process count so an operator can reconstruct which supervisor
  // triggered the kill, without leaking the actual pids of the supervised runtimes.
  os_log(keiko_monitor_log(),
         "kill_session_processes: SIGKILL fan-out for supervisor_pid=%{public}d, processes=%{public}zu",
         (int)session->supervisor_pid, session->process_count);
  signal_session_members(session);
}

/* XNU's extended proc_info validates p_idversion on the kernel-held reference before TASKINFO. */
extern int __proc_info_extended_id(int32_t, int32_t, uint32_t, uint32_t, uint64_t, uint64_t,
                                  uint64_t, int32_t) __attribute__((weak_import));
#define PROC_INFO_PIDINFO_CALL 2
#define PROC_INFO_COMPARE_IDVERSION 1u

static int token_resident_bytes(audit_token_t token, uint64_t *resident_bytes) {
  struct proc_taskinfo info;
  int result = __proc_info_extended_id(
      PROC_INFO_PIDINFO_CALL, audit_token_to_pid(token), PROC_PIDTASKINFO,
      PROC_INFO_COMPARE_IDVERSION, (uint64_t)audit_token_to_pidversion(token), 0,
      (uint64_t)(uintptr_t)&info, (int32_t)sizeof(info));
  if (result != (int)sizeof(info)) return result == -1 && errno == ESRCH ? ESRCH : EIO;
  *resident_bytes = info.pti_resident_size;
  return 0;
}

static int prepare_resource_sampler(void) {
  uint64_t host_memory = 0, resident_bytes = 0;
  size_t size = sizeof(host_memory);
  audit_token_t own_token;
  mach_msg_type_number_t count = TASK_AUDIT_TOKEN_COUNT;
  if (__proc_info_extended_id == NULL ||
      task_info(mach_task_self(), TASK_AUDIT_TOKEN, (task_info_t)&own_token, &count) != KERN_SUCCESS ||
      count != TASK_AUDIT_TOKEN_COUNT || token_resident_bytes(own_token, &resident_bytes) != 0 ||
      resident_bytes == 0 || sysctlbyname("hw.memsize", &host_memory, &size, NULL, 0) != 0 ||
      size != sizeof(host_memory) || host_memory < 4)
    return 0;
  /* Verify that this kernel actually rejects a mismatched process token. */
  own_token.val[7] ^= 1u;
  if (token_resident_bytes(own_token, &resident_bytes) != ESRCH) return 0;
  host_resident_limit_bytes = host_memory / 4;
  return 1;
}

struct resource_snapshot {
  uint64_t generation;
  uint64_t resident_limit_bytes;
  size_t process_limit;
  size_t count;
  audit_token_t members[KEIKO_MAX_PROCESSES];
};

static int copy_resource_snapshot(size_t index, struct resource_snapshot *snapshot) {
  pthread_mutex_lock(&sessions_lock);
  const struct monitor_session *session = &sessions[index];
  int available = session->active && !session->stopping && !session->observation_failed &&
                  !event_stream_failed && session->resource_generation != 0 &&
                  session->process_count != 0;
  if (available) {
    snapshot->generation = session->resource_generation;
    snapshot->resident_limit_bytes = session->resident_limit_bytes;
    snapshot->process_limit = session->process_limit;
    snapshot->count = session->process_count;
    memcpy(snapshot->members, session->processes, snapshot->count * sizeof(snapshot->members[0]));
  }
  pthread_mutex_unlock(&sessions_lock);
  return available;
}

static enum keiko_runtime_resource_reason observe_resources(const struct resource_snapshot *sample) {
  uint64_t resident_bytes = 0;
  size_t live_processes = 0;
  for (size_t index = 0; index < sample->count; ++index) {
    uint64_t bytes = 0;
    int observed = token_resident_bytes(sample->members[index], &bytes);
    // Exit and exec can make an event token stale. The endpoint stream owns membership updates.
    if (observed == ESRCH) continue;
    if (observed != 0) return KEIKO_RESOURCE_OBSERVATION_UNAVAILABLE;
    if (++live_processes > sample->process_limit) return KEIKO_RESOURCE_PROCESS_BOUND;
    if (bytes > sample->resident_limit_bytes - resident_bytes) return KEIKO_RESOURCE_MEMORY_BOUND;
    resident_bytes += bytes;
  }
  return KEIKO_RESOURCE_NONE;
}

static void stop_resource_session(size_t index, uint64_t generation,
                                  enum keiko_runtime_resource_reason reason) {
  pthread_mutex_lock(&sessions_lock);
  struct monitor_session *session = &sessions[index];
  if (session->active && session->resource_generation == generation && !session->stopping &&
      !session->observation_failed && !event_stream_failed && session->process_count != 0) {
    session->resource_reason = reason;
    session->stopping = 1;
    os_log(keiko_monitor_log(), "session resource bound reached: reason=%{public}u", (unsigned)reason);
    // Only the endpoint stream's existing zero-live proof can finish this stop.
    signal_session_members(session);
    if (session->observation_failed) (void)reply_to(session, KEIKO_MONITOR_ERROR);
  }
  pthread_mutex_unlock(&sessions_lock);
}

static void *sample_runtime_resources(void *opaque) {
  (void)opaque;
  struct resource_snapshot snapshot;
  for (;;) {
    struct timespec interval = {.tv_sec = 1, .tv_nsec = 0};
    while (nanosleep(&interval, &interval) != 0 && errno == EINTR) {}
    for (size_t index = 0; index < KEIKO_MAX_SESSIONS; ++index) {
      if (!copy_resource_snapshot(index, &snapshot)) continue;
      enum keiko_runtime_resource_reason reason = observe_resources(&snapshot);
      if (reason != KEIKO_RESOURCE_NONE) stop_resource_session(index, snapshot.generation, reason);
    }
  }
}

static int reserve_connection(void) {
  int reserved = 0;
  pthread_mutex_lock(&connection_lock);
  if (connection_count < KEIKO_MAX_CONNECTIONS) {
    connection_count += 1;
    reserved = 1;
  }
  pthread_mutex_unlock(&connection_lock);
  return reserved;
}

static void release_connection(void *opaque) {
  int descriptor = *(int *)opaque;
  close(descriptor);
  free(opaque);
  pthread_mutex_lock(&connection_lock);
  connection_count -= 1;
  pthread_mutex_unlock(&connection_lock);
}

static void session_add(struct monitor_session *session, audit_token_t token) {
  if (session_process_index(session, token) != SIZE_MAX) return;
  if (session->process_count >= KEIKO_MAX_PROCESSES ||
      session_contains(session, audit_token_to_pid(token))) {
    os_log_error(keiko_monitor_log(),
                 "session process inventory refused: processes=%{public}zu, limit=%{public}u",
                 session->process_count, KEIKO_MAX_PROCESSES);
    session->stopping = 1;
    session->observation_failed = 1;
    signal_session_process(session, token);
    kill_session_processes(session);
    reply_to(session, KEIKO_MONITOR_ERROR);
    return;
  }
  session->processes[session->process_count++] = token;
  if (session->stopping) {
    signal_session_process(session, token);
    if (session->observation_failed) reply_to(session, KEIKO_MONITOR_ERROR);
  }
}

static void complete_session_if_empty(struct monitor_session *session) {
  if (session->process_count != 0) return;
  if (session->descriptor >= 0 && tree_observation_complete(session)) {
    reply_to(session, KEIKO_MONITOR_ZERO_LIVE);
  } else if (session->descriptor >= 0 && session->observation_failed) {
    reply_to(session, KEIKO_MONITOR_ERROR);
  } else if (session->descriptor < 0 && session->supervisor_exited &&
             tree_observation_complete(session)) {
    memset(session, 0, sizeof(*session));
  }
}

static void session_remove(struct monitor_session *session, audit_token_t token) {
  size_t index = session_process_index(session, token);
  if (index == SIZE_MAX) return;
  session->processes[index] = session->processes[session->process_count - 1];
  session->process_count -= 1;
  complete_session_if_empty(session);
}

static struct monitor_session *session_for_process(audit_token_t token) {
  size_t index;
  for (index = 0; index < KEIKO_MAX_SESSIONS; ++index) {
    struct monitor_session *session = &sessions[index];
    if (session->active &&
        ((!session->supervisor_exited && same_process(session->supervisor_token, token)) ||
         session_process_index(session, token) != SIZE_MAX))
      return session;
  }
  return NULL;
}

static struct monitor_session *session_for_handle(
    const char handle[KEIKO_RECOVERY_HANDLE_BYTES]) {
  size_t index;
  for (index = 0; index < KEIKO_MAX_SESSIONS; ++index) {
    struct monitor_session *session = &sessions[index];
    if (session->active &&
        memcmp(session->recovery_handle, handle, KEIKO_RECOVERY_HANDLE_BYTES) == 0)
      return session;
  }
  return NULL;
}

static void stop_session(struct monitor_session *session) {
  pthread_mutex_lock(&sessions_lock);
  session->stopping = 1;
  os_log(keiko_monitor_log(), "stop_session: token-bound SIGKILL fan-out to %{public}zu process(es)",
         session->process_count);
  kill_session_processes(session);
  if (session->observation_failed && session->descriptor >= 0)
    reply_to(session, KEIKO_MONITOR_ERROR);
  else
    complete_session_if_empty(session);
  pthread_mutex_unlock(&sessions_lock);
}

static void observe_session_exec(struct monitor_session *session, audit_token_t process,
                                 audit_token_t target) {
  if (audit_token_to_pid(target) != audit_token_to_pid(process)) {
    if (!session->observation_failed)
      os_log_error(keiko_monitor_log(), "session exec identity refused: processes=%{public}zu",
                   session->process_count);
    session->observation_failed = 1;
    session->stopping = 1;
    kill_session_processes(session);
    reply_to(session, KEIKO_MONITOR_ERROR);
  } else if (same_process(process, session->supervisor_token)) {
    session->supervisor_token = target;
  } else {
    size_t index = session_process_index(session, process);
    session->processes[index] = target;
    if (session->stopping) {
      signal_session_process(session, target);
      if (session->observation_failed) reply_to(session, KEIKO_MONITOR_ERROR);
    }
  }
}

static void endpoint_event(es_client_t *client, const es_message_t *message) {
  audit_token_t process = message->process->audit_token;
  pthread_mutex_lock(&sessions_lock);
  record_endpoint_sequence(message);
  if (message->event_type == ES_EVENT_TYPE_NOTIFY_FORK) {
    struct monitor_session *session = session_for_process(process);
    if (session != NULL) {
      session_add(session, message->event.fork.child->audit_token);
      if (same_process(process, session->supervisor_token) && !session->root_observed) {
        session->root_observed = 1;
        reply_to(session, KEIKO_MONITOR_ROOT_OBSERVED);
      }
    }
  } else if (message->event_type == ES_EVENT_TYPE_NOTIFY_EXEC) {
    struct monitor_session *session = session_for_process(process);
    if (session != NULL)
      observe_session_exec(session, process, message->event.exec.target->audit_token);
  } else if (message->event_type == ES_EVENT_TYPE_NOTIFY_EXIT) {
    struct monitor_session *session = session_for_process(process);
    if (session != NULL) {
      if (same_process(process, session->supervisor_token)) {
        session->supervisor_exited = 1;
        complete_session_if_empty(session);
      } else {
        session_remove(session, process);
      }
    }
  } else if (message->event_type == ES_EVENT_TYPE_AUTH_EXEC) {
    struct monitor_session *session = session_for_process(process);
    es_auth_result_t result =
        session != NULL && session->stopping ? ES_AUTH_RESULT_DENY : ES_AUTH_RESULT_ALLOW;
    (void)es_respond_auth_result(client, message, result, false);
  }
  pthread_mutex_unlock(&sessions_lock);
}

static CFStringRef team_identifier_for_code(SecCodeRef code) {
  CFDictionaryRef information = NULL;
  CFStringRef team = NULL;
  if (SecCodeCopySigningInformation(code, kSecCSSigningInformation, &information) == errSecSuccess) {
    CFTypeRef value = CFDictionaryGetValue(information, kSecCodeInfoTeamIdentifier);
    if (value != NULL && CFGetTypeID(value) == CFStringGetTypeID()) {
      team = (CFStringRef)CFRetain(value);
    }
    CFRelease(information);
  }
  return team;
}

static int same_team_process(audit_token_t token) {
  SecCodeRef self = NULL, guest = NULL;
  CFStringRef self_team = NULL, guest_team = NULL;
  CFDataRef process = CFDataCreate(NULL, (const UInt8 *)&token, sizeof(token));
  if (process == NULL) return 0;
  const void *keys[] = {kSecGuestAttributeAudit};
  const void *values[] = {process};
  CFDictionaryRef attributes =
      CFDictionaryCreate(NULL, keys, values, 1, &kCFTypeDictionaryKeyCallBacks,
                         &kCFTypeDictionaryValueCallBacks);
  if (attributes == NULL) {
    CFRelease(process);
    return 0;
  }
  int matches = 0;
  if (SecCodeCopySelf(kSecCSDefaultFlags, &self) == errSecSuccess &&
      SecCodeCopyGuestWithAttributes(NULL, attributes, kSecCSDefaultFlags, &guest) ==
          errSecSuccess &&
      SecCodeCheckValidity(guest, kSecCSStrictValidate, NULL) == errSecSuccess) {
    self_team = team_identifier_for_code(self);
    guest_team = team_identifier_for_code(guest);
    matches = self_team != NULL && guest_team != NULL &&
              CFEqual(self_team, guest_team);
  }
  if (guest_team != NULL) CFRelease(guest_team);
  if (self_team != NULL) CFRelease(self_team);
  if (guest != NULL) CFRelease(guest);
  if (self != NULL) CFRelease(self);
  CFRelease(attributes);
  CFRelease(process);
  return matches;
}

static pid_t peer_pid(int descriptor) {
  pid_t pid = 0;
  socklen_t length = sizeof(pid);
  return getsockopt(descriptor, SOL_LOCAL, LOCAL_PEERPID, &pid, &length) == 0 ? pid : 0;
}

// LOCAL_PEERTOKEN identifies the PID currently attributed to the socket, not its original writer.
// Code verification and session allocation must nevertheless use one exact captured generation.
static int peer_audit_token(int descriptor, pid_t pid, uid_t uid, audit_token_t *token) {
  socklen_t length = sizeof(*token);
  return getsockopt(descriptor, SOL_LOCAL, LOCAL_PEERTOKEN, token, &length) == 0 &&
         length == sizeof(*token) && audit_token_to_pid(*token) == pid &&
         audit_token_to_euid(*token) == uid;
}

static int bounded_arm(uint16_t command) {
  return command == KEIKO_MONITOR_ARM_BOUNDED || command == KEIKO_MONITOR_ARM_QUALIFY_MEMORY ||
         command == KEIKO_MONITOR_ARM_QUALIFY_PROCESSES;
}

static void assign_resource_limits(struct monitor_session *session, uint16_t command) {
  session->resource_generation = ++resource_generation;
  session->resident_limit_bytes = host_resident_limit_bytes;
  session->process_limit = KEIKO_RESOURCE_MAX_PROCESSES;
  /* Exact-artifact qualification can only choose one of two tighter bounds. */
  if (command == KEIKO_MONITOR_ARM_QUALIFY_MEMORY &&
      session->resident_limit_bytes > KEIKO_QUALIFICATION_RSS_BYTES)
    session->resident_limit_bytes = KEIKO_QUALIFICATION_RSS_BYTES;
  if (command == KEIKO_MONITOR_ARM_QUALIFY_PROCESSES) session->process_limit = 1;
}

static struct monitor_session *allocate_session(int descriptor, uid_t uid,
                                                const struct keiko_monitor_request *request,
                                                audit_token_t supervisor_token) {
  size_t index;
  if (!event_sequence_initialized || event_stream_failed) return NULL;
  if (bounded_arm(request->command) && (!resource_sampler_ready || resource_generation == UINT64_MAX))
    return NULL;
  if (session_for_handle(request->recovery_handle) != NULL) return NULL;
  if (audit_token_to_pid(supervisor_token) != (pid_t)request->supervisor_pid ||
      audit_token_to_euid(supervisor_token) != uid)
    return NULL;
  // KEIKO-0771: also refuse the ARM when another active session already owns the same
  // supervisor_pid. session_for_pid used to answer against the FIRST match it found and could
  // therefore misattribute a fork to the wrong session after an OS pid-number reuse. Fail the
  // arm here (caller turns NULL into KEIKO_MONITOR_ERROR) instead of silently letting a second
  // session claim a pid another active session already owns.
  for (index = 0; index < KEIKO_MAX_SESSIONS; ++index) {
    const struct monitor_session *existing = &sessions[index];
    if (existing->active &&
        (existing->supervisor_pid == (pid_t)request->supervisor_pid ||
         session_contains(existing, (pid_t)request->supervisor_pid))) {
      return NULL;
    }
  }
  // Conservative numeric collision refusal also covers a post-exec token whose notification is
  // pending. This does not authorize numeric signaling or implement update-generation transfer.
  for (index = 0; index < KEIKO_MAX_SESSIONS; ++index) {
    struct monitor_session *session = &sessions[index];
    if (session->active) continue;
    memset(session, 0, sizeof(*session));
    session->active = 1;
    session->descriptor = descriptor;
    session->uid = uid;
    session->supervisor_pid = (pid_t)request->supervisor_pid;
    session->supervisor_token = supervisor_token;
    memcpy(session->recovery_handle, request->recovery_handle, KEIKO_RECOVERY_HANDLE_BYTES);
    if (bounded_arm(request->command)) assign_resource_limits(session, request->command);
    return session;
  }
  return NULL;
}

static void close_session(struct monitor_session *session) {
  stop_session(session);
  pthread_mutex_lock(&sessions_lock);
  session->descriptor = -1;
  // EOF is not a queue barrier: the first fork notification may still be pending.
  complete_session_if_empty(session);
  pthread_mutex_unlock(&sessions_lock);
}

static int request_valid(const struct keiko_monitor_request *request, pid_t peer) {
  return memcmp(request->magic, "KEM1", 4) == 0 &&
         request->version == KEIKO_MONITOR_VERSION &&
         request->supervisor_pid == (uint32_t)peer;
}

// KEIKO-0433: the RECONCILE outcomes a caller must be able to tell apart. RECONCILE_ADOPTED is
// implied by a non-NULL session on the way out; the other two both null the session and would
// otherwise be indistinguishable at the reply site.
enum reconcile_outcome {
  RECONCILE_UNKNOWN_HANDLE = 0,
  RECONCILE_ALREADY_LIVE = 1,
  RECONCILE_ADOPTED = 2
};

static uint16_t reconcile_refusal_reply(enum reconcile_outcome outcome) {
  // Lost or unknown session state cannot establish that its process tree is empty.
  return outcome == RECONCILE_ALREADY_LIVE ? KEIKO_MONITOR_ALREADY_ACTIVE
                                          : KEIKO_MONITOR_ERROR;
}

static uint64_t handshake_now_ms(void) {
  struct timespec now;
  if (clock_gettime(CLOCK_MONOTONIC, &now) != 0 || now.tv_sec < 0 || now.tv_nsec < 0 ||
      now.tv_nsec >= 1000000000 || (uint64_t)now.tv_sec > (UINT64_MAX - 999u) / 1000u)
    return UINT64_MAX;
  return (uint64_t)now.tv_sec * 1000u + (uint64_t)now.tv_nsec / 1000000u;
}

static int read_handshake(int descriptor, struct keiko_monitor_request *request) {
  unsigned char *bytes = (unsigned char *)request;
  size_t offset = 0;
  uint64_t start = handshake_now_ms();
  uint64_t duration = KEIKO_HANDSHAKE_TIMEOUT_SECONDS * UINT64_C(1000);
  if (start > UINT64_MAX - duration) return 0;
  uint64_t deadline = start + duration;
  while (offset < sizeof(*request)) {
    uint64_t now = handshake_now_ms();
    if (now >= deadline) return 0;
    struct pollfd pending = {descriptor, POLLIN | POLLHUP, 0};
    int ready = poll(&pending, 1, (int)(deadline - now));
    if (ready < 0 && errno == EINTR) continue;
    if (ready <= 0 || (pending.revents & (POLLERR | POLLNVAL)) != 0 ||
        (pending.revents & (POLLIN | POLLHUP)) == 0) return 0;
    ssize_t count = recv(descriptor, bytes + offset, sizeof(*request) - offset, MSG_DONTWAIT);
    if (count < 0 && (errno == EINTR || errno == EAGAIN || errno == EWOULDBLOCK)) continue;
    if (count <= 0) return 0;
    offset += (size_t)count;
  }
  return handshake_now_ms() < deadline;
}

static void *serve_client(void *opaque) {
  int descriptor = *(int *)opaque;
  struct keiko_monitor_request request;
  struct monitor_session transient;
  struct monitor_session *session = NULL;
  enum reconcile_outcome reconcile_outcome = RECONCILE_UNKNOWN_HANDLE;
  uid_t uid;
  gid_t gid;
  pid_t peer = peer_pid(descriptor);
  audit_token_t peer_token;
  pthread_cleanup_push(release_connection, opaque);
  memset(&transient, 0, sizeof(transient));
  transient.descriptor = descriptor;
  if (peer <= 0 || getpeereid(descriptor, &uid, &gid) != 0 ||
      !peer_audit_token(descriptor, peer, uid, &peer_token) || !same_team_process(peer_token) ||
      !read_handshake(descriptor, &request) || !request_valid(&request, peer) ||
      !same_team_process(peer_token)) {
    // KEIKO-0419: a rejected connection closed silently, so a same-team check failure, a short
    // read and a malformed frame were all the same non-event. The pid is what the kernel already
    // attributes to the socket; nothing further about the peer is logged.
    os_log_error(keiko_monitor_log(),
                 "rejected client connection from peer pid %{public}d "
                 "(failed peer credentials, team check, framing or version)",
                 (int)peer);
    goto complete;
  }
  // KEIKO-0283: the handshake arrived, so this peer is real. Restore blocking reads before the
  // long-lived loop below — that read is the dead-man's switch for supervisor liveness and a
  // timeout on it would tear down healthy sessions every few seconds.
  {
    struct timeval blocking = {.tv_sec = 0, .tv_usec = 0};
    (void)setsockopt(descriptor, SOL_SOCKET, SO_RCVTIMEO, &blocking, sizeof(blocking));
    (void)setsockopt(descriptor, SOL_SOCKET, SO_SNDTIMEO, &blocking, sizeof(blocking));
  }
  if (request.command == KEIKO_MONITOR_PING) {
    (void)reply_to(&transient, endpoint_status_reply());
    goto complete;
  }
  if (request.command == KEIKO_MONITOR_PING_BOUNDED) {
    (void)reply_to(&transient, resource_sampler_ready ? endpoint_status_reply() : KEIKO_MONITOR_FAILED);
    goto complete;
  }
  if (current_endpoint_state() != ENDPOINT_STATE_ACTIVE) {
    (void)reply_to(&transient, KEIKO_MONITOR_ERROR);
    goto complete;
  }
  if (!handle_valid(request.recovery_handle)) {
    (void)reply_to(&transient, KEIKO_MONITOR_ERROR);
    goto complete;
  }
  pthread_mutex_lock(&sessions_lock);
  if (request.command == KEIKO_MONITOR_ARM || bounded_arm(request.command)) {
    session = allocate_session(descriptor, uid, &request, peer_token);
  } else if (request.command == KEIKO_MONITOR_RECONCILE) {
    session = session_for_handle(request.recovery_handle);
    // KEIKO-0433: the three RECONCILE outcomes were collapsed into session/NULL, so "already
    // owned by a live connection" was indistinguishable from "no such session". Carry the
    // distinction out of the critical section instead of losing it here.
    // Owner check FIRST. Ordering is the whole control here: testing `descriptor >= 0` before the
    // uid let a same-team process under a DIFFERENT uid present a valid handle and receive
    // ALREADY_ACTIVE, which confirms the handle exists — precisely the leak the comment below
    // claims to prevent, defeated by the sequence (review finding on #3159). A non-owner must be
    // unable to distinguish "live", "torn down" and "never existed".
    if (session == NULL || session->uid != uid) {
      // An owner mismatch stays indistinguishable from an unknown handle on purpose: telling a
      // different uid that the handle exists is an information leak, not a diagnostic.
      reconcile_outcome = RECONCILE_UNKNOWN_HANDLE;
      session = NULL;
    } else if (session->descriptor >= 0) {
      reconcile_outcome = RECONCILE_ALREADY_LIVE;
      session = NULL;
    } else {
      session->descriptor = descriptor;
      reconcile_outcome = RECONCILE_ADOPTED;
    }
  }
  pthread_mutex_unlock(&sessions_lock);
  if (session == NULL) {
    if (request.command == KEIKO_MONITOR_RECONCILE) {
      // KEIKO-1005: name the reconcile outcome so an operator can distinguish "already
      // owned by a live connection" from "no such session". Both refuse reconciliation;
      // absence from this in-memory inventory never establishes an empty process tree.
      os_log(keiko_monitor_log(),
             "RECONCILE outcome=%{public}s for supervisor_pid=%{public}d",
             reconcile_outcome == RECONCILE_ALREADY_LIVE ? "ALREADY_LIVE" : "UNKNOWN_HANDLE",
             (int)peer);
      (void)reply_to(&transient, reconcile_refusal_reply(reconcile_outcome));
    } else {
      // Unavailable observation and ownership collisions share the same wire refusal.
      // Sequence integrity loss has its own preceding count-only diagnostic.
      os_log(keiko_monitor_log(),
             "ARM refused (observation unavailable or ownership collision) for peer_pid=%{public}d",
             (int)peer);
      (void)reply_to(&transient, KEIKO_MONITOR_ERROR);
    }
    goto complete;
  }
  if (request.command == KEIKO_MONITOR_RECONCILE) {
    stop_session(session);
  } else {
    (void)reply_to(session, bounded_arm(request.command) ? KEIKO_MONITOR_BOUNDED_ARMED
                                                        : KEIKO_MONITOR_ARMED);
  }
  while (read_exact(descriptor, &request, sizeof(request)) &&
         request_valid(&request, peer)) {
    if (request.command != KEIKO_MONITOR_STOP ||
        memcmp(request.recovery_handle, session->recovery_handle,
               KEIKO_RECOVERY_HANDLE_BYTES) != 0)
      break;
    stop_session(session);
  }
  close_session(session);
complete:
  pthread_cleanup_pop(1);
  return NULL;
}

static int listening_socket(void) {
  struct sockaddr_un address;
  int descriptor = socket(AF_UNIX, SOCK_STREAM, 0);
  if (descriptor == -1) return -1;
  memset(&address, 0, sizeof(address));
  address.sun_family = AF_UNIX;
  (void)snprintf(address.sun_path, sizeof(address.sun_path), "%s", KEIKO_MONITOR_SOCKET);
  (void)unlink(KEIKO_MONITOR_SOCKET);
  if (bind(descriptor, (struct sockaddr *)&address, sizeof(address)) != 0 ||
      chmod(KEIKO_MONITOR_SOCKET, 0666) != 0 || listen(descriptor, 16) != 0) {
    close(descriptor);
    return -1;
  }
  return descriptor;
}

static void *start_endpoint_security(void *opaque) {
  es_event_type_t events[] = {ES_EVENT_TYPE_NOTIFY_FORK, ES_EVENT_TYPE_AUTH_EXEC,
                              ES_EVENT_TYPE_NOTIFY_EXEC, ES_EVENT_TYPE_NOTIFY_EXIT};
  (void)opaque;
  for (;;) {
    es_client_t *candidate = NULL;
    es_new_client_result_t result =
        es_new_client(&candidate, ^(es_client_t *client, const es_message_t *message) {
          endpoint_event(client, message);
        });
    if (result == ES_NEW_CLIENT_RESULT_ERR_NOT_PERMITTED) {
      os_log_error(keiko_monitor_log(),
                   "es_new_client denied: Full Disk Access is not granted; retrying");
      set_endpoint_state(ENDPOINT_STATE_NEEDS_FULL_DISK_ACCESS);
      sleep(1);
      continue;
    }
    if (result != ES_NEW_CLIENT_RESULT_SUCCESS || candidate == NULL) {
      os_log_error(keiko_monitor_log(), "es_new_client failed with result %{public}d", (int)result);
      set_endpoint_state(ENDPOINT_STATE_FAILED);
      return NULL;
    }
    if (es_subscribe(candidate, events, sizeof(events) / sizeof(events[0])) !=
        ES_RETURN_SUCCESS) {
      os_log_error(keiko_monitor_log(), "es_subscribe failed for %{public}zu event type(s)",
                   sizeof(events) / sizeof(events[0]));
      es_delete_client(candidate);
      set_endpoint_state(ENDPOINT_STATE_FAILED);
      return NULL;
    }
    pthread_mutex_lock(&endpoint_state_lock);
    endpoint_client = candidate;
    if (endpoint_state != ENDPOINT_STATE_FAILED) endpoint_state = ENDPOINT_STATE_ACTIVE;
    enum endpoint_state observed_state = endpoint_state;
    pthread_mutex_unlock(&endpoint_state_lock);
    // This assignment bypasses set_endpoint_state (it is already under the lock), so it needs its
    // own log line or the one transition that matters most would be the only silent one.
    os_log(keiko_monitor_log(), "endpoint state -> %{public}s",
           endpoint_state_name(observed_state));
    return NULL;
  }
}

int main(void) {
  int listener = listening_socket();
  pthread_t endpoint_thread, resource_thread;
  if (listener == -1 ||
      pthread_create(&endpoint_thread, NULL, start_endpoint_security, NULL) != 0) {
    return 1;
  }
  (void)pthread_detach(endpoint_thread);
  if (prepare_resource_sampler() &&
      pthread_create(&resource_thread, NULL, sample_runtime_resources, NULL) == 0) {
    resource_sampler_ready = 1;
    (void)pthread_detach(resource_thread);
  } else {
    os_log_error(keiko_monitor_log(), "session resource observation unavailable");
  }
  for (;;) {
    int descriptor = accept(listener, NULL, NULL);
    pthread_t thread;
    int *owned;
    if (descriptor == -1) {
      if (errno != EINTR && errno != ECONNABORTED) usleep(100000);
      continue;
    }
    (void)setsockopt(descriptor, SOL_SOCKET, SO_NOSIGPIPE, &(int){1}, sizeof(int));
    // KEIKO-0283: an accepted connection that never wrote its handshake blocked serve_client's
    // first read forever while holding one of the 32 connection slots. A same-team peer that
    // stalls — a crashed supervisor, a debugger-suspended process — therefore exhausted the
    // budget and locked out every legitimate ARM/RECONCILE, with the kill-switch among the
    // casualties. Bound the PRE-handshake read only; serve_client lifts it once the handshake is
    // valid, because the long-lived read after that is the deliberate dead-man's switch watching
    // supervisor liveness and must stay blocking. Five seconds catches a peer that never writes at
    // all, not one that is merely slow under load (the client's own timeout is 1s).
    {
      struct timeval handshake_timeout = {.tv_sec = KEIKO_HANDSHAKE_TIMEOUT_SECONDS, .tv_usec = 0};
      (void)setsockopt(descriptor, SOL_SOCKET, SO_RCVTIMEO, &handshake_timeout,
                       sizeof(handshake_timeout));
      (void)setsockopt(descriptor, SOL_SOCKET, SO_SNDTIMEO, &handshake_timeout,
                       sizeof(handshake_timeout));
    }
    if (!reserve_connection()) {
      close(descriptor);
      continue;
    }
    owned = malloc(sizeof(int));
    if (owned == NULL) {
      close(descriptor);
      pthread_mutex_lock(&connection_lock);
      connection_count -= 1;
      pthread_mutex_unlock(&connection_lock);
      continue;
    }
    *owned = descriptor;
    if (pthread_create(&thread, NULL, serve_client, owned) != 0) {
      free(owned);
      close(descriptor);
      pthread_mutex_lock(&connection_lock);
      connection_count -= 1;
      pthread_mutex_unlock(&connection_lock);
      continue;
    }
    (void)pthread_detach(thread);
  }
}
