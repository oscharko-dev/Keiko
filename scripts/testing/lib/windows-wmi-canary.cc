// Test fixture only. Ask local WMI for exactly the live canary, under the caller's token.
// Only explicit access denials and a withheld CommandLine are negative evidence.
#include <windows.h>
#include <wbemidl.h>
#include <wrl/client.h>
#include <cstdio>
#include <cwchar>

using Microsoft::WRL::ComPtr;

static const char* outcome(HRESULT hr) {
    return hr == E_ACCESSDENIED || hr == static_cast<HRESULT>(WBEM_E_ACCESS_DENIED)
               ? "denied" : "unavailable";
}

static const char* commandLine(IWbemClassObject* process) {
    VARIANT value;
    VariantInit(&value);
    const HRESULT hr = process->Get(L"CommandLine", 0, &value, nullptr, nullptr);
    const char* result = "unavailable";
    if (FAILED(hr)) {
        result = outcome(hr);
    } else if (value.vt == VT_NULL || (value.vt == VT_BSTR && !SysStringLen(value.bstrVal))) {
        result = "redacted";
    } else if (value.vt == VT_BSTR) {
        // Only the synthetic canary suffix may cross stdout for the positive control.
        const wchar_t* suffix = wcsstr(value.bstrVal, L"keiko-canary-");
        if (suffix && wcslen(suffix) == 45 && wcsspn(suffix + 13, L"0123456789abcdef") == 32)
            std::printf("\ncanary-token=%ls\n", suffix);
        result = "readable";
    }
    VariantClear(&value);
    return result;
}

static const char* query(DWORD pid) {
    ComPtr<IWbemLocator> locator;
    if (FAILED(CoCreateInstance(CLSID_WbemLocator, nullptr, CLSCTX_INPROC_SERVER,
                                IID_PPV_ARGS(&locator)))) return "unavailable";
    ComPtr<IWbemServices> services;
    BSTR space = SysAllocString(L"ROOT\\CIMV2");
    if (!space) return "unavailable";
    HRESULT hr = locator->ConnectServer(space, nullptr, nullptr, nullptr, 0, nullptr, nullptr, &services);
    SysFreeString(space);
    if (FAILED(hr)) return outcome(hr);
    if (FAILED(CoSetProxyBlanket(services.Get(), RPC_C_AUTHN_WINNT, RPC_C_AUTHZ_NONE, nullptr,
                                 RPC_C_AUTHN_LEVEL_CALL, RPC_C_IMP_LEVEL_IMPERSONATE,
                                 nullptr, EOAC_NONE))) return "unavailable";

    wchar_t filter[96];
    if (swprintf_s(filter, L"SELECT CommandLine FROM Win32_Process WHERE ProcessId=%lu", pid) < 0)
        return "unavailable";
    ComPtr<IEnumWbemClassObject> rows;
    BSTR language = SysAllocString(L"WQL");
    BSTR statement = SysAllocString(filter);
    hr = language && statement
        ? services->ExecQuery(language, statement, WBEM_FLAG_FORWARD_ONLY | WBEM_FLAG_RETURN_IMMEDIATELY,
                              nullptr, &rows)
        : E_OUTOFMEMORY;
    SysFreeString(statement);
    SysFreeString(language);
    if (FAILED(hr)) return outcome(hr);

    ULONG count = 0;
    ComPtr<IWbemClassObject> process;
    hr = rows->Next(10000, 1, process.GetAddressOf(), &count);
    if (FAILED(hr)) return outcome(hr);
    if (hr != S_OK || count != 1 || !process) return "unavailable";
    return commandLine(process.Get());
}

int wmain(int argc, wchar_t** argv) {
    if (argc != 2 || !*argv[1] || wcsspn(argv[1], L"0123456789") != wcslen(argv[1])) return 2;
    const DWORD pid = wcstoul(argv[1], nullptr, 10);
    if (!pid || pid == MAXDWORD || FAILED(CoInitializeEx(nullptr, COINIT_MULTITHREADED))) return 2;
    const char* result = query(pid);
    CoUninitialize();
    std::printf("\ncanary-wmi=%s\n", result);
    return std::fflush(stdout) == 0 ? 0 : 1;
}
