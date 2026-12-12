#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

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
  if (_snwprintf_s(command, COMMAND_CHARS, _TRUNCATE, L"\"%ls\" %ls", image, argument) < 0)
    return 0;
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
  if (process->hProcess == NULL) return;
  (void)TerminateProcess(process->hProcess, 4);
  CloseHandle(process->hThread);
  CloseHandle(process->hProcess);
}

static int prove_nested_process_limit(const wchar_t *image, wchar_t *command) {
  JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits = {0};
  PROCESS_INFORMATION admitted = {0}, refused = {0};
  HANDLE nested_job = CreateJobObjectW(NULL, NULL);
  int proven = 0;
  if (nested_job == NULL) return 0;
  limits.BasicLimitInformation.ActiveProcessLimit = 1u;
  limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_ACTIVE_PROCESS |
                                           JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
  if (SetInformationJobObject(nested_job, JobObjectExtendedLimitInformation, &limits, sizeof(limits)) &&
      spawn_descendant(image, command, L"--descendant", CREATE_SUSPENDED, FALSE, &admitted) &&
      AssignProcessToJobObject(nested_job, admitted.hProcess) &&
      spawn_descendant(image, command, L"--descendant", CREATE_SUSPENDED, FALSE, &refused) &&
      !AssignProcessToJobObject(nested_job, refused.hProcess)) {
    // The local active-process limit must terminate the refused association. The outer Job
    // remains well below its own bound and its root must still be able to exit successfully.
    proven = WaitForSingleObject(refused.hProcess, 5000u) == WAIT_OBJECT_0;
  }
  end_fixture_process(&refused);
  end_fixture_process(&admitted);
  CloseHandle(nested_job);
  return proven;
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
  int nested_budget = argc == 2 && wcscmp(argv[1], L"--nested-process-budget") == 0;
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
  if (result == 0 && (memory_budget || process_budget || budget_peer || nested_budget) &&
      !await_budget_trigger()) result = 4;
  if (result == 0 && memory_budget) press_memory_budget();
  if (result == 0 && process_budget && !reach_process_budget(executable, command)) result = 5;
  if (result == 0 && nested_budget && !prove_nested_process_limit(executable, command)) result = 6;
  free(executable);
  free(command);
  if (result == 0 && !budget_peer && !nested_budget) Sleep(INFINITE);
  return result;
}
