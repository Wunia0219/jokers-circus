"""Read Windows counters for the dedicated child only; no external packages."""
import ctypes as c, ctypes.wintypes as w, json, sys
k=c.WinDLL("kernel32",use_last_error=True)
p=c.WinDLL("psapi",use_last_error=True)
class Counters(c.Structure):
    _fields_=[("cb",w.DWORD),("faults",w.DWORD)]+[(key,c.c_size_t) for key in
        ("peakWS","ws","peakPaged","paged","peakNP","np","commit","peakCommit","private")]
k.OpenProcess.argtypes=[w.DWORD,w.BOOL,w.DWORD];k.OpenProcess.restype=w.HANDLE
k.CloseHandle.argtypes=[w.HANDLE]
k.GetProcessTimes.argtypes=[w.HANDLE]+[c.POINTER(w.FILETIME)]*4
p.GetProcessMemoryInfo.argtypes=[w.HANDLE,c.POINTER(Counters),w.DWORD]
h=k.OpenProcess(0x410,False,int(sys.argv[1]))
if not h: raise c.WinError(c.get_last_error())
try:
    times=[w.FILETIME() for _ in range(4)]
    m=Counters();m.cb=c.sizeof(m)
    if not k.GetProcessTimes(h,*map(c.byref,times)) or not p.GetProcessMemoryInfo(h,c.byref(m),m.cb): raise c.WinError(c.get_last_error())
    print(json.dumps(dict(cpuMs=sum((t.dwHighDateTime<<32)+t.dwLowDateTime for t in times[2:])/10000,
        workingSet=m.ws,peakWorkingSet=m.peakWS,privateBytes=m.private)))
finally: k.CloseHandle(h)
