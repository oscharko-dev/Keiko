#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#pragma comment(lib, "advapi32.lib")

#define MIB (1024u * 1024u)
#define IMAGE_CHARS 32768u
#define COMMAND_CHARS (IMAGE_CHARS + 64u)

static void write_u32(unsigned char *value, uint32_t number) {
  value[0] = (unsigned char)number;
  value[1] = (unsigned char)(number >> 8);
  value[2] = (unsigned char)(number >> 16);
  value[3] = (unsigned char)(number >> 24);
}

static int write_observation(DWORD root, DWORD descendant) {
  unsigned char observation[12] = {'K', 'R', 'Q', '1', 0, 0, 0, 0, 0, 0, 0, 0};
  DWORD written = 0;
  write_u32(observation + 4, root);
  write_u32(observation + 8, descendant);
  /* PID bytes are binary: CRT text mode inserts CR before any 0x0a byte in a process ID. */
  return WriteFile(GetStdHandle(STD_OUTPUT_HANDLE), observation, sizeof(observation), &written, NULL) &&
         written == sizeof(observation);
}

static int write_budget_configuration(void) {
  JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits = {0};
  unsigned char result[8];
  DWORD written = 0;
  if (!QueryInformationJobObject(NULL, JobObjectExtendedLimitInformation, &limits,
                                 sizeof(limits), NULL)) return 0;
  write_u32(result, (limits.BasicLimitInformation.LimitFlags & JOB_OBJECT_LIMIT_JOB_MEMORY) != 0
                       ? (uint32_t)(limits.JobMemoryLimit / MIB) : 0u);
  write_u32(result + 4, (limits.BasicLimitInformation.LimitFlags & JOB_OBJECT_LIMIT_ACTIVE_PROCESS) != 0
                           ? (uint32_t)limits.BasicLimitInformation.ActiveProcessLimit : 0u);
  return WriteFile(GetStdHandle(STD_OUTPUT_HANDLE), result, sizeof(result), &written, NULL) &&
         written == sizeof(result);
}

static int spawn_descendant(const wchar_t *image, wchar_t *command, const wchar_t *argument,
                            DWORD flags, BOOL inherit_stdio, PROCESS_INFORMATION *process) {
  STARTUPINFOW startup = {0};
  startup.cb = sizeof(startup);
  if (inherit_stdio) {
    startup.dwFlags = STARTF_USESTDHANDLES;
    startup.hStdInput = GetStdHandle(STD_INPUT_HANDLE);
    startup.hStdOutput = GetStdHandle(STD_OUTPUT_HANDLE);
    startup.hStdError = GetStdHandle(STD_ERROR_HANDLE);
  }
  memset(process, 0, sizeof(*process));
  if (_snwprintf_s(command, COMMAND_CHARS, _TRUNCATE, L"\"%ls\" %ls", image, argument) < 0) {
    SetLastError(ERROR_INSUFFICIENT_BUFFER);
    return 0;
  }
  return CreateProcessW(image, command, NULL, NULL, inherit_stdio, flags, NULL, NULL,
                        &startup, process) != FALSE;
}

static int memory_descendant(void) {
  const unsigned char ready = 1u;
  DWORD written = 0;
  if (VirtualAlloc(NULL, 128u * MIB, MEM_COMMIT | MEM_RESERVE, PAGE_READWRITE) == NULL) return 3;
  if (!WriteFile(GetStdHandle(STD_OUTPUT_HANDLE), &ready, sizeof(ready), &written, NULL) ||
      written != sizeof(ready)) return 4;
  Sleep(INFINITE);
  return 0;
}

static int await_budget_trigger(void) {
  unsigned char trigger = 0;
  DWORD read = 0;
  return ReadFile(GetStdHandle(STD_INPUT_HANDLE), &trigger, sizeof(trigger), &read, NULL) &&
         read == sizeof(trigger) && trigger == 1u;
}

static void press_memory_budget(void) {
  unsigned int attempt;
  /* The descendant holds 128 MiB. The root alone stays below the 256 MiB fixture Job bound. */
  for (attempt = 0; attempt < 144u; ++attempt) {
    if (VirtualAlloc(NULL, MIB, MEM_COMMIT | MEM_RESERVE, PAGE_READWRITE) == NULL) break;
  }
}

