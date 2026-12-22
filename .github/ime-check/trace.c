// trace.c: a message trace of one program's window thread.
// Built twice: as trace.dll (the hooks) and, with -DHOST, as trace.exe, which
// sets them on the thread of a window of the process named and holds them.
#include <windows.h>
#include <imm.h>
#include <stdio.h>
static HINSTANCE self;
static void Line(const char *how, HWND h, UINT m, WPARAM w, LPARAM l) {
  const char *n = 0; char extra[600] = "";
  switch (m) {
    case WM_KEYDOWN: n = "KEYDOWN"; break; case WM_KEYUP: n = "KEYUP"; break;
    case WM_SYSKEYDOWN: n = "SYSKEYDOWN"; break; case WM_CHAR: n = "CHAR"; break;
    case WM_IME_CHAR: n = "IME_CHAR"; break;
    case WM_IME_STARTCOMPOSITION: n = "IME_START"; break;
    case WM_IME_ENDCOMPOSITION: n = "IME_END"; break;
    case WM_IME_COMPOSITION: n = "IME_COMPOSITION"; break;
    case WM_IME_NOTIFY: n = "IME_NOTIFY"; break; case WM_IME_KEYDOWN: n = "IME_KEYDOWN"; break;
    case WM_IME_SETCONTEXT: n = "IME_SETCONTEXT"; break; case WM_IME_CONTROL: n = "IME_CONTROL"; break;
    case WM_SETFOCUS: n = "SETFOCUS"; break; case WM_KILLFOCUS: n = "KILLFOCUS"; break;
    case WM_INPUTLANGCHANGE: n = "LANGCHANGE"; break; case WM_INPUTLANGCHANGEREQUEST: n = "LANGREQUEST"; break;
    case WM_ACTIVATE: n = "ACTIVATE"; break; case WM_LBUTTONDOWN: n = "LBUTTONDOWN"; break;
    default: return;
  }
  if (m == WM_IME_COMPOSITION) {
    HIMC c = ImmGetContext(h);
    if (c) {
      WCHAR s[64]; int i, k = 0; DWORD which[2] = { GCS_COMPSTR, GCS_RESULTSTR };
      for (i = 0; i < 2; i++) {
        LONG b = ImmGetCompositionStringW(c, which[i], s, sizeof s); int j;
        k += sprintf(extra + k, "%s", i ? " result=" : " comp=");
        for (j = 0; b > 0 && j < b / 2 && j < 20; j++) k += sprintf(extra + k, "%04x ", s[j]);
      }
      ImmReleaseContext(h, c);
    }
  }
  {
    char path[MAX_PATH], cls[64] = ""; SYSTEMTIME t; FILE *f;
    if (!GetEnvironmentVariableA("PUBLIC", path, sizeof path)) return;
    strcat(path, "\\trace.log"); GetClassNameA(h, cls, 64); GetSystemTime(&t);
    f = fopen(path, "a"); if (!f) return;
    fprintf(f, "%02d:%02d:%02d.%03d %lu %s %-15s w=%llx l=%llx %s msgtime=%ld tick=%lu%s\n", t.wHour, t.wMinute, t.wSecond, t.wMilliseconds,
      GetCurrentProcessId(), how, n, (unsigned long long)w, (unsigned long long)l, cls, GetMessageTime(), GetTickCount(), extra);
    fclose(f);
  }
}
__declspec(dllexport) LRESULT CALLBACK Posted(int code, WPARAM w, LPARAM l) {
  if (code == HC_ACTION && w == PM_REMOVE) { MSG *m = (MSG *)l; Line("got ", m->hwnd, m->message, m->wParam, m->lParam); }
  return CallNextHookEx(0, code, w, l);
}
__declspec(dllexport) LRESULT CALLBACK Sent(int code, WPARAM w, LPARAM l) {
  if (code == HC_ACTION) { CWPSTRUCT *m = (CWPSTRUCT *)l; Line("sent", m->hwnd, m->message, m->wParam, m->lParam); }
  return CallNextHookEx(0, code, w, l);
}
#ifdef HOST
static DWORD want, thread;
static BOOL CALLBACK Each(HWND h, LPARAM l) {
  DWORD p, t = GetWindowThreadProcessId(h, &p);
  char c[64] = ""; GetClassNameA(h, c, 64);
  if ((want ? p == want : !strcmp(c, "Notepad")) && IsWindowVisible(h)) { thread = t; return FALSE; }
  return TRUE;
}
int main(int n, char **a) {
  HMODULE d = LoadLibraryA("trace.dll"); MSG m; int i;
  want = atoi(a[1]);
  for (i = 0; i < 1200 && !thread; i++) { EnumWindows(Each, 0); if (!thread) Sleep(50); }
  HHOOK x = SetWindowsHookExA(WH_GETMESSAGE, (HOOKPROC)(void *)GetProcAddress(d, "Posted"), d, thread);
  HHOOK y = SetWindowsHookExA(WH_CALLWNDPROC, (HOOKPROC)(void *)GetProcAddress(d, "Sent"), d, thread);
  printf("trace: thread %lu hooks %p %p error %lu\n", thread, x, y, GetLastError()); fflush(stdout);
  while (GetMessage(&m, 0, 0, 0) > 0) { }
  return 0;
}
#endif
