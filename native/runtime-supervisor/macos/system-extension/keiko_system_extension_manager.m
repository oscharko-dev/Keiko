#import <Foundation/Foundation.h>
#import <Security/Security.h>
#import <SystemExtensions/SystemExtensions.h>

#include "../keiko_runtime_monitor_protocol.h"

#include <bsm/libbsm.h>
#include <fcntl.h>
#include <inttypes.h>
#include <spawn.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <sys/wait.h>
#include <os/log.h>
#include <errno.h>
#include <unistd.h>

static NSString *const KEIKO_EXTENSION_IDENTIFIER =
    @"com.oscharko.keiko.runtime-monitor.systemextension";

#define KEIKO_ACTIVATION_TIMEOUT_SECONDS 600u
#define KEIKO_MONITOR_ATTEMPTS 2400u
#define KEIKO_CD_HASH_BYTES 20u

static int connect_monitor(const char *socket_path, int qualification) {
  struct sockaddr_un address;
  struct timeval timeout = {.tv_sec = 1, .tv_usec = 0};
  int descriptor = socket(AF_UNIX, SOCK_STREAM, 0);
  if (descriptor == -1) return -1;
  int receive_timeout = setsockopt(descriptor, SOL_SOCKET, SO_RCVTIMEO, &timeout, sizeof(timeout));
  int send_timeout = setsockopt(descriptor, SOL_SOCKET, SO_SNDTIMEO, &timeout, sizeof(timeout));
  int no_sigpipe = 1;
  if (qualification &&
      (receive_timeout != 0 || send_timeout != 0 ||
       setsockopt(descriptor, SOL_SOCKET, SO_NOSIGPIPE, &no_sigpipe, sizeof(no_sigpipe)) != 0)) {
    close(descriptor);
    return -1;
  }
  memset(&address, 0, sizeof(address));
  address.sun_family = AF_UNIX;
  int path_length = snprintf(address.sun_path, sizeof(address.sun_path), "%s", socket_path);
  if (path_length < 0 || (size_t)path_length >= sizeof(address.sun_path) ||
      connect(descriptor, (struct sockaddr *)&address, sizeof(address)) != 0) {
    close(descriptor);
    return -1;
  }
  return descriptor;
}

static uint16_t connected_monitor_status(int descriptor) {
  struct keiko_monitor_request request;
  struct keiko_monitor_reply reply;
  memset(&request, 0, sizeof(request));
  memcpy(request.magic, "KEM1", 4);
  request.version = KEIKO_MONITOR_VERSION;
  /* A legacy active monitor cannot admit a new bounded session. Activate the bundled generation. */
  request.command = KEIKO_MONITOR_PING_BOUNDED;
  request.supervisor_pid = (uint32_t)getpid();
  if (!write_exact(descriptor, &request, sizeof(request)) ||
      !read_exact(descriptor, &reply, sizeof(reply))) return 0;
  if (memcmp(reply.magic, "KES1", 4) != 0 || reply.version != KEIKO_MONITOR_VERSION)
    return 0;
  return reply.kind;
}

static uint16_t monitor_status(void) {
  int descriptor = connect_monitor(KEIKO_MONITOR_SOCKET, 0);
  if (descriptor == -1) return 0;
  uint16_t status = connected_monitor_status(descriptor);
  close(descriptor);
  return status;
}

static SecRequirementRef requirement_for_code_directory(CFTypeRef value) {
  if (value == NULL || CFGetTypeID(value) != CFDataGetTypeID()) return NULL;
  CFDataRef hash = (CFDataRef)value;
  if (CFDataGetLength(hash) != (CFIndex)KEIKO_CD_HASH_BYTES) return NULL;
  const UInt8 *bytes = CFDataGetBytePtr(hash);
  const char alphabet[] = "0123456789abcdef";
  char hexadecimal[KEIKO_CD_HASH_BYTES * 2u + 1u];
  for (size_t index = 0; index < KEIKO_CD_HASH_BYTES; ++index) {
    hexadecimal[index * 2u] = alphabet[bytes[index] >> 4];
    hexadecimal[index * 2u + 1u] = alphabet[bytes[index] & 15u];
  }
  hexadecimal[KEIKO_CD_HASH_BYTES * 2u] = '\0';
  NSString *expression = [NSString stringWithFormat:@"cdhash H\"%s\"", hexadecimal];
  SecRequirementRef requirement = NULL;
  if (SecRequirementCreateWithString((__bridge CFStringRef)expression, kSecCSDefaultFlags,
                                     &requirement) != errSecSuccess) {
    if (requirement != NULL) CFRelease(requirement);
    return NULL;
  }
  return requirement;
}