static int relayed_budget_configuration(ULONGLONG *threshold) {
  JOBOBJECT_NOTIFICATION_LIMIT_INFORMATION notification = {0};
  HANDLE token = NULL;
  DWORD app_container = 0, transferred = 0;
  unsigned char result[6] = {0, 0, 0, 0, 0, '\n'};
  BOOL token_read;
  if (!QueryInformationJobObject(NULL, JobObjectNotificationLimitInformation, &notification,
                                  sizeof(notification), NULL) ||
      (notification.LimitFlags & JOB_OBJECT_LIMIT_JOB_MEMORY) == 0 ||
      notification.JobMemoryLimit == 0) return 0;
  if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token)) return 0;
  token_read = GetTokenInformation(token, TokenIsAppContainer, &app_container,
                                   sizeof(app_container), &transferred);
  CloseHandle(token);
  if (!token_read) return 0;
  *threshold = notification.JobMemoryLimit;
  write_u32(result, (uint32_t)(notification.JobMemoryLimit / MIB));
  result[4] = (unsigned char)(app_container != 0);
  /* The relay scanner passes through each complete line before a runtime listener is announced. */
  return WriteFile(GetStdHandle(STD_OUTPUT_HANDLE), result, sizeof(result), &transferred, NULL) &&
         transferred == sizeof(result);
}

enum relayed_budget_probe { RELAYED_BUDGET_PEER, RELAYED_BUDGET_MEMORY, RELAYED_BUDGET_NESTED };

static int run_relayed_nested_process_limit(const wchar_t *image, wchar_t *command);

static int run_relayed_budget_probe(const wchar_t *image, wchar_t *command,
                                    enum relayed_budget_probe probe) {
  PROCESS_INFORMATION peer;
  ULONGLONG threshold = 0;
  int observed;
  if (!spawn_descendant(image, command, L"--descendant", CREATE_SUSPENDED, FALSE, &peer)) return 3;
  observed = write_observation(GetCurrentProcessId(), peer.dwProcessId) &&
             write_budget_configuration() && relayed_budget_configuration(&threshold);
  CloseHandle(peer.hThread);
  CloseHandle(peer.hProcess);
  if (!observed || !await_budget_trigger()) return 4;
  if (probe == RELAYED_BUDGET_NESTED) return run_relayed_nested_process_limit(image, command);
  if (probe == RELAYED_BUDGET_MEMORY) {
    ULONGLONG committed;
    /* Trigger the installed commit limit without touching physical pages or changing Job policy. */
    for (committed = 0; committed <= threshold; committed += MIB) {
      if (VirtualAlloc(NULL, MIB, MEM_COMMIT | MEM_RESERVE, PAGE_READWRITE) == NULL) break;
    }
    Sleep(INFINITE);
  }
  return 0;
}

static int reach_process_budget(const wchar_t *image, wchar_t *command) {
  unsigned int index;
  // The root and its first descendant are already live. Two more reach the four-process guard
  // without requesting any association that could produce an active-limit notification.
  for (index = 0; index < 2u; ++index) {
    PROCESS_INFORMATION process;
    if (!spawn_descendant(image, command, L"--descendant", CREATE_SUSPENDED, FALSE, &process)) return 0;
    CloseHandle(process.hThread);
    CloseHandle(process.hProcess);
  }
  return 1;
}

static void end_fixture_process(PROCESS_INFORMATION *process) {
  if (process->hProcess != NULL) (void)TerminateProcess(process->hProcess, 4);
  if (process->hThread != NULL) CloseHandle(process->hThread);
  if (process->hProcess != NULL) CloseHandle(process->hProcess);
}

enum nested_stage {
  NESTED_REAPED = 0,
  NESTED_REFUSED = 1,
  NESTED_RESULT = 2,
  NESTED_CREATE_JOB = 6,
  NESTED_SET_LIMIT,
  NESTED_SPAWN_PROBE,
  NESTED_ASSIGN_PROBE,
  NESTED_VERIFY_MEMBER,
  NESTED_INITIAL_COUNT,
  NESTED_RESUME_PROBE,
  NESTED_WAIT_PROBE,
  NESTED_READ_PROBE_EXIT,
  NESTED_READ_LIMIT,
  NESTED_SPAWN_ADMITTED,
  NESTED_WAIT_ADMITTED,
  NESTED_FULL_COUNT,
  NESTED_WAIT_REFUSED,
  NESTED_READ_REFUSED_EXIT,
  NESTED_TERMINATE_JOB,
  NESTED_FINAL_COUNT,
  NESTED_WRITE_OBSERVATION
};

/* The fixture's stdout is separate from the supervisor's KRS1 response pipe. Only closed
 * stages and Win32 integers leave the fixture; no diagnostic strings or process data. */
