// purge.c: empties the file cache Windows keeps in memory, so the next
// program that needs a file reads it from the disk, as the first time.
#include <windows.h>
#include <stdio.h>
int main(void) {
  HANDLE t; TOKEN_PRIVILEGES p; int i, c[3] = { 2, 3, 4 };
  LONG (WINAPI *set)(int, void *, ULONG) = (void *)GetProcAddress(GetModuleHandleA("ntdll"), "NtSetSystemInformation");
  OpenProcessToken(GetCurrentProcess(), TOKEN_ADJUST_PRIVILEGES, &t);
  p.PrivilegeCount = 1; p.Privileges[0].Attributes = SE_PRIVILEGE_ENABLED;
  LookupPrivilegeValueA(0, "SeProfileSingleProcessPrivilege", &p.Privileges[0].Luid);
  AdjustTokenPrivileges(t, 0, &p, 0, 0, 0);
  for (i = 0; i < 3; i++) printf("purge %d: %lx\n", c[i], set(80, &c[i], sizeof(int)));
  return 0;
}