static SecRequirementRef candidate_monitor_requirement(const char *candidate_path) {
  struct stat entry;
  if (candidate_path[0] != '/' || lstat(candidate_path, &entry) != 0 || !S_ISREG(entry.st_mode))
    return NULL;
  NSURL *url = [NSURL fileURLWithFileSystemRepresentation:candidate_path
                                              isDirectory:NO
                                          relativeToURL:nil];
  if (url == nil) return NULL;
  SecStaticCodeRef candidate = NULL;
  CFDictionaryRef information = NULL;
  SecRequirementRef requirement = NULL;
  SecCSFlags validation = kSecCSStrictValidate | kSecCSCheckAllArchitectures | kSecCSNoNetworkAccess;
  if (SecStaticCodeCreateWithPath((__bridge CFURLRef)url, kSecCSDefaultFlags, &candidate) ==
          errSecSuccess && candidate != NULL &&
      SecStaticCodeCheckValidity(candidate, validation, NULL) == errSecSuccess &&
      SecCodeCopySigningInformation(candidate, kSecCSSigningInformation, &information) ==
          errSecSuccess && information != NULL) {
    requirement =
        requirement_for_code_directory(CFDictionaryGetValue(information, kSecCodeInfoUnique));
  }
  if (information != NULL) CFRelease(information);
  if (candidate != NULL) CFRelease(candidate);
  return requirement;
}

static int qualification_peer_token(int descriptor, audit_token_t *token) {
  socklen_t length = sizeof(*token);
  return getsockopt(descriptor, SOL_LOCAL, LOCAL_PEERTOKEN, token, &length) == 0 &&
         length == sizeof(*token) && audit_token_to_pid(*token) > 0;
}

static int qualification_peer_matches(audit_token_t token, SecRequirementRef requirement) {
  NSData *process = [NSData dataWithBytes:&token length:sizeof(token)];
  NSDictionary *attributes = @{(__bridge NSString *)kSecGuestAttributeAudit : process};
  SecCodeRef guest = NULL;
  int matches = SecCodeCopyGuestWithAttributes(NULL, (__bridge CFDictionaryRef)attributes,
                                              kSecCSDefaultFlags, &guest) == errSecSuccess &&
                guest != NULL &&
                SecCodeCheckValidity(guest, kSecCSStrictValidate | kSecCSNoNetworkAccess,
                                     requirement) == errSecSuccess;
  if (guest != NULL) CFRelease(guest);
  return matches;
}

static const char *observe_qualification_peer(int descriptor, SecRequirementRef requirement,
                                              audit_token_t *observed, uint16_t *status) {
  if (!qualification_peer_token(descriptor, observed) ||
      !qualification_peer_matches(*observed, requirement))
    return "monitor peer does not prove the candidate signature";
  *status = connected_monitor_status(descriptor);
  if (*status == 0) return "candidate monitor status unavailable";
  // The monitor closes its accepted socket after replying to PING. Recheck the process using
  // the audit token captured on this connection, which remains bound to its PID generation.
  if (!qualification_peer_matches(*observed, requirement))
    return "monitor peer changed during qualification";
  return NULL;
}

static const char *observe_qualification_monitor(SecRequirementRef requirement, const char *socket_path,
                                                 audit_token_t *observed, uint16_t *status) {
  int descriptor = connect_monitor(socket_path, 1);
  if (descriptor == -1) return "monitor socket unavailable";
  const char *failure = observe_qualification_peer(descriptor, requirement, observed, status);
  close(descriptor);
  return failure;
}

static int qualification_failed(const char *reason) {
  fprintf(stderr, "keiko-system-extension-manager: qualification failed: %s\n", reason);
  return 1;
}

static int qualify_monitor(const char *candidate_path, const char *socket_path) {
  SecRequirementRef requirement = candidate_monitor_requirement(candidate_path);
  if (requirement == NULL) return qualification_failed("candidate signature unavailable");
  audit_token_t observed = {0};
  uint16_t status = 0;
  const char *failure = observe_qualification_monitor(requirement, socket_path, &observed, &status);
  CFRelease(requirement);
  if (failure != NULL) return qualification_failed(failure);
  if (status != KEIKO_MONITOR_ACTIVE) return qualification_failed("candidate monitor is not active");
  if (printf("%08" PRIx32 "%08" PRIx32 "\n", (uint32_t)audit_token_to_pid(observed),
             (uint32_t)audit_token_to_pidversion(observed)) != 17 || fflush(stdout) != 0)
    return qualification_failed("monitor identity output unavailable");
  return 0;
}