static int write_nested_observation(enum nested_stage stage, DWORD detail) {
  unsigned char observation[12] = {'K', 'R', 'N', '1', 0, 0, 0, 0, 0, 0, 0, 0};
  DWORD written = 0;
  write_u32(observation + 4, (uint32_t)stage);
  write_u32(observation + 8, (uint32_t)detail);
  return WriteFile(GetStdHandle(STD_OUTPUT_HANDLE), observation, sizeof(observation), &written, NULL) &&
         written == sizeof(observation);
}

static int nested_failure(enum nested_stage stage, DWORD error) {
  (void)write_nested_observation(stage, error);
  return (int)stage;
}

static int check_nested_count(HANDLE job, DWORD expected, enum nested_stage stage) {
  JOBOBJECT_BASIC_ACCOUNTING_INFORMATION accounting = {0};
  if (!QueryInformationJobObject(job, JobObjectBasicAccountingInformation, &accounting,
                                 sizeof(accounting), NULL))
    return nested_failure(stage, GetLastError());
  return accounting.ActiveProcesses == expected ? 0 : nested_failure(stage, ERROR_INVALID_DATA);
}

static int check_nested_wait(HANDLE process, DWORD timeout, DWORD expected, enum nested_stage stage) {
  DWORD wait = WaitForSingleObject(process, timeout);
  if (wait == WAIT_FAILED) return nested_failure(stage, GetLastError());
  if (wait == expected) return 0;
  return nested_failure(stage, wait == WAIT_TIMEOUT ? ERROR_TIMEOUT : ERROR_INVALID_DATA);
}

static int check_nested_creation_refused(const wchar_t *image, wchar_t *command) {
  PROCESS_INFORMATION refused = {0};
  DWORD exit_code = 0, refusal = 0;
  int result;
  // Both attempts use ordinary Job inheritance. A refused creation must leave no live
  // process before cleanup, even if Windows returned a process handle.
  const int created = spawn_descendant(image, command, L"--descendant", CREATE_SUSPENDED,
                                       FALSE, &refused);
  if (!created) refusal = GetLastError();
  const HANDLE process = refused.hProcess;
  if (process != NULL) {
    result = check_nested_wait(process, 4000u, WAIT_OBJECT_0, NESTED_WAIT_REFUSED);
    if (result == 0 && !GetExitCodeProcess(process, &exit_code))
      result = nested_failure(NESTED_READ_REFUSED_EXIT, GetLastError());
    if (result == 0 && exit_code == 0)
      result = nested_failure(NESTED_READ_REFUSED_EXIT, ERROR_INVALID_DATA);
  } else if (created) {
    result = nested_failure(NESTED_WAIT_REFUSED, ERROR_INVALID_HANDLE);
  } else {
    result = refusal == 0 ? nested_failure(NESTED_WAIT_REFUSED, ERROR_INVALID_DATA) : 0;
  }
  end_fixture_process(&refused);
  if (result != 0) return result;
  return write_nested_observation(NESTED_REFUSED, refusal) ? 0 : NESTED_WRITE_OBSERVATION;
}

static int run_nested_budget_spawner(const wchar_t *image, wchar_t *command) {
  JOBOBJECT_BASIC_LIMIT_INFORMATION limits = {0};
  PROCESS_INFORMATION admitted = {0};
  int result;
  // NULL queries the calling process's immediate Job. One ordinary descendant inherits
  // that Job, using its one remaining process slot.
  if (!QueryInformationJobObject(NULL, JobObjectBasicLimitInformation, &limits,
                                  sizeof(limits), NULL))
    return nested_failure(NESTED_READ_LIMIT, GetLastError());
  if ((limits.LimitFlags & JOB_OBJECT_LIMIT_ACTIVE_PROCESS) == 0 || limits.ActiveProcessLimit != 2u)
    return nested_failure(NESTED_READ_LIMIT, ERROR_INVALID_DATA);
  if (!spawn_descendant(image, command, L"--descendant", CREATE_SUSPENDED, FALSE, &admitted))
    return nested_failure(NESTED_SPAWN_ADMITTED, GetLastError());
  result = check_nested_wait(admitted.hProcess, 0, WAIT_TIMEOUT, NESTED_WAIT_ADMITTED);
  if (result == 0) result = check_nested_count(NULL, 2u, NESTED_FULL_COUNT);
  if (result == 0) result = check_nested_creation_refused(image, command);
  if (result == 0)
    result = check_nested_wait(admitted.hProcess, 0, WAIT_TIMEOUT, NESTED_WAIT_ADMITTED);
  end_fixture_process(&admitted);
  return result;
}

