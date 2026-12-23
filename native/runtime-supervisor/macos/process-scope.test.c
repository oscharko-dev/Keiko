/* The membership scan against a scripted process table: which answers may be passed over. */
#include <assert.h>
#include <libproc.h>
#include <sys/proc.h>
#include <sys/proc_info.h>

static int fake_pidinfo(int pid, int flavor, uint64_t arg, void *buffer, int size);
static int fake_listpids(uint32_t type, uint32_t info, void *buffer, int size);
#define proc_pidinfo fake_pidinfo
#define proc_listpids fake_listpids
#include "keiko_runtime_process_scope.h"
#undef proc_pidinfo
#undef proc_listpids

enum { GONE = 0, LIVE = 1, ZOMBIE = 2 };
enum { OWN = 7, OTHER = 8, MEMBER = 101, CHILD = 102, PEER = 103 };

/* The state of every scripted pid at the first and at the second list. */
static int first[3], second[3], lists, denied;

static int slot(int pid) { return pid - MEMBER; }

static int state_of(int pid) { return (lists < 2 ? first : second)[slot(pid)]; }

static int fake_listpids(uint32_t type, uint32_t info, void *buffer, int size) {
  (void)type;
  (void)info;
  (void)size;
  lists++;
  pid_t *pids = buffer;
  int count = 0;
  pids[count++] = 1; /* launchd: a real list is never empty. */
  for (int pid = MEMBER; pid <= PEER; ++pid)
    if (state_of(pid) != GONE) pids[count++] = pid;
  return count * (int)sizeof(*pids);
}

static int fake_pidinfo(int pid, int flavor, uint64_t arg, void *buffer, int size) {
  int state = pid == 1 ? LIVE : state_of(pid);
  if (flavor == PROC_PIDT_SHORTBSDINFO) {
    struct proc_bsdshortinfo *info = buffer;
    if (state == GONE || arg != 1) {
      errno = ESRCH;
      return 0;
    }
    info->pbsi_pid = (uint32_t)pid;
    info->pbsi_status = state == ZOMBIE ? SZOMB : SRUN;
    return size;
  }
  if (state != LIVE || pid == denied) {
    errno = pid == denied ? EPERM : ESRCH;
    return 0;
  }
  if (flavor == KEIKO_MACOS_IDENTITY_FLAVOR) {
    keiko_macos_process_identity *identity = buffer;
    identity->unique_id = (uint64_t)pid;
    identity->version = 1;
    return size;
  }
  ((uint64_t *)buffer)[0] = pid == PEER || pid == 1 ? OTHER : OWN;
  return size;
}

static keiko_macos_process_scope scope;
static keiko_macos_scope_member members[4];
static pid_t zombies[KEIKO_MACOS_SCOPE_CAPACITY];

/* Scans the table and returns the number of live members, or -1 when nothing is proven. */
static int live_members(int member, int child, int peer, int member_then, int child_then,
                        int peer_then) {
  unsigned int owned, unknown;
  first[0] = member;
  first[1] = child;
  first[2] = peer;
  second[0] = member_then;
  second[1] = child_then;
  second[2] = peer_then;
  lists = 0;
  scope = (keiko_macos_process_scope){.members = members, .zombies = zombies,
                                      .coalition_id = OWN, .root_unique_id = 1};
  assert(keiko_macos_scope_scan(&scope, 0));
  return keiko_macos_scope_live(&scope, &owned, &unknown) ? (int)owned : -1;
}

int main(void) {
  /* A zombie that was one before the list, foreign or our own, hides no live process. */
  assert(live_members(GONE, GONE, ZOMBIE, GONE, GONE, ZOMBIE) == 0);
  assert(live_members(ZOMBIE, GONE, GONE, ZOMBIE, GONE, GONE) == 0);
  assert(live_members(ZOMBIE, LIVE, ZOMBIE, ZOMBIE, LIVE, ZOMBIE) == 1);
  /* A live member is still counted, also when it appears only in the second list. */
  assert(live_members(GONE, LIVE, GONE, GONE, LIVE, GONE) == 1);
  assert(live_members(GONE, GONE, GONE, GONE, LIVE, GONE) == 1);
  /* A process that exited between the two lists may have left a child behind: not proven. */
  assert(live_members(LIVE, GONE, GONE, ZOMBIE, GONE, GONE) == -1);
  assert(live_members(GONE, GONE, GONE, ZOMBIE, GONE, GONE) == -1);
  /* Every failure other than "no such process" fails the scan. */
  denied = MEMBER;
  unsigned int owned, unknown;
  first[0] = second[0] = LIVE;
  lists = 0;
  scope = (keiko_macos_process_scope){.members = members, .zombies = zombies,
                                      .coalition_id = OWN, .root_unique_id = 1};
  assert(!keiko_macos_scope_scan(&scope, 0));
  assert(!keiko_macos_scope_live(&scope, &owned, &unknown));
  return 0;
}