static uint16_t activation_monitor_status(SecRequirementRef requirement) {
  if (requirement == NULL) return monitor_status();
  audit_token_t observed;
  uint16_t status = 0;
  const char *failure =
      observe_qualification_monitor(requirement, KEIKO_MONITOR_SOCKET, &observed, &status);
  return failure == NULL ? status : 0;
}

static void open_full_disk_access_settings(void) {
  NSOperatingSystemVersion version =
      [[NSProcessInfo processInfo] operatingSystemVersion];
  const char *settings =
      version.majorVersion >= 13
          ? "x-apple.systempreferences:com.apple.settings.PrivacySecurity.extension?Privacy_AllFiles"
          : "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles";
  char *arguments[] = {"/usr/bin/open", (char *)settings, NULL};
  char *environment[] = {"PATH=/usr/bin", NULL};
  pid_t process = 0;
  if (posix_spawn(&process, "/usr/bin/open", NULL, NULL, arguments, environment) == 0) {
    int status = 0;
    // KEIKO-0968: the (void)waitpid(...) return-cast used to silently discard both waitpid()
    // failures AND non-zero exits of `/usr/bin/open`, so a broken settings-launch was invisible
    // to any diagnostic — the user's "System Settings does not open" turned into "the extension
    // will never activate" with no trace. Route both signals to the shared os_log line the rest
    // of the manager uses.
    // waitpid can return -1 with errno=EINTR before it reaps `/usr/bin/open`; retry so a signal
    // during launch does not leave the child unreaped and misreport a failure.
    pid_t waited;
    do {
      waited = waitpid(process, &status, 0);
    } while (waited == -1 && errno == EINTR);
    if (waited == -1) {
      os_log_error(OS_LOG_DEFAULT,
                   "keiko system-extension manager: waitpid(/usr/bin/open) failed: errno=%d",
                   errno);
    } else if (WIFEXITED(status) && WEXITSTATUS(status) != 0) {
      os_log_error(OS_LOG_DEFAULT,
                   "keiko system-extension manager: /usr/bin/open exited with %d",
                   WEXITSTATUS(status));
    } else if (WIFSIGNALED(status)) {
      os_log_error(OS_LOG_DEFAULT,
                   "keiko system-extension manager: /usr/bin/open terminated by signal %d",
                   WTERMSIG(status));
    }
  }
}

static int wait_for_active_monitor(SecRequirementRef requirement) {
  int settings_opened = 0;
  unsigned int attempt;
  for (attempt = 0; attempt < KEIKO_MONITOR_ATTEMPTS; ++attempt) {
    uint16_t status = activation_monitor_status(requirement);
    if (status == KEIKO_MONITOR_ACTIVE) return 1;
    if (status == KEIKO_MONITOR_FAILED) return 0;
    if (status == KEIKO_MONITOR_NEEDS_FULL_DISK_ACCESS && !settings_opened) {
      open_full_disk_access_settings();
      settings_opened = 1;
    }
    usleep(250000);
  }
  return 0;
}

@interface KeikoActivationDelegate : NSObject <OSSystemExtensionRequestDelegate>
@property(nonatomic) dispatch_semaphore_t completion;
@property(nonatomic) int outcome;
@end

@implementation KeikoActivationDelegate

- (void)request:(OSSystemExtensionRequest *)request
    didFinishWithResult:(OSSystemExtensionRequestResult)result {
  (void)request;
  self.outcome = result == OSSystemExtensionRequestCompleted ? 0 : 1;
  dispatch_semaphore_signal(self.completion);
}

- (void)request:(OSSystemExtensionRequest *)request didFailWithError:(NSError *)error {
  (void)request;
  // KEIKO-0450: the OS-supplied reason was discarded here, so every activation failure reached the
  // operator as the same generic message and the one party who knew WHY (the OS) was never heard.
  // localizedDescription only — dumping the whole NSError would carry more detail than a CLI
  // diagnostic should. Failure paths only: portable-macos-activation.ts requires stderr to be
  // empty on success, so nothing may be written on the success paths below.
  fprintf(stderr, "keiko-system-extension-manager: activation request failed: %s\n",
          error.localizedDescription.UTF8String);
  self.outcome = 1;
  dispatch_semaphore_signal(self.completion);
}

- (void)requestNeedsUserApproval:(OSSystemExtensionRequest *)request {
  (void)request;
}

- (OSSystemExtensionReplacementAction)request:(OSSystemExtensionRequest *)request
    actionForReplacingExtension:(OSSystemExtensionProperties *)existing
                   withExtension:(OSSystemExtensionProperties *)replacement {
  (void)request;
  (void)existing;
  (void)replacement;
  return OSSystemExtensionReplacementActionReplace;
}