static int read_nested_probe_exit(HANDLE process) {
  DWORD result = 0;
  if (!GetExitCodeProcess(process, &result))
    return nested_failure(NESTED_READ_PROBE_EXIT, GetLastError());
  return (int)result;
}

static int run_nested_probe(HANDLE job, const wchar_t *image, wchar_t *command) {
  PROCESS_INFORMATION spawner = {0};
  BOOL member = FALSE;
  int result;
  if (!spawn_descendant(image, command, L"--nested-budget-spawner", CREATE_SUSPENDED, TRUE, &spawner)) {
    const DWORD error = GetLastError();
    end_fixture_process(&spawner);
    return nested_failure(NESTED_SPAWN_PROBE, error);
  }
  const HANDLE process = spawner.hProcess;
  const HANDLE thread = spawner.hThread;
  if (process == NULL || thread == NULL) {
    end_fixture_process(&spawner);
    return nested_failure(NESTED_SPAWN_PROBE, ERROR_INVALID_HANDLE);
  }
  if (!AssignProcessToJobObject(job, process))
    result = nested_failure(NESTED_ASSIGN_PROBE, GetLastError());
  else if (!IsProcessInJob(process, job, &member))
    result = nested_failure(NESTED_VERIFY_MEMBER, GetLastError());
  else if (!member)
    result = nested_failure(NESTED_VERIFY_MEMBER, ERROR_INVALID_DATA);
  else
    result = check_nested_count(job, 1u, NESTED_INITIAL_COUNT);
  if (result == 0 && ResumeThread(thread) == (DWORD)-1)
    result = nested_failure(NESTED_RESUME_PROBE, GetLastError());
  if (result == 0)
    result = check_nested_wait(process, 6500u, WAIT_OBJECT_0, NESTED_WAIT_PROBE);
  if (result == 0) result = read_nested_probe_exit(process);
  end_fixture_process(&spawner);
  return result;
}

static int reap_nested_job(HANDLE job) {
  const ULONGLONG deadline = GetTickCount64() + 1500u;
  int terminated = 0;
  do {
    JOBOBJECT_BASIC_ACCOUNTING_INFORMATION accounting = {0};
    if (!QueryInformationJobObject(job, JobObjectBasicAccountingInformation, &accounting,
                                    sizeof(accounting), NULL))
      return nested_failure(NESTED_FINAL_COUNT, GetLastError());
    if (accounting.ActiveProcesses == 0)
      return write_nested_observation(NESTED_REAPED, accounting.ActiveProcesses) ?
             0 : NESTED_WRITE_OBSERVATION;
    if (!terminated) {
      if (!TerminateJobObject(job, 4)) return nested_failure(NESTED_TERMINATE_JOB, GetLastError());
      terminated = 1;
    }
    Sleep(10u);
  } while (GetTickCount64() < deadline);
  return nested_failure(NESTED_FINAL_COUNT, ERROR_TIMEOUT);
}

static int prove_nested_process_limit(const wchar_t *image, wchar_t *command) {
  JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits = {0};
  HANDLE nested_job = CreateJobObjectW(NULL, NULL);
  int result, reap_result;
  if (nested_job == NULL) return nested_failure(NESTED_CREATE_JOB, GetLastError());
  limits.BasicLimitInformation.ActiveProcessLimit = 2u;
  limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_ACTIVE_PROCESS |
                                           JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
  if (!SetInformationJobObject(nested_job, JobObjectExtendedLimitInformation, &limits, sizeof(limits)))
    result = nested_failure(NESTED_SET_LIMIT, GetLastError());
  else
    result = run_nested_probe(nested_job, image, command);
  reap_result = reap_nested_job(nested_job);
  CloseHandle(nested_job);
  return result == 0 ? reap_result : result;
}

static int run_relayed_nested_process_limit(const wchar_t *image, wchar_t *command) {
  const unsigned char marker = '\n';
  DWORD written = 0;
  int result = prove_nested_process_limit(image, command);
  /* The relay's stdout reader forwards whole lines before seeing the runtime's listener.
   * Keep the fixture alive until the host has the complete terminal record. */
  if (!write_nested_observation(NESTED_RESULT, (DWORD)result) ||
      !WriteFile(GetStdHandle(STD_OUTPUT_HANDLE), &marker, sizeof(marker), &written, NULL) ||
      written != sizeof(marker) || !await_budget_trigger()) return 4;
  return result;
}

