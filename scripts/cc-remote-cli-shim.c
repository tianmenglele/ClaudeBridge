#define UNICODE
#define _UNICODE
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <shellapi.h>
#include <stdlib.h>

static void append_wchar(wchar_t **buf, size_t *len, size_t *cap, wchar_t ch) {
    if (*len + 2 > *cap) {
        size_t ncap = (*cap == 0) ? 512 : (*cap * 2);
        wchar_t *nbuf = (wchar_t *)HeapReAlloc(GetProcessHeap(), 0, *buf, ncap * sizeof(wchar_t));
        if (!nbuf) ExitProcess(2);
        *buf = nbuf;
        *cap = ncap;
    }
    (*buf)[(*len)++] = ch;
    (*buf)[*len] = L'\0';
}

/* Windows CommandLineToArgvW-compatible argument quoting */
static void append_quoted_arg(wchar_t **buf, size_t *len, size_t *cap, const wchar_t *arg) {
    int need_quote = 0;
    const wchar_t *p;
    if (*arg == L'\0') {
        need_quote = 1;
    } else {
        for (p = arg; *p; ++p) {
            if (*p == L' ' || *p == L'\t' || *p == L'\n' || *p == L'\v' || *p == L'"') {
                need_quote = 1;
                break;
            }
        }
    }
    if (!need_quote) {
        for (p = arg; *p; ++p) append_wchar(buf, len, cap, *p);
        return;
    }
    append_wchar(buf, len, cap, L'"');
    for (p = arg; ; ++p) {
        size_t backslashes = 0;
        while (*p == L'\\') {
            ++p;
            ++backslashes;
        }
        if (*p == L'\0') {
            size_t k;
            for (k = 0; k < backslashes * 2; ++k) append_wchar(buf, len, cap, L'\\');
            break;
        } else if (*p == L'"') {
            size_t k;
            for (k = 0; k < backslashes * 2 + 1; ++k) append_wchar(buf, len, cap, L'\\');
            append_wchar(buf, len, cap, L'"');
        } else {
            size_t k;
            for (k = 0; k < backslashes; ++k) append_wchar(buf, len, cap, L'\\');
            append_wchar(buf, len, cap, *p);
        }
    }
    append_wchar(buf, len, cap, L'"');
}

static wchar_t *read_env_or_default(const wchar_t *name, const wchar_t *fallback) {
    DWORD needed = GetEnvironmentVariableW(name, NULL, 0);
    if (needed == 0) {
        size_t flen = lstrlenW(fallback);
        wchar_t *copy = (wchar_t *)HeapAlloc(GetProcessHeap(), 0, (flen + 1) * sizeof(wchar_t));
        if (!copy) ExitProcess(2);
        CopyMemory(copy, fallback, (flen + 1) * sizeof(wchar_t));
        return copy;
    }
    wchar_t *val = (wchar_t *)HeapAlloc(GetProcessHeap(), 0, (needed + 1) * sizeof(wchar_t));
    if (!val) ExitProcess(2);
    DWORD got = GetEnvironmentVariableW(name, val, needed);
    if (got == 0 || val[0] == L'\0') {
        HeapFree(GetProcessHeap(), 0, val);
        size_t flen = lstrlenW(fallback);
        wchar_t *copy = (wchar_t *)HeapAlloc(GetProcessHeap(), 0, (flen + 1) * sizeof(wchar_t));
        if (!copy) ExitProcess(2);
        CopyMemory(copy, fallback, (flen + 1) * sizeof(wchar_t));
        return copy;
    }
    return val;
}

int WINAPI wWinMain(HINSTANCE hInst, HINSTANCE hPrev, LPWSTR lpCmdLine, int nCmdShow) {
    (void)hInst; (void)hPrev; (void)lpCmdLine; (void)nCmdShow;
    wchar_t *host = read_env_or_default(L"CC_REMOTE_SHIM_HOST", L"");
    if (!host || host[0] == L'\0') {
        HeapFree(GetProcessHeap(), 0, host);
        return 2;
    }
    wchar_t defaultBin[MAX_PATH] = {0};
    DWORD expLen = ExpandEnvironmentStringsW(L"%USERPROFILE%\\.bun\\bin\\cc-remote.exe", defaultBin, MAX_PATH);
    if (expLen == 0 || expLen >= MAX_PATH) {
        lstrcpynW(defaultBin, L"cc-remote.exe", MAX_PATH);
    }
    wchar_t *bin = read_env_or_default(
        L"CC_REMOTE_SHIM_BIN",
        defaultBin
    );

    int argc = 0;
    LPWSTR *argv = CommandLineToArgvW(GetCommandLineW(), &argc);
    if (!argv) {
        HeapFree(GetProcessHeap(), 0, host);
        HeapFree(GetProcessHeap(), 0, bin);
        return 2;
    }

    wchar_t *cmd = (wchar_t *)HeapAlloc(GetProcessHeap(), 0, 512 * sizeof(wchar_t));
    if (!cmd) return 2;
    cmd[0] = L'\0';
    size_t len = 0, cap = 512;

    append_quoted_arg(&cmd, &len, &cap, bin);
    append_wchar(&cmd, &len, &cap, L' ');
    append_quoted_arg(&cmd, &len, &cap, L"--host");
    append_wchar(&cmd, &len, &cap, L' ');
    append_quoted_arg(&cmd, &len, &cap, host);
    append_wchar(&cmd, &len, &cap, L' ');
    append_quoted_arg(&cmd, &len, &cap, L"--cli");

    for (int i = 1; i < argc; ++i) {
        append_wchar(&cmd, &len, &cap, L' ');
        append_quoted_arg(&cmd, &len, &cap, argv[i]);
    }

    STARTUPINFOW si;
    PROCESS_INFORMATION pi;
    ZeroMemory(&si, sizeof(si));
    ZeroMemory(&pi, sizeof(pi));
    si.cb = sizeof(si);
    si.dwFlags = STARTF_USESTDHANDLES;
    si.hStdInput = GetStdHandle(STD_INPUT_HANDLE);
    si.hStdOutput = GetStdHandle(STD_OUTPUT_HANDLE);
    si.hStdError = GetStdHandle(STD_ERROR_HANDLE);

    BOOL ok = CreateProcessW(
        bin,
        cmd,
        NULL,
        NULL,
        TRUE,
        CREATE_NO_WINDOW,
        NULL,
        NULL,
        &si,
        &pi
    );

    DWORD exitCode = 1;
    if (ok) {
        WaitForSingleObject(pi.hProcess, INFINITE);
        GetExitCodeProcess(pi.hProcess, &exitCode);
        CloseHandle(pi.hThread);
        CloseHandle(pi.hProcess);
    }

    LocalFree(argv);
    HeapFree(GetProcessHeap(), 0, cmd);
    HeapFree(GetProcessHeap(), 0, host);
    HeapFree(GetProcessHeap(), 0, bin);
    return (int)exitCode;
}