@end

static int activate_extension(SecRequirementRef requirement) {
  if (activation_monitor_status(requirement) == KEIKO_MONITOR_ACTIVE) {
    (void)puts("active");
    return 0;
  }
  dispatch_queue_t queue =
      dispatch_queue_create("com.oscharko.keiko.runtime-monitor.activation", DISPATCH_QUEUE_SERIAL);
  KeikoActivationDelegate *delegate = [[KeikoActivationDelegate alloc] init];
  delegate.completion = dispatch_semaphore_create(0);
  delegate.outcome = 1;
  OSSystemExtensionRequest *request =
      [OSSystemExtensionRequest activationRequestForExtension:KEIKO_EXTENSION_IDENTIFIER
                                                        queue:queue];
  request.delegate = delegate;
  [[OSSystemExtensionManager sharedManager] submitRequest:request];
  dispatch_time_t deadline = dispatch_time(
      DISPATCH_TIME_NOW, (int64_t)KEIKO_ACTIVATION_TIMEOUT_SECONDS * NSEC_PER_SEC);
  // KEIKO-0450: three distinct causes used to share one silent `return 1`, so an operator could not
  // tell "the user never answered the approval prompt" from "the OS refused" from "approval
  // succeeded but the daemon never came up" — three different next actions.
  if (dispatch_semaphore_wait(delegate.completion, deadline) != 0) {
    fprintf(stderr,
            "keiko-system-extension-manager: the system extension approval did not complete "
            "within %d seconds. Approve Keiko in System Settings > General > Login Items & "
            "Extensions, then run --activate again.\n",
            (int)KEIKO_ACTIVATION_TIMEOUT_SECONDS);
    return 1;
  }
  if (delegate.outcome != 0) {
    fprintf(stderr,
            "keiko-system-extension-manager: macOS reported the activation request as failed (see "
            "the activation-request diagnostic above for the OS-supplied reason).\n");
    return 1;
  }
  if (!wait_for_active_monitor(requirement)) {
    fprintf(stderr,
            "keiko-system-extension-manager: the extension was approved but the runtime monitor "
            "never reached the active state. Check `log show --predicate 'subsystem == "
            "\"com.oscharko.keiko.runtime-monitor\"'` for the daemon's own diagnostics.\n");
    return 1;
  }
  (void)puts("active");
  return 0;
}

static int activate_qualification_monitor(const char *candidate_path) {
  SecRequirementRef requirement = candidate_monitor_requirement(candidate_path);
  if (requirement == NULL) return qualification_failed("candidate signature unavailable");
  int result = activate_extension(requirement);
  CFRelease(requirement);
  return result;
}

int main(int argc, const char *argv[]) {
  @autoreleasepool {
    if (argc == 3 && strcmp(argv[1], "--qualification-monitor") == 0)
      return qualify_monitor(argv[2], KEIKO_MONITOR_SOCKET);
    if (argc == 3 && strcmp(argv[1], "--activate-qualification-monitor") == 0)
      return activate_qualification_monitor(argv[2]);
    if (argc != 2) {
      fprintf(stderr, "keiko-system-extension-manager: usage: %s "
                      "--status|--activate|--qualification-monitor <candidate>|"
                      "--activate-qualification-monitor <candidate>\n",
              argc > 0 ? argv[0] : "keiko_system_extension_manager");
      return 1;
    }
    if (strcmp(argv[1], "--status") == 0) {
      uint16_t status = monitor_status();
      if (status == KEIKO_MONITOR_ACTIVE) {
        (void)puts("active");
        return 0;
      }
      if (status == KEIKO_MONITOR_NEEDS_FULL_DISK_ACCESS) {
        (void)puts("needs-full-disk-access");
        return 2;
      }
      // KEIKO-0450: STARTING, FAILED and "could not reach the daemon at all" collapsed into one
      // bare `return 1`. Report the raw status so the caller can distinguish "wait and retry" from
      // "activation is broken".
      fprintf(stderr, "keiko-system-extension-manager: runtime monitor is not active (status=%u)\n",
              (unsigned)status);
      return 1;
    }
    if (strcmp(argv[1], "--activate") == 0) return activate_extension(NULL);
    /* The argument is not echoed: a wrapper can pass a path or token by mistake, and this stderr
     * is captured into activation logs. The usage line is the whole actionable content. */
    fprintf(stderr,
            "keiko-system-extension-manager: unknown option; "
            "expected --status, --activate, --qualification-monitor or "
            "--activate-qualification-monitor\n");
    return 1;
  }
}
