// Compile the production proof into a test entry point that uses only a private socket.
#define main keiko_manager_main
#include "keiko_system_extension_manager.m"
#undef main

#include <mach/mach.h>

#ifndef KEIKO_QUALIFICATION_FIXTURE_VARIANT
#define KEIKO_QUALIFICATION_FIXTURE_VARIANT 0
#endif

static int report_listener_identity(void) {
  audit_token_t token;
  mach_msg_type_number_t count = TASK_AUDIT_TOKEN_COUNT;
  if (task_info(mach_task_self(), TASK_AUDIT_TOKEN, (task_info_t)&token, &count) != KERN_SUCCESS ||
      count != TASK_AUDIT_TOKEN_COUNT) return 0;
  return printf("%08" PRIx32 "%08" PRIx32 "\n", (uint32_t)audit_token_to_pid(token),
                (uint32_t)audit_token_to_pidversion(token)) == 17 && fflush(stdout) == 0;
}

static int reply_to_fixture_ping(int peer, uint16_t status) {
  struct keiko_monitor_request request;
  if (!read_exact(peer, &request, sizeof(request))) return 0;
  if (memcmp(request.magic, "KEM1", 4) != 0 || request.version != KEIKO_MONITOR_VERSION ||
      request.command != KEIKO_MONITOR_PING_BOUNDED || request.supervisor_pid == 0) return 1;
  struct keiko_monitor_reply reply = {
      .magic = {'K', 'E', 'S', '1'}, .version = KEIKO_MONITOR_VERSION, .kind = status,
  };
  return write_exact(peer, &reply, sizeof(reply)) ? 0 : 1;
}

static int serve_fixture(const char *socket_path, uint16_t status) {
  struct sockaddr_un address = {.sun_family = AF_UNIX};
  int length = snprintf(address.sun_path, sizeof(address.sun_path), "%s", socket_path);
  if (length < 0 || (size_t)length >= sizeof(address.sun_path)) return 1;
  int listener = socket(AF_UNIX, SOCK_STREAM, 0);
  if (listener == -1) return 1;
  int peer = -1;
  if (bind(listener, (struct sockaddr *)&address, sizeof(address)) == 0 &&
      listen(listener, 1) == 0 && report_listener_identity())
    peer = accept(listener, NULL, NULL);
  close(listener);
  if (peer == -1) return 1;
  int outcome = reply_to_fixture_ping(peer, status);
  close(peer);
  // The actual monitor closes its accepted socket after PING and remains a live process.
  return getchar() == EOF ? outcome : 1;
}

int main(int argc, const char *argv[]) {
  @autoreleasepool {
    if (argc == 2 && strcmp(argv[1], "--variant") == 0)
      return KEIKO_QUALIFICATION_FIXTURE_VARIANT;
    if (argc == 4 && strcmp(argv[1], "--listener") == 0)
      return serve_fixture(argv[2], strcmp(argv[3], "active") == 0
                                       ? KEIKO_MONITOR_ACTIVE : KEIKO_MONITOR_STARTING);
    if (argc == 3) return qualify_monitor(argv[1], argv[2]);
    return 2;
  }
}