int wmain(int argc, wchar_t **argv) {
  PROCESS_INFORMATION child;
  /* Wide path buffers are heap-allocated: ~130 KiB of stack trips analyzer budgets (C6262). */
  wchar_t *executable, *command;
  DWORD length;
  DWORD creation_flags = 0;
  int memory_budget = argc == 2 && wcscmp(argv[1], L"--memory-budget") == 0;
  int process_budget = argc == 2 && wcscmp(argv[1], L"--process-budget") == 0;
  int budget_peer = argc == 2 && wcscmp(argv[1], L"--budget-peer") == 0;
  int relay_pressure = argc == 2 && wcscmp(argv[1], L"--relayed-memory-budget") == 0;
  int relay_peer = argc == 2 && wcscmp(argv[1], L"--relayed-budget-peer") == 0;
  int relay_nested = argc == 2 && wcscmp(argv[1], L"--relayed-nested-process-budget") == 0;
  int nested_budget = argc == 2 && wcscmp(argv[1], L"--nested-process-budget") == 0;
  int diagnostic_probe = argc == 2 && wcscmp(argv[1], L"--nested-budget-diagnostic-probe") == 0;
  int result = 0;
  /* Deterministic wire check only; these values are never reported as live processes. */
  if (argc == 2 && wcscmp(argv[1], L"--observation-encoding") == 0)
    return write_observation(0x010a0d00u, 0x020a1a04u) ? 0 : 5;
  if (argc > 1 && wcscmp(argv[1], L"--mcp-argv-probe") == 0) {
    const wchar_t quoted[] = {L'a', L'\\', L'"', L'b', L' ', L'c', L'\0'};
    if (argc != 6 || wcscmp(argv[2], quoted) != 0 || wcscmp(argv[3], L"") != 0 ||
        wcscmp(argv[4], L"tail\\") != 0 || wcscmp(argv[5], L"\u00fc") != 0) return 5;
  }
  if (argc == 2 && wcscmp(argv[1], L"--descendant") == 0) {
    Sleep(INFINITE);
    return 0;
  }
  if (argc == 2 && wcscmp(argv[1], L"--memory-descendant") == 0) return memory_descendant();
  executable = calloc(IMAGE_CHARS, sizeof(*executable));
  command = calloc(COMMAND_CHARS, sizeof(*command));
  if (executable == NULL || command == NULL) {
    free(executable);
    free(command);
    return 2;
  }
  length = GetModuleFileNameW(NULL, executable, IMAGE_CHARS);
  if (length == 0 || length >= IMAGE_CHARS) {
    free(executable);
    free(command);
    return 2;
  }
  if (argc == 2 && wcscmp(argv[1], L"--nested-budget-spawner") == 0) {
    result = run_nested_budget_spawner(executable, command);
    free(executable);
    free(command);
    return result;
  }
  if (relay_pressure || relay_peer || relay_nested) {
    enum relayed_budget_probe probe = RELAYED_BUDGET_PEER;
    if (relay_pressure) probe = RELAYED_BUDGET_MEMORY;
    if (relay_nested) probe = RELAYED_BUDGET_NESTED;
    result = run_relayed_budget_probe(executable, command, probe);
    free(executable);
    free(command);
    return result;
  }
  /* Console detachment must never detach a descendant from its owning Job Object (#4068 W2). */
  if (argc == 3 && wcscmp(argv[1], L"--qualified-detached") == 0) {
    creation_flags = DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP;
  }
  if (memory_budget) creation_flags = CREATE_SUSPENDED;
  if (!spawn_descendant(executable, command, memory_budget ? L"--memory-descendant" : L"--descendant",
                        creation_flags, memory_budget != 0, &child)) {
    free(executable);
    free(command);
    return 3;
  }
  if (!write_observation(GetCurrentProcessId(), child.dwProcessId) ||
      ((memory_budget || process_budget) && !write_budget_configuration()) ||
      (memory_budget && ResumeThread(child.hThread) == (DWORD)-1)) {
    TerminateProcess(child.hProcess, 4);
    result = 4;
  }
  CloseHandle(child.hThread);
  CloseHandle(child.hProcess);
  if (result == 0 && (memory_budget || process_budget || budget_peer || nested_budget || diagnostic_probe) &&
      !await_budget_trigger()) result = 4;
  if (result == 0 && memory_budget) press_memory_budget();
  if (result == 0 && process_budget && !reach_process_budget(executable, command)) result = 5;
  if (result == 0 && nested_budget) result = prove_nested_process_limit(executable, command);
  /* Force a documented Win32 failure on the real fixture reporting path. */
  if (result == 0 && diagnostic_probe) result = read_nested_probe_exit(NULL);
  free(executable);
  free(command);
  if (result == 0 && !budget_peer && !nested_budget && !diagnostic_probe) Sleep(INFINITE);
  return result;
}
