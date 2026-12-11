// Windows Job Object process cage (JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE) and
// zero-PowerShell Win32 process inspection & broken-parent-chain orphan sweep.
//
// Zero third-party npm dependencies: compiles a tiny native-speed C# P/Invoke
// helper once into os.tmpdir() using Windows' built-in .NET Framework csc.exe,
// with graceful fallback when running on non-Windows or stripped environments.
import { execFile, spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { lstat, mkdir, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { constants as osConstants, freemem, homedir, setPriority, tmpdir, totalmem } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { FALLBACK_PROXY_ENV_KEY, PROXY_ENV_KEY, TARGET_ENV_KEYS } from './cli-proxy.mjs';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { DEFAULT_MIN_FREE_MEMORY_MB, defaultMaxGlobalRunning } from './config.mjs';

const execFileAsync = promisify(execFile);

const HELPER_TIMEOUT_MS = 15000;
const CAGE_READY_TIMEOUT_MS = 8000;
const EXCLUSIVE_WAIT_TIMEOUT_MS = 15000;
const EXCLUSIVE_TIMEOUT_CODE = 'worker-cage-exclusive-timeout';

const CSHARP_HELPER_SOURCE = String.raw`
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;

internal static class Program {
  private const uint SYNCHRONIZE = 0x00100000;
  private const uint PROCESS_TERMINATE = 0x0001;
  private const uint PROCESS_VM_READ = 0x0010;
  private const uint PROCESS_SET_QUOTA = 0x0100;
  private const uint PROCESS_SET_INFORMATION = 0x0200;
  private const uint PROCESS_QUERY_INFORMATION = 0x0400;
  private const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
  private const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;
  private const uint JOB_OBJECT_LIMIT_ACTIVE_PROCESS = 0x00000008;
  private const uint JOB_OBJECT_LIMIT_PRIORITY_CLASS = 0x00000020;
  private const uint JOB_OBJECT_LIMIT_SCHEDULING_CLASS = 0x00000080;
  private const uint JOB_OBJECT_LIMIT_JOB_MEMORY = 0x00000200;
  private const uint IDLE_PRIORITY_CLASS = 0x00000040;
  private const uint BELOW_NORMAL_PRIORITY_CLASS = 0x00004000;
  private const int ProcessIoPriority = 33;
  private const int ProcessPagePriority = 39;
  private const int ProcessMemoryPriority = 0;
  private const int ProcessPowerThrottling = 4;
  private const uint CPU_HARD_CAP = 0x1 | 0x4;
  private const uint JOB_CONFIGURE_ACCESS = 0x1 | 0x2 | 0x4; // Assign, set attributes, query.
  private const uint MUTEX_MODIFY_STATE = 0x1;
  private const uint GENERIC_WRITE = 0x40000000;
  private const uint CREATE_ALWAYS = 2;
  private const uint FILE_ATTRIBUTE_NORMAL = 0x80;
  private const int ERROR_FILE_NOT_FOUND = 2;
  private const int ERROR_ACCESS_DENIED = 5;
  private const int ERROR_NO_MORE_FILES = 18;
  private const int ERROR_INVALID_PARAMETER = 87;
  private const int ERROR_ALREADY_EXISTS = 183;
  private const string JOB_DACL = "D:P(A;;GA;;;SY)(A;;GA;;;BA)(A;;0x7;;;AU)";
  private const string MUTEX_DACL = "D:P(A;;GA;;;SY)(A;;GA;;;BA)(A;;0x00100001;;;AU)";
  // Authenticated users can create SQLite files and journals and modify inherited
  // entries, while the application directory itself cannot be deleted by that grant.
  private const string ADMISSION_DACL = "D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;;0x1201bf;;;AU)(A;OICIIO;0x1301bf;;;AU)";
  private const uint CREATE_SUSPENDED = 0x00000004;
  private const uint CREATE_NO_WINDOW = 0x08000000;
  private const uint EXTENDED_STARTUPINFO_PRESENT = 0x00080000;
  private const int PROC_THREAD_ATTRIBUTE_JOB_LIST = 0x2000D;
  private const uint TH32CS_SNAPPROCESS = 0x00000002;
  private const uint INFINITE = 0xFFFFFFFF;
  private static readonly IntPtr INVALID_HANDLE_VALUE = new IntPtr(-1);

  [StructLayout(LayoutKind.Sequential)]
  private struct SECURITY_ATTRIBUTES {
    public int length;
    public IntPtr descriptor;
    [MarshalAs(UnmanagedType.Bool)] public bool inherit;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct PROCESS_BASIC_INFORMATION {
    public IntPtr ExitStatus;
    public IntPtr PebBaseAddress;
    public IntPtr AffinityMask;
    public IntPtr BasePriority;
    public IntPtr UniqueProcessId;
    public IntPtr InheritedFromUniqueProcessId;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct JOBOBJECT_BASIC_LIMIT_INFORMATION {
    public long PerProcessUserTimeLimit;
    public long PerJobUserTimeLimit;
    public uint LimitFlags;
    public UIntPtr MinimumWorkingSetSize;
    public UIntPtr MaximumWorkingSetSize;
    public uint ActiveProcessLimit;
    public UIntPtr Affinity;
    public uint PriorityClass;
    public uint SchedulingClass;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct IO_COUNTERS {
    public ulong ReadOperationCount;
    public ulong WriteOperationCount;
    public ulong OtherOperationCount;
    public ulong ReadTransferCount;
    public ulong WriteTransferCount;
    public ulong OtherTransferCount;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION {
    public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
    public IO_COUNTERS IoInfo;
    public UIntPtr ProcessMemoryLimit;
    public UIntPtr JobMemoryLimit;
    public UIntPtr PeakProcessMemoryUsed;
    public UIntPtr PeakJobMemoryUsed;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct JOBOBJECT_CPU_RATE_CONTROL_INFORMATION {
    public uint ControlFlags;
    public uint CpuRate;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct STARTUPINFOEX {
    public int cb;
    public IntPtr reserved, desktop, title;
    public uint x, y, xSize, ySize, xChars, yChars, fill, flags;
    public short show, reservedCount;
    public IntPtr reservedBytes, stdin, stdout, stderr;
    public IntPtr attributes;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct PROCESS_INFORMATION {
    public IntPtr process, thread;
    public int pid, tid;
  }

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  private struct PROCESSENTRY32W {
    public uint dwSize;
    public uint cntUsage;
    public uint th32ProcessID;
    public IntPtr th32DefaultHeapID;
    public uint th32ModuleID;
    public uint cntThreads;
    public uint th32ParentProcessID;
    public int pcPriClassBase;
    public uint dwFlags;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)]
    public string szExeFile;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct MEMORY_PRIORITY_INFORMATION {
    public uint MemoryPriority;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct PROCESS_POWER_THROTTLING_STATE {
    public uint Version;
    public uint ControlMask;
    public uint StateMask;
  }

  [DllImport("ntdll.dll")]
  private static extern int NtQueryInformationProcess(
    IntPtr hProcess, int pic, ref PROCESS_BASIC_INFORMATION pbi, int cb, out int retLen);

  [DllImport("ntdll.dll")]
  private static extern int NtSetInformationProcess(
    IntPtr hProcess, int pic, ref int value, int cb);

  [DllImport("ntdll.dll")]
  private static extern int NtQueryInformationProcess(
    IntPtr hProcess, int pic, out int value, int cb, out int retLen);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern IntPtr OpenProcess(uint access, bool inherit, int pid);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool CloseHandle(IntPtr h);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool GetProcessTimes(
    IntPtr hProcess, out long creationTime, out long exitTime, out long kernelTime, out long userTime);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern IntPtr CreateJobObjectW(IntPtr lpJobAttributes, string lpName);

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern IntPtr CreateJobObjectW(ref SECURITY_ATTRIBUTES attributes, string name);

  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern bool ConvertStringSecurityDescriptorToSecurityDescriptorW(
    string sddl, uint revision, out IntPtr descriptor, IntPtr size);

  [DllImport("kernel32.dll")]
  private static extern IntPtr LocalFree(IntPtr memory);

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern IntPtr CreateMutexExW(ref SECURITY_ATTRIBUTES attributes, string name, uint flags, uint access);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool ReleaseMutex(IntPtr mutex);

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern bool CreateDirectoryW(string path, ref SECURITY_ATTRIBUTES attributes);

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern SafeFileHandle CreateFileW(string path, uint access, uint share, IntPtr security,
    uint disposition, uint flags, IntPtr template);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool SetInformationJobObject(
    IntPtr hJob, int infoClass, ref JOBOBJECT_EXTENDED_LIMIT_INFORMATION info, int cb);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool SetInformationJobObject(
    IntPtr hJob, int infoClass, ref JOBOBJECT_CPU_RATE_CONTROL_INFORMATION info, int cb);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool QueryInformationJobObject(IntPtr hJob, int infoClass,
    out JOBOBJECT_CPU_RATE_CONTROL_INFORMATION info, int cb, IntPtr returned);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool QueryInformationJobObject(IntPtr hJob, int infoClass,
    out JOBOBJECT_EXTENDED_LIMIT_INFORMATION info, int cb, IntPtr returned);

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern IntPtr OpenJobObjectW(uint access, bool inherit, string name);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool IsProcessInJob(IntPtr process, IntPtr job, out bool inJob);


  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern uint GetPriorityClass(IntPtr process);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool SetPriorityClass(IntPtr process, uint priorityClass);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool SetProcessInformation(
    IntPtr hProcess, int ProcessInformationClass, ref MEMORY_PRIORITY_INFORMATION info, int cb);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool SetProcessInformation(
    IntPtr hProcess, int ProcessInformationClass, ref PROCESS_POWER_THROTTLING_STATE info, int cb);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool TerminateProcess(IntPtr process, uint exitCode);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, uint flags, ref IntPtr size);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool UpdateProcThreadAttribute(IntPtr list, uint flags, IntPtr attribute, IntPtr value,
    IntPtr size, IntPtr previous, IntPtr returned);

  [DllImport("kernel32.dll")]
  private static extern void DeleteProcThreadAttributeList(IntPtr list);

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern bool CreateProcessW(string app, StringBuilder command, IntPtr processSecurity,
    IntPtr threadSecurity, bool inherit, uint flags, IntPtr env, string cwd,
    ref STARTUPINFOEX startup, out PROCESS_INFORMATION child);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern uint ResumeThread(IntPtr thread);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool ReadProcessMemory(
    IntPtr hProcess, IntPtr baseAddr, byte[] buf, int size, out IntPtr read);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool IsWow64Process(IntPtr hProcess, out bool wow64Process);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern IntPtr CreateToolhelp32Snapshot(uint dwFlags, uint th32ProcessID);

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern bool Process32FirstW(IntPtr hSnapshot, ref PROCESSENTRY32W lppe);

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern bool Process32NextW(IntPtr hSnapshot, ref PROCESSENTRY32W lppe);

  private static bool SetCpuRate(IntPtr job, uint rate) {
    JOBOBJECT_CPU_RATE_CONTROL_INFORMATION cpu = new JOBOBJECT_CPU_RATE_CONTROL_INFORMATION();
    cpu.ControlFlags = CPU_HARD_CAP;
    cpu.CpuRate = rate;
    return SetInformationJobObject(job, 15, ref cpu, Marshal.SizeOf(cpu));
  }

  private static JOBOBJECT_CPU_RATE_CONTROL_INFORMATION ReadCpuRate(IntPtr job) {
    JOBOBJECT_CPU_RATE_CONTROL_INFORMATION cpu = new JOBOBJECT_CPU_RATE_CONTROL_INFORMATION();
    if (job != IntPtr.Zero)
      QueryInformationJobObject(job, 15, out cpu, Marshal.SizeOf(cpu), IntPtr.Zero);
    return cpu;
  }

  private static SECURITY_ATTRIBUTES ObjectSecurity(string sddl) {
    SECURITY_ATTRIBUTES attributes = new SECURITY_ATTRIBUTES();
    attributes.length = Marshal.SizeOf(attributes);
    if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl, 1, out attributes.descriptor, IntPtr.Zero))
      throw new Win32Exception(Marshal.GetLastWin32Error());
    return attributes;
  }

  private static string ExtendedPath(string file) {
    file = file.Replace('/', '\\');
    if (file.StartsWith(@"\\?\", StringComparison.Ordinal)) return file;
    return file.StartsWith(@"\\", StringComparison.Ordinal) ? @"\\?\UNC\" + file.Substring(2) : @"\\?\" + file;
  }

  private static int RunAdmissionDirectory(string isolatedBase, bool locateOnly) {
    string baseDirectory = isolatedBase ?? Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData);
    if (String.IsNullOrEmpty(baseDirectory)) throw new IOException("CommonApplicationData is unavailable.");
    string directory = Path.Combine(baseDirectory, "FutureAide.WorkerAdmission.v2");
    if (!locateOnly) {
      SECURITY_ATTRIBUTES security = ObjectSecurity(ADMISSION_DACL);
      try {
        if (!CreateDirectoryW(ExtendedPath(directory), ref security)) {
          int error = Marshal.GetLastWin32Error();
          if (error != ERROR_ALREADY_EXISTS) throw new Win32Exception(error);
        }
      } finally { LocalFree(security.descriptor); }
    }
    Console.OutputEncoding = new UTF8Encoding(false);
    Console.WriteLine(directory);
    return 0;
  }

  private static IntPtr OpenSharedJob(string name, uint rate, out int error) {
    IntPtr gate = IntPtr.Zero, job = IntPtr.Zero;
    bool held = false;
    error = 0;
    try {
      SECURITY_ATTRIBUTES mutexSecurity = ObjectSecurity(MUTEX_DACL);
      try {
        gate = CreateMutexExW(ref mutexSecurity, name + ".configure", 0, SYNCHRONIZE | MUTEX_MODIFY_STATE);
        if (gate == IntPtr.Zero) { error = Marshal.GetLastWin32Error(); return IntPtr.Zero; }
      } finally { LocalFree(mutexSecurity.descriptor); }
      uint wait = WaitForSingleObject(gate, 2000);
      held = wait == 0 || wait == 0x80; // WAIT_OBJECT_0 or WAIT_ABANDONED.
      if (!held) { error = wait == 258 ? 1460 : Marshal.GetLastWin32Error(); return IntPtr.Zero; }
      job = OpenJobObjectW(JOB_CONFIGURE_ACCESS, false, name);
      if (job == IntPtr.Zero && Marshal.GetLastWin32Error() == ERROR_FILE_NOT_FOUND) {
        SECURITY_ATTRIBUTES jobSecurity = ObjectSecurity(JOB_DACL);
        try {
          job = CreateJobObjectW(ref jobSecurity, name);
          if (job == IntPtr.Zero) { error = Marshal.GetLastWin32Error(); return IntPtr.Zero; }
        } finally { LocalFree(jobSecurity.descriptor); }
      }
      if (job == IntPtr.Zero) { error = Marshal.GetLastWin32Error(); return IntPtr.Zero; }
      // Reuse a live aggregate Job from the previous version without its common
      // IDLE limit. Each private tree constrains its own process priority.
      JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
      if (!QueryInformationJobObject(job, 9, out limits, Marshal.SizeOf(limits), IntPtr.Zero)) {
        error = Marshal.GetLastWin32Error();
        return IntPtr.Zero;
      }
      if ((limits.BasicLimitInformation.LimitFlags & JOB_OBJECT_LIMIT_PRIORITY_CLASS) != 0) {
        limits.BasicLimitInformation.LimitFlags &= ~JOB_OBJECT_LIMIT_PRIORITY_CLASS;
        limits.BasicLimitInformation.PriorityClass = 0;
        if (!SetInformationJobObject(job, 9, ref limits, Marshal.SizeOf(limits))) {
          error = Marshal.GetLastWin32Error();
          return IntPtr.Zero;
        }
      }
      JOBOBJECT_CPU_RATE_CONTROL_INFORMATION current = ReadCpuRate(job);
      // A new profile can tighten the cap. It cannot loosen a live job.
      if ((current.ControlFlags != CPU_HARD_CAP || current.CpuRate > rate) && !SetCpuRate(job, rate)) {
        error = Marshal.GetLastWin32Error();
        return IntPtr.Zero;
      }
      return job;
    } catch (Win32Exception failure) {
      error = failure.NativeErrorCode;
      return IntPtr.Zero;
    } finally {
      if (error != 0 && job != IntPtr.Zero) CloseHandle(job);
      if (held) ReleaseMutex(gate);
      if (gate != IntPtr.Zero) CloseHandle(gate);
    }
  }

  private static JOBOBJECT_EXTENDED_LIMIT_INFORMATION TreeLimits(
      uint maximumProcesses, ulong memoryBytes, uint priorityClass, uint schedulingClass) {
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
    info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    if (maximumProcesses == 0) return info;
    info.BasicLimitInformation.LimitFlags |= JOB_OBJECT_LIMIT_ACTIVE_PROCESS
      | JOB_OBJECT_LIMIT_PRIORITY_CLASS | JOB_OBJECT_LIMIT_SCHEDULING_CLASS;
    info.BasicLimitInformation.ActiveProcessLimit = maximumProcesses;
    info.BasicLimitInformation.PriorityClass = priorityClass;
    info.BasicLimitInformation.SchedulingClass = schedulingClass;
    if (UIntPtr.Size == 8 || memoryBytes <= uint.MaxValue) {
      info.BasicLimitInformation.LimitFlags |= JOB_OBJECT_LIMIT_JOB_MEMORY;
      info.JobMemoryLimit = new UIntPtr(memoryBytes);
    }
    return info;
  }

  private static void TrySetIoPriority(IntPtr hProcess, int ioPriority) {
    try {
      int value = ioPriority;
      int status = NtSetInformationProcess(hProcess, ProcessIoPriority, ref value, sizeof(int));
      if (status < 0 && ioPriority == 0) {
        value = 1;
        NtSetInformationProcess(hProcess, ProcessIoPriority, ref value, sizeof(int));
      }
    } catch { }
  }

  private static void TrySetMemoryPriority(IntPtr hProcess, uint memoryPriority) {
    try {
      MEMORY_PRIORITY_INFORMATION info = new MEMORY_PRIORITY_INFORMATION();
      info.MemoryPriority = memoryPriority;
      SetProcessInformation(hProcess, ProcessMemoryPriority, ref info, Marshal.SizeOf(info));
    } catch (EntryPointNotFoundException) {
    } catch { }
  }

  private static void TrySetPowerThrottling(IntPtr hProcess, bool enableEcoQos) {
    try {
      PROCESS_POWER_THROTTLING_STATE info = new PROCESS_POWER_THROTTLING_STATE();
      info.Version = 1;
      info.ControlMask = 1;
      info.StateMask = enableEcoQos ? 1u : 0u;
      SetProcessInformation(hProcess, ProcessPowerThrottling, ref info, Marshal.SizeOf(info));
    } catch (EntryPointNotFoundException) {
    } catch { }
  }

  private static void ApplyWorkerResourcePriorities(IntPtr hProcess, string tier) {
    if (hProcess == IntPtr.Zero) return;
    int ioPriority = tier == "low" ? 0 : 1;
    uint memoryPriority = tier == "high" ? 3u : tier == "normal" ? 2u : 1u;
    bool enableEcoQos = tier != "high";
    TrySetIoPriority(hProcess, ioPriority);
    TrySetMemoryPriority(hProcess, memoryPriority);
    TrySetPowerThrottling(hProcess, enableEcoQos);
  }

  private static string CageStatus(IntPtr worker, IntPtr shared, IntPtr leaf, int sharedError, int treeError, int splitError) {
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
    if (leaf != IntPtr.Zero) QueryInformationJobObject(leaf, 9, out limits, Marshal.SizeOf(limits), IntPtr.Zero);
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION sharedLimits = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
    if (shared != IntPtr.Zero) QueryInformationJobObject(shared, 9, out sharedLimits, Marshal.SizeOf(sharedLimits), IntPtr.Zero);
    JOBOBJECT_CPU_RATE_CONTROL_INFORMATION cpu = ReadCpuRate(shared != IntPtr.Zero ? shared : leaf);
    string mode = shared != IntPtr.Zero ? "aggregate" : leaf != IntPtr.Zero && splitError == 0 ? "split" : "single-tree";
    return "READY\t" + mode + "\t" + (leaf != IntPtr.Zero ? 1 : 0) + "\t" + sharedError + "\t" + treeError + "\t"
      + splitError + "\t" + cpu.ControlFlags + "\t" + cpu.CpuRate + "\t" + GetPriorityClass(worker) + "\t"
      + limits.BasicLimitInformation.LimitFlags + "\t" + limits.BasicLimitInformation.ActiveProcessLimit + "\t"
      + limits.JobMemoryLimit.ToUInt64() + "\t" + IntPtr.Size + "\t" + Marshal.SizeOf(limits) + "\t"
      + Marshal.OffsetOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION), "JobMemoryLimit").ToInt64() + "\t"
      + sharedLimits.BasicLimitInformation.LimitFlags + "\t" + sharedLimits.BasicLimitInformation.PriorityClass + "\t"
      + limits.BasicLimitInformation.PriorityClass + "\t" + limits.BasicLimitInformation.SchedulingClass;
  }

  private static string QuoteArg(string value) {
    StringBuilder result = new StringBuilder("\"");
    int backslashes = 0;
    foreach (char c in value) {
      if (c == '\\') { backslashes++; continue; }
      if (c == '"') result.Append('\\', backslashes + 1);
      result.Append('\\', backslashes);
      result.Append(c);
      backslashes = 0;
    }
    return result.Append('\\', backslashes * 2).Append('"').ToString();
  }

  private static int CreateWorker(string exe, string script, string directory, IntPtr[] jobs, uint priorityClass,
      out PROCESS_INFORMATION child) {
    STARTUPINFOEX startup = new STARTUPINFOEX();
    uint flags = CREATE_NO_WINDOW | CREATE_SUSPENDED | priorityClass;
    child = new PROCESS_INFORMATION();
    IntPtr size = IntPtr.Zero, handles = IntPtr.Zero;
    bool initialized = false;
    try {
      if (jobs.Length > 0) {
        InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref size);
        if (size == IntPtr.Zero) return Marshal.GetLastWin32Error();
        startup.attributes = Marshal.AllocHGlobal(size);
        if (!InitializeProcThreadAttributeList(startup.attributes, 1, 0, ref size)) return Marshal.GetLastWin32Error();
        initialized = true;
        handles = Marshal.AllocHGlobal(jobs.Length * IntPtr.Size);
        for (int i = 0; i < jobs.Length; i++) Marshal.WriteIntPtr(handles, i * IntPtr.Size, jobs[i]);
        if (!UpdateProcThreadAttribute(startup.attributes, 0, new IntPtr(PROC_THREAD_ATTRIBUTE_JOB_LIST), handles,
            new IntPtr(jobs.Length * IntPtr.Size), IntPtr.Zero, IntPtr.Zero)) return Marshal.GetLastWin32Error();
        flags |= EXTENDED_STARTUPINFO_PRESENT;
      }
      startup.cb = Marshal.SizeOf(startup) - (jobs.Length == 0 ? IntPtr.Size : 0);
      StringBuilder command = new StringBuilder(QuoteArg(exe) + " " + QuoteArg(script) + " --turn " + QuoteArg(directory));
      return CreateProcessW(exe, command, IntPtr.Zero, IntPtr.Zero, false, flags, IntPtr.Zero, null, ref startup, out child)
        ? 0 : Marshal.GetLastWin32Error();
    } finally {
      if (initialized) DeleteProcThreadAttributeList(startup.attributes);
      if (startup.attributes != IntPtr.Zero) Marshal.FreeHGlobal(startup.attributes);
      if (handles != IntPtr.Zero) Marshal.FreeHGlobal(handles);
    }
  }

  private static IntPtr NewTree(string name, uint count, ulong memory, uint priorityClass, uint schedulingClass, out int error) {
    IntPtr job = CreateJobObjectW(IntPtr.Zero, name);
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits = TreeLimits(count, memory, priorityClass, schedulingClass);
    error = 0;
    if (job != IntPtr.Zero && SetInformationJobObject(job, 9, ref limits, Marshal.SizeOf(limits))) return job;
    error = Marshal.GetLastWin32Error();
    if (job != IntPtr.Zero) CloseHandle(job);
    return IntPtr.Zero;
  }

  private static int RunLaunch(string sharedName, string treeName, uint rate, uint count, ulong memory, uint splitRate,
      string tier, string exe, string script, string directory) {
    uint priorityClass = tier == "high" ? BELOW_NORMAL_PRIORITY_CLASS : IDLE_PRIORITY_CLASS;
    uint schedulingClass = tier == "high" ? 4u : tier == "normal" ? 2u : 0u;
    int sharedError, treeError, splitError = 0;
    IntPtr shared = OpenSharedJob(sharedName, rate, out sharedError);
    IntPtr tree = NewTree(treeName, count, memory, priorityClass, schedulingClass, out treeError);
    PROCESS_INFORMATION child = new PROCESS_INFORMATION();
    try {
      if (shared != IntPtr.Zero && tree != IntPtr.Zero) {
        // Assign during creation with the aggregate Job first. Assigning an
        // already-running process to a populated Job can terminate the process.
        sharedError = CreateWorker(exe, script, directory, new IntPtr[] { shared, tree }, priorityClass, out child);
      }
      if (child.process == IntPtr.Zero && tree != IntPtr.Zero) {
        if (shared != IntPtr.Zero) {
          CloseHandle(shared);
          shared = IntPtr.Zero;
          // The first creation can associate the tree with its parent before the
          // OS refuses the child. Create a fresh private object for the fallback.
          CloseHandle(tree);
          tree = NewTree(treeName + ".split", count, memory, priorityClass, schedulingClass, out treeError);
          treeName += ".split";
        }
        if (tree != IntPtr.Zero) {
          if (!SetCpuRate(tree, splitRate)) splitError = Marshal.GetLastWin32Error();
          treeError = CreateWorker(exe, script, directory, new IntPtr[] { tree }, priorityClass, out child);
        }
      }
      if (child.process == IntPtr.Zero) {
        if (tree != IntPtr.Zero) { CloseHandle(tree); tree = IntPtr.Zero; }
        if (shared != IntPtr.Zero) { CloseHandle(shared); shared = IntPtr.Zero; }
        int launchError = CreateWorker(exe, script, directory, new IntPtr[0], priorityClass, out child);
        if (launchError != 0) { Console.Error.WriteLine("CreateProcessW failed: " + launchError); return 2; }
      }
      ApplyWorkerResourcePriorities(child.process, tier);
      string status = CageStatus(child.process, shared, tree, sharedError, treeError, splitError);
      int holder = Process.GetCurrentProcess().Id;
      string readyPath = ExtendedPath(Path.Combine(directory, "worker-job.ready"));
      using (SafeFileHandle ready = CreateFileW(readyPath, GENERIC_WRITE, 0, IntPtr.Zero, CREATE_ALWAYS,
          FILE_ATTRIBUTE_NORMAL, IntPtr.Zero)) {
        if (ready.IsInvalid) throw new Win32Exception(Marshal.GetLastWin32Error());
        using (StreamWriter writer = new StreamWriter(new FileStream(ready, FileAccess.Write))) {
          writer.WriteLine(holder);
          writer.WriteLine(sharedName);
          writer.WriteLine(treeName);
          writer.WriteLine(status);
        }
      }
      if (ResumeThread(child.thread) == uint.MaxValue) return 3;
      Console.Out.WriteLine("LAUNCHED\t" + child.pid);
      Console.Out.Flush();
      WaitForSingleObject(child.process, INFINITE);
      return 0;
    } finally {
      if (child.thread != IntPtr.Zero) CloseHandle(child.thread);
      if (child.process != IntPtr.Zero) {
        if (WaitForSingleObject(child.process, 0) != 0) TerminateProcess(child.process, 1);
        CloseHandle(child.process);
      }
      if (tree != IntPtr.Zero) CloseHandle(tree); // The private tree alone has KILL_ON_JOB_CLOSE.
      if (shared != IntPtr.Zero) CloseHandle(shared);
    }
  }

  private static int RunCage(int workerPid, string tier) {
    IntPtr hWorker = OpenProcess(
      SYNCHRONIZE | PROCESS_SET_QUOTA | PROCESS_TERMINATE | PROCESS_QUERY_LIMITED_INFORMATION,
      false,
      workerPid);
    if (hWorker == IntPtr.Zero) {
      Console.Error.WriteLine("OpenProcess failed: " + Marshal.GetLastWin32Error());
      return 2;
    }
    long cTime, eTime, kTime, uTime;
    if (!GetProcessTimes(hWorker, out cTime, out eTime, out kTime, out uTime) || eTime != 0) {
      CloseHandle(hWorker);
      Console.Error.WriteLine("Worker already exited");
      return 2;
    }
    IntPtr hJob = CreateJobObjectW(IntPtr.Zero, null);
    if (hJob == IntPtr.Zero) {
      int err = Marshal.GetLastWin32Error();
      CloseHandle(hWorker);
      Console.Error.WriteLine("CreateJobObjectW failed: " + err);
      return 3;
    }
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
    info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    if (!SetInformationJobObject(hJob, 9, ref info, Marshal.SizeOf(info))) {
      int err = Marshal.GetLastWin32Error();
      CloseHandle(hJob);
      CloseHandle(hWorker);
      Console.Error.WriteLine("SetInformationJobObject failed: " + err);
      return 4;
    }
    if (!AssignProcessToJobObject(hJob, hWorker)) {
      int err = Marshal.GetLastWin32Error();
      CloseHandle(hJob);
      CloseHandle(hWorker);
      Console.Error.WriteLine("AssignProcessToJobObject failed: " + err);
      return 5;
    }
    if (!String.IsNullOrEmpty(tier)) {
      IntPtr hInfo = OpenProcess(PROCESS_SET_INFORMATION, false, workerPid);
      if (hInfo != IntPtr.Zero) {
        try {
          SetPriorityClass(hInfo, tier == "high" ? BELOW_NORMAL_PRIORITY_CLASS : IDLE_PRIORITY_CLASS);
          ApplyWorkerResourcePriorities(hInfo, tier);
        } finally {
          CloseHandle(hInfo);
        }
      }
    }
    Console.Out.WriteLine("READY");
    Console.Out.Flush();
    WaitForSingleObject(hWorker, INFINITE);
    CloseHandle(hJob);
    CloseHandle(hWorker);
    return 0;
  }

  private static int RunLowerBackground(int pid) {
    IntPtr h = OpenProcess(PROCESS_SET_INFORMATION | PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
    if (h == IntPtr.Zero) return 1;
    try {
      SetPriorityClass(h, BELOW_NORMAL_PRIORITY_CLASS);
      TrySetIoPriority(h, 1);
      TrySetMemoryPriority(h, 3u);
      return 0;
    } finally {
      CloseHandle(h);
    }
  }

  private static int RunQueryPriorities(int pid) {
    IntPtr h = OpenProcess(PROCESS_QUERY_INFORMATION | PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
    if (h == IntPtr.Zero) h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
    if (h == IntPtr.Zero) return 1;
    try {
      uint priorityClass = GetPriorityClass(h);
      if (priorityClass == 0) return 1;
      int ioPriority = -1, pagePriority = -1, retLen;
      if (NtQueryInformationProcess(h, ProcessIoPriority, out ioPriority, sizeof(int), out retLen) < 0) ioPriority = -1;
      if (NtQueryInformationProcess(h, ProcessPagePriority, out pagePriority, sizeof(int), out retLen) < 0) pagePriority = -1;
      Console.Out.WriteLine(priorityClass.ToString() + "\t" + ioPriority.ToString() + "\t" + pagePriority.ToString());
      return 0;
    } finally {
      CloseHandle(h);
    }
  }

  private static int RunJobMember(string name, int pid) {
    IntPtr job = OpenJobObjectW(0x0004, false, name);
    IntPtr proc = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
    try {
      bool member = false;
      if (proc == IntPtr.Zero || job == IntPtr.Zero || !IsProcessInJob(proc, job, out member)) return 2;
      JOBOBJECT_CPU_RATE_CONTROL_INFORMATION cpu = ReadCpuRate(job);
      Console.Out.WriteLine((member ? 1 : 0) + "\t" + cpu.ControlFlags + "\t" + cpu.CpuRate + "\t" + GetPriorityClass(proc));
      return 0;
    } finally {
      if (proc != IntPtr.Zero) CloseHandle(proc);
      if (job != IntPtr.Zero) CloseHandle(job);
    }
  }

  private static int RunProcInfo(int pid) {
    IntPtr hProc = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
    if (hProc == IntPtr.Zero) return 1;
    try {
      long createTime, exitTime, kernelTime, userTime;
      if (!GetProcessTimes(hProc, out createTime, out exitTime, out kernelTime, out userTime)) return 1;
      if (createTime <= 0 || exitTime != 0) return 1;
      PROCESS_BASIC_INFORMATION pbi = new PROCESS_BASIC_INFORMATION();
      int retLen;
      long ppid = 0;
      if (NtQueryInformationProcess(hProc, 0, ref pbi, Marshal.SizeOf(pbi), out retLen) == 0) {
        ppid = pbi.InheritedFromUniqueProcessId.ToInt64();
      }
      Console.Out.WriteLine(createTime.ToString() + "\t" + ppid.ToString());
      return 0;
    } finally {
      CloseHandle(hProc);
    }
  }

  private static void AddAncestors(int startPid, HashSet<int> excluded) {
    int cur = startPid;
    for (int depth = 0; depth < 16 && cur > 4; depth++) {
      excluded.Add(cur);
      IntPtr h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, cur);
      if (h == IntPtr.Zero) break;
      try {
        PROCESS_BASIC_INFORMATION pbi = new PROCESS_BASIC_INFORMATION();
        int retLen;
        if (NtQueryInformationProcess(h, 0, ref pbi, Marshal.SizeOf(pbi), out retLen) != 0) break;
        int next = (int)pbi.InheritedFromUniqueProcessId.ToInt64();
        if (next <= 4 || excluded.Contains(next)) break;
        cur = next;
      } finally {
        CloseHandle(h);
      }
    }
  }

  private static bool CanReadProcessMarkers(IntPtr h) {
    bool wow64;
    return IntPtr.Size == 8 && IsWow64Process(h, out wow64) && !wow64;
  }

  private static bool? ProcessMatchesMarkers(IntPtr h, List<string> cmdMarkers, List<string> envExactLines) {
    try {
      PROCESS_BASIC_INFORMATION pbi = new PROCESS_BASIC_INFORMATION();
      int retLen;
      if (NtQueryInformationProcess(h, 0, ref pbi, Marshal.SizeOf(pbi), out retLen) != 0 || pbi.PebBaseAddress == IntPtr.Zero) {
        return null;
      }
      byte[] ptrBuf = new byte[8];
      IntPtr read;
      if (!ReadProcessMemory(h, IntPtr.Add(pbi.PebBaseAddress, 0x20), ptrBuf, 8, out read)) return null;
      long procParamsAddr = BitConverter.ToInt64(ptrBuf, 0);
      if (procParamsAddr == 0) return null;
      IntPtr procParams = new IntPtr(procParamsAddr);

      bool cmdReadable = cmdMarkers.Count == 0;
      byte[] usBuf = new byte[16];
      if (cmdMarkers.Count > 0 && ReadProcessMemory(h, IntPtr.Add(procParams, 0x70), usBuf, 16, out read)) {
        ushort cmdLen = BitConverter.ToUInt16(usBuf, 0);
        long cmdAddr = BitConverter.ToInt64(usBuf, 8);
        cmdReadable = cmdLen == 0;
        if (cmdLen > 0 && cmdAddr != 0) {
          byte[] cmdBytes = new byte[cmdLen];
          cmdReadable = ReadProcessMemory(h, new IntPtr(cmdAddr), cmdBytes, cmdLen, out read) && (int)read == cmdLen;
          if (cmdReadable) {
            string cmdText = Encoding.Unicode.GetString(cmdBytes);
            for (int i = 0; i < cmdMarkers.Count; i++) {
              if (cmdText.IndexOf(cmdMarkers[i], StringComparison.OrdinalIgnoreCase) >= 0) return true;
            }
          }
        }
      }

      bool envReadable = envExactLines.Count == 0;
      if (envExactLines.Count > 0 && ReadProcessMemory(h, IntPtr.Add(procParams, 0x80), ptrBuf, 8, out read)) {
        long envAddr = BitConverter.ToInt64(ptrBuf, 0);
        if (envAddr != 0) {
          StringBuilder curEntry = new StringBuilder(256);
          byte[] pageBuf = new byte[4096];
          int offset = 0;
          bool prevNull = false;
          while (!envReadable && offset < 262144) {
            ulong cur = (ulong)envAddr + (ulong)offset;
            int step = 4096 - (int)(cur & 0xFFFUL);
            if (!ReadProcessMemory(h, new IntPtr((long)cur), pageBuf, step, out read)) break;
            int n = (int)read & ~1;
            if (n <= 0) break;
            for (int i = 0; i < n; i += 2) {
              char ch = (char)(pageBuf[i] | (pageBuf[i + 1] << 8));
              if (ch == '\0') {
                if (prevNull) { envReadable = true; break; }
                prevNull = true;
                if (curEntry.Length > 18) {
                  string entryStr = curEntry.ToString();
                  for (int m = 0; m < envExactLines.Count; m++) {
                    if (string.Equals(entryStr, envExactLines[m], StringComparison.OrdinalIgnoreCase)) return true;
                  }
                }
                curEntry.Length = 0;
              } else {
                prevNull = false;
                curEntry.Append(ch);
              }
            }
            offset += n;
          }
        }
      }
      return cmdReadable && envReadable ? (bool?)false : null;
    } catch {
      return null;
    }
  }

  private static void ReadMarkers(List<string> cmdMarkers, List<string> envExactLines) {
    Console.InputEncoding = Encoding.UTF8;
    string line;
    while ((line = Console.In.ReadLine()) != null) {
      string trimmed = line.Trim();
      if (trimmed.StartsWith("CMD:", StringComparison.Ordinal)) {
        string v = trimmed.Substring(4);
        if (v.Length > 8) cmdMarkers.Add(v);
      } else if (trimmed.StartsWith("ENV:", StringComparison.Ordinal)) {
        string v = trimmed.Substring(4);
        if (v.Length > 18) envExactLines.Add(v);
      } else if (trimmed.Length > 8) {
        cmdMarkers.Add(trimmed);
      }
    }
  }

  private static int RunFindOrphans(string excludeCsv) {
    Console.OutputEncoding = Encoding.UTF8;
    HashSet<int> excluded = new HashSet<int>();
    AddAncestors(System.Diagnostics.Process.GetCurrentProcess().Id, excluded);
    if (!string.IsNullOrEmpty(excludeCsv)) {
      foreach (string part in excludeCsv.Split(',')) {
        int val;
        if (int.TryParse(part.Trim(), out val) && val > 0) AddAncestors(val, excluded);
      }
    }
    List<string> cmdMarkers = new List<string>();
    List<string> envExactLines = new List<string>();
    ReadMarkers(cmdMarkers, envExactLines);
    if (cmdMarkers.Count == 0 && envExactLines.Count == 0) return 0;

    IntPtr snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
    if (snap == INVALID_HANDLE_VALUE || snap == IntPtr.Zero) return 1;
    try {
      PROCESSENTRY32W entry = new PROCESSENTRY32W();
      entry.dwSize = (uint)Marshal.SizeOf(entry);
      if (!Process32FirstW(snap, ref entry)) return 1;
      do {
        int pid = (int)entry.th32ProcessID;
        if (pid <= 4 || excluded.Contains(pid)) continue;
        IntPtr h = OpenProcess(PROCESS_QUERY_INFORMATION | PROCESS_VM_READ, false, pid);
        if (h == IntPtr.Zero) continue;
        try {
          long cTime, eTime, kTime, uTime;
          if (GetProcessTimes(h, out cTime, out eTime, out kTime, out uTime) && eTime == 0
              && CanReadProcessMarkers(h) && ProcessMatchesMarkers(h, cmdMarkers, envExactLines) == true)
            Console.Out.WriteLine(pid.ToString());
        } finally { CloseHandle(h); }
      } while (Process32NextW(snap, ref entry));
      return Marshal.GetLastWin32Error() == ERROR_NO_MORE_FILES ? 0 : 1;
    } finally {
      CloseHandle(snap);
    }
  }

  private static Dictionary<int, List<int>> SnapshotChildPids() {
    IntPtr snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
    if (snap == INVALID_HANDLE_VALUE || snap == IntPtr.Zero) return null;
    try {
      Dictionary<int, List<int>> children = new Dictionary<int, List<int>>();
      PROCESSENTRY32W entry = new PROCESSENTRY32W();
      entry.dwSize = (uint)Marshal.SizeOf(entry);
      if (!Process32FirstW(snap, ref entry)) return null;
      do {
        int parent = (int)entry.th32ParentProcessID;
        List<int> pids;
        if (!children.TryGetValue(parent, out pids)) children[parent] = pids = new List<int>();
        pids.Add((int)entry.th32ProcessID);
      } while (Process32NextW(snap, ref entry));
      return Marshal.GetLastWin32Error() == ERROR_NO_MORE_FILES ? children : null;
    } finally { CloseHandle(snap); }
  }

  private static bool VerifyChild(IntPtr child, int parentPid, long earliestCreationTime, out long creationTime) {
    long eTime, kTime, uTime;
    if (!GetProcessTimes(child, out creationTime, out eTime, out kTime, out uTime) || eTime != 0
        || creationTime < earliestCreationTime) return false;
    PROCESS_BASIC_INFORMATION pbi = new PROCESS_BASIC_INFORMATION();
    int retLen;
    return NtQueryInformationProcess(child, 0, ref pbi, Marshal.SizeOf(pbi), out retLen) == 0
      && pbi.InheritedFromUniqueProcessId.ToInt64() == parentPid;
  }

  private static bool HasProcessExited(IntPtr h) {
    long cTime, eTime, kTime, uTime;
    return GetProcessTimes(h, out cTime, out eTime, out kTime, out uTime) && eTime != 0;
  }

  private static bool TerminateOrExited(IntPtr h) {
    return TerminateProcess(h, 1) || HasProcessExited(h);
  }

  private static int KillResult(string status) {
    Console.Out.WriteLine(status);
    return 0;
  }

  private static int RunKillVerifiedTree(int pid, long expectedCreationTime) {
    List<string> cmdMarkers = new List<string>();
    List<string> envExactLines = new List<string>();
    ReadMarkers(cmdMarkers, envExactLines);
    IntPtr root = OpenProcess(PROCESS_TERMINATE | PROCESS_QUERY_INFORMATION | PROCESS_VM_READ, false, pid);
    bool vmRead = root != IntPtr.Zero;
    if (!vmRead && Marshal.GetLastWin32Error() == ERROR_ACCESS_DENIED)
      root = OpenProcess(PROCESS_TERMINATE | PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
    if (root == IntPtr.Zero) {
      if (Marshal.GetLastWin32Error() == ERROR_INVALID_PARAMETER) return KillResult("EXITED");
      IntPtr probe = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
      if (probe == IntPtr.Zero)
        return Marshal.GetLastWin32Error() == ERROR_INVALID_PARAMETER ? KillResult("EXITED") : 1;
      try {
        return HasProcessExited(probe) ? KillResult("EXITED") : 1;
      } finally { CloseHandle(probe); }
    }

    // Keep every verified handle open through termination, including ancestors.
    List<Tuple<int, IntPtr, long>> tree = new List<Tuple<int, IntPtr, long>>();
    try {
      long cTime, eTime, kTime, uTime;
      if (!GetProcessTimes(root, out cTime, out eTime, out kTime, out uTime)) return 1;
      if (eTime != 0) return KillResult("EXITED");
      if (expectedCreationTime != 0 && Math.Abs(cTime - expectedCreationTime) > 5 * TimeSpan.TicksPerMillisecond)
        return KillResult("REUSED");
      if (cmdMarkers.Count > 0 || envExactLines.Count > 0) {
        bool? matches = vmRead && CanReadProcessMarkers(root) ? ProcessMatchesMarkers(root, cmdMarkers, envExactLines) : null;
        if (matches != true) {
          if (HasProcessExited(root)) return KillResult("EXITED");
          return matches == false ? KillResult("REUSED") : 1;
        }
      } else if (expectedCreationTime == 0) return 1;

      Dictionary<int, List<int>> children = SnapshotChildPids();
      if (children == null) return 1;
      tree.Add(Tuple.Create(pid, root, cTime));
      HashSet<int> seen = new HashSet<int>();
      seen.Add(pid);
      for (int i = 0; i < tree.Count; i++) {
        Tuple<int, IntPtr, long> parent = tree[i];
        List<int> pids;
        if (!children.TryGetValue(parent.Item1, out pids)) continue;
        long earliestCreationTime = Math.Max(cTime, parent.Item3);
        foreach (int childPid in pids) {
          if (childPid <= 4 || !seen.Add(childPid)) continue;
          IntPtr child = OpenProcess(PROCESS_TERMINATE | PROCESS_QUERY_LIMITED_INFORMATION, false, childPid);
          if (child == IntPtr.Zero) continue;
          long childCreationTime;
          if (VerifyChild(child, parent.Item1, earliestCreationTime, out childCreationTime))
            tree.Add(Tuple.Create(childPid, child, childCreationTime));
          else CloseHandle(child);
        }
      }
      bool success = true;
      for (int i = tree.Count - 1; i >= 0; i--) {
        if (!TerminateOrExited(tree[i].Item2)) success = false;
      }
      return success ? KillResult("KILLED") : 1;
    } finally {
      for (int i = 1; i < tree.Count; i++) CloseHandle(tree[i].Item2);
      CloseHandle(root);
    }
  }

  public static int Main(string[] args) {
    if (args.Length < 1) return 2;
    string mode = args[0];
    if (mode == "admission-directory") {
      try {
        bool locateOnly = args.Length == 2 && args[1] == "--locate";
        return RunAdmissionDirectory(args.Length == 2 && !locateOnly ? args[1] : null, locateOnly);
      } catch (Exception failure) {
        Console.Error.WriteLine(failure.Message);
        return 2;
      }
    }
    if (mode == "launch" && args.Length == 11) {
      uint cpuRate, count, splitRate;
      ulong bytes;
      if (!uint.TryParse(args[3], out cpuRate) || !uint.TryParse(args[4], out count)
          || !ulong.TryParse(args[5], out bytes) || !uint.TryParse(args[6], out splitRate)) return 2;
      if (args[7] != "high" && args[7] != "normal" && args[7] != "low") return 2;
      return RunLaunch(args[1], args[2], cpuRate, count, bytes, splitRate, args[7], args[8], args[9], args[10]);
    }
    if (mode == "cage" && args.Length >= 2) {
      int pid;
      if (!int.TryParse(args[1], out pid) || pid <= 0) return 2;
      string tier = args.Length >= 3 ? args[2] : "normal";
      if (tier != "high" && tier != "normal" && tier != "low") return 2;
      return RunCage(pid, tier);
    }
    if (mode == "lower-background" && args.Length == 2) {
      int pid;
      return int.TryParse(args[1], out pid) && pid > 0 ? RunLowerBackground(pid) : 2;
    }
    if (mode == "query-priorities" && args.Length == 2) {
      int pid;
      return int.TryParse(args[1], out pid) && pid > 0 ? RunQueryPriorities(pid) : 2;
    }
    if (mode == "job-member" && args.Length == 3) {
      int pid;
      return int.TryParse(args[2], out pid) && pid > 0 ? RunJobMember(args[1], pid) : 2;
    }
    if (mode == "proc-info" && args.Length >= 2) {
      int pid;
      return int.TryParse(args[1], out pid) && pid > 0 ? RunProcInfo(pid) : 2;
    }
    if (mode == "find-orphans") {
      return RunFindOrphans(args.Length >= 2 ? args[1] : "");
    }
    if (mode == "kill-verified-tree" && args.Length >= 2 && args.Length <= 3) {
      int pid;
      long creationTime = 0;
      if (!int.TryParse(args[1], out pid) || pid <= 4) return 2;
      if (args.Length == 3 && args[2].Length > 0
          && (!long.TryParse(args[2], out creationTime) || creationTime <= 0)) return 2;
      return RunKillVerifiedTree(pid, creationTime);
    }
    return 2;
  }
}
`;

const HELPER_HASH = createHash('sha256').update(CSHARP_HELPER_SOURCE).digest('hex').slice(0, 16);

let helperPromise = null;
let activeCagePromise = null;
let activeCagePid = null;
let activeCageResult, activeWorkerSlot;

const MIB = 1024 * 1024;
const MAX_MEMORY_MB = Math.floor(Number.MAX_SAFE_INTEGER / MIB);
const WORKER_SLOT_ENV = 'FUTUREAIDE_WORKER_SLOT';
const CLAIM_WINDOW_MS = 60000;

function workerPolicy(config = {}, totalMemoryBytes) {
  const integer = (value, fallback, minimum, maximum) => Number.isSafeInteger(value)
    && value >= minimum && value <= maximum ? value : fallback;
  return {
    cpuRate: Math.min(85, integer(config.cpuHardCapPercent, 85, 1, 100)) * 100,
    runningLimit: integer(config.maxGlobalRunning, defaultMaxGlobalRunning(totalMemoryBytes), 1, Number.MAX_SAFE_INTEGER),
    freeMemoryMB: integer(config.minFreePhysicalMemoryMB, DEFAULT_MIN_FREE_MEMORY_MB, 0, MAX_MEMORY_MB),
    processLimit: integer(config.workerActiveProcessLimit, 48, 1, 0xffffffff),
    memoryBytes: integer(config.workerMemoryLimitMB, 4096, 1, MAX_MEMORY_MB) * MIB,
  };
}

let admissionRootPromise;
function admissionRoot() {
  return admissionRootPromise ??= (async () => {
    // The test launcher may isolate both the SQLite files and their named Job.
    const testBase = process.env.FUTUREAIDE_TEST_ADMISSION_BASE;
    if (process.platform !== 'win32') {
      return testBase ? path.resolve(testBase, 'worker-admission') : path.join(homedir(), '.futureaide', 'worker-admission');
    }
    const helper = await ensureWin32Helper();
    if (!helper) throw new Error('The Windows managed-worker admission directory could not be initialized.');
    const { stdout } = await execFileAsync(helper, ['admission-directory', ...(testBase ? [path.resolve(testBase)] : [])], {
      windowsHide: true, encoding: 'utf8', timeout: HELPER_TIMEOUT_MS,
    });
    return path.normalize(stdout.trimEnd());
  })().catch(error => { admissionRootPromise = undefined; throw error; });
}

const capacityError = (reason, detail) => Object.assign(new Error(
  reason === 'memory' ? 'Waiting for free physical memory.' : 'Waiting for a managed CLI worker slot.'),
{ code: 'worker-capacity', reason, detail, retryableRead: true, notSent: true });

function slotDb(root, busyMs = 250) {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path.join(root, 'slots.sqlite'));
  try {
    // Readers need the last committed rows even during an exclusive writer transaction.
    db.exec('PRAGMA busy_timeout=' + busyMs + '; PRAGMA journal_mode=WAL');
    return db;
  } catch (error) { db.close(); throw error; }
}

const sqliteBusy = error => [5, 6].includes(error.errcode & 0xff);

function lockedSlots(root, operation, busyMs, beforeCommit) {
  const db = slotDb(root, busyMs);
  try {
    db.exec('BEGIN IMMEDIATE');
    db.exec(`CREATE TABLE IF NOT EXISTS worker_slots (
      slot INTEGER PRIMARY KEY, token TEXT NOT NULL UNIQUE, pid INTEGER NOT NULL,
      expires INTEGER NOT NULL, running_limit INTEGER NOT NULL,
      single_tree INTEGER NOT NULL DEFAULT 0, executing INTEGER NOT NULL DEFAULT 0,
      exclusive_deadline_ms INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS slot_reap (last_at INTEGER NOT NULL)`);
    if (!db.prepare("SELECT 1 FROM pragma_table_info('worker_slots') WHERE name='exclusive_deadline_ms'").get()) {
      db.exec('ALTER TABLE worker_slots ADD COLUMN exclusive_deadline_ms INTEGER NOT NULL DEFAULT 0');
    }
    const result = operation(db);
    beforeCommit?.(result);
    db.exec('COMMIT');
    return result;
  } finally { db.close(); }
}

// The worker holds this lock until process exit, including crashes. When Windows
// reuses a PID the new process cannot inherit the former worker's SQLite lock.
const workerLifetimeFile = (root, slot) => path.join(root, 'slot-' + slot + '.sqlite');

function lockWorkerLifetime(root, slot, activate = false) {
  const db = new DatabaseSync(workerLifetimeFile(root, slot));
  try {
    db.exec(activate ? 'BEGIN EXCLUSIVE' : 'BEGIN IMMEDIATE');
    if (activate && db.prepare('PRAGMA user_version').get().user_version !== 1) {
      // Mark the lock protocol before taking the exclusive lock. The slots
      // writer serializes activation, including across this commit.
      db.exec('PRAGMA user_version=1; COMMIT; BEGIN EXCLUSIVE');
    }
    return db;
  } catch (error) { db.close(); throw error; }
}

const workerPriority = value => value === 'high' || value === 'low' ? value : 'normal';

function enforceFreeMemory(baselineMB, priority, freeMemory) {
  let requiredMB = baselineMB;
  if (baselineMB !== 0) {
    if (priority === 'low') requiredMB += 1024;
    if (priority === 'high') requiredMB = Math.max(512, baselineMB - 768);
  }
  const available = freeMemory();
  const freeMemoryMB = Math.floor(available / MIB);
  if (freeMemoryMB < requiredMB) {
    throw capacityError('memory', { freeMemoryMB, requiredMB });
  }
}

function workerLifetimeHeld(root, slot) {
  try {
    // An activated slot already has a lifetime database. Probe its lock without writing any data.
    statSync(workerLifetimeFile(root, slot));
    lockWorkerLifetime(root, slot).close();
    return false;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    if (sqliteBusy(error)) return true;
    throw error;
  }
}

function isActiveWorkerSlot(row, at, exclusiveHeld) {
  if (!isProcessAlive(row.pid)) return false;
  if (row.expires) return row.expires > at;
  if (!row.single_tree) return true;
  if (!row.executing && row.exclusive_deadline_ms && row.exclusive_deadline_ms <= at) return false;
  return exclusiveHeld(row);
}

function workerLifetimeReleased(root, row) {
  const file = workerLifetimeFile(root, row.slot);
  let db;
  try {
    statSync(file);
    db = new DatabaseSync(file, { readOnly: true });
    // Under the current lifetime protocol any read fails while the lock is held.
    if (db.prepare('PRAGMA user_version').get().user_version === 1) return true;
    // A live worker started by the previous build uses a reserved lock instead.
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='released_worker'").get()) return false;
    return db.prepare('SELECT 1 FROM released_worker WHERE token=?').get(row.token) !== undefined;
  } catch (error) {
    if (error.code === 'ENOENT') return true;
    if (sqliteBusy(error)) return false;
    throw error;
  } finally { db?.close(); }
}
const releasedWorkerFile = root => path.join(root, 'released-tokens.sqlite');

function openReleasedWorkers(root) {
  const db = new DatabaseSync(releasedWorkerFile(root));
  try {
    db.exec(`PRAGMA busy_timeout=2000; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;
      CREATE TABLE IF NOT EXISTS released_tokens (token TEXT PRIMARY KEY, released_at INTEGER NOT NULL)`);
    return db;
  } catch (error) { db.close(); throw error; }
}

function readReleasedWorkerTokens(root) {
  const file = releasedWorkerFile(root);
  let db;
  try {
    statSync(file);
    db = new DatabaseSync(file, { readOnly: true });
    if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='released_tokens'").get()) {
      return new Set(db.prepare('SELECT token FROM released_tokens').all().map(row => row.token));
    }
  } catch (error) {
    if (error.code !== 'ENOENT' && !sqliteBusy(error)) throw error;
  } finally { db?.close(); }
  return new Set();
}

function clearReleasedWorkerTokens(root, tokens) {
  if (!tokens.size) return;
  // The main transaction already committed; a concurrent admission can retry cleanup.
  let db;
  try {
    db = new DatabaseSync(releasedWorkerFile(root));
    db.exec('BEGIN IMMEDIATE');
    const remove = db.prepare('DELETE FROM released_tokens WHERE token=?');
    for (const token of tokens) remove.run(token);
    db.exec('COMMIT');
  } catch { /* A leftover marker is reaped by the next admission. */ }
  finally { db?.close(); }
}
const activeRunningLimit = (active, policy) =>
  active.reduce((maximum, row) => Math.min(maximum, row.running_limit), policy.runningLimit);

function inspectWorkerSlots(db, root, policy, released = readReleasedWorkerTokens(root)) {
  const at = Date.now();
  const slots = db.prepare('SELECT * FROM worker_slots ORDER BY slot').all();
  const remove = db.prepare('DELETE FROM worker_slots WHERE token=?');
  let active = slots.filter(row => {
    const valid = !released.has(row.token) && isActiveWorkerSlot(row, at, row => workerLifetimeHeld(root, row.slot));
    if (!valid) remove.run(row.token);
    return valid;
  });
  const limit = () => activeRunningLimit(active, policy);
  const reapExecuting = active.length >= limit()
    && (db.prepare('SELECT last_at FROM slot_reap').get()?.last_at ?? 0) < at - 5000;
  if (reapExecuting) {
    db.exec('DELETE FROM slot_reap');
    db.prepare('INSERT INTO slot_reap VALUES (?)').run(at);
  }
  // Retain the existing contention-based lifetime probes for aggregate workers.
  active = active.filter(row => {
    if (row.expires || row.single_tree || (row.executing && !reapExecuting)) return true;
    if (workerLifetimeHeld(root, row.slot)) return true;
    remove.run(row.token);
    return false;
  });
  return { active, limit: limit() };
}

async function readAdmissionSlots(root, operation) {
  const deadline = performance.now() + 250;
  for (;;) {
    try { return lockedSlots(root, operation, Math.max(0, Math.ceil(deadline - performance.now()))); }
    catch (error) {
      if (!sqliteBusy(error)) throw error;
      const remaining = deadline - performance.now();
      if (remaining <= 0) throw capacityError('busy');
      // Concurrent first opens can fail a journal-mode upgrade before busy_timeout applies.
      await delay(Math.min(20, remaining));
    }
  }
}

function readCommittedWorkerSlots(root) {
  const filename = path.join(root, 'slots.sqlite');
  try { statSync(filename); }
  catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }

  let db;
  try {
    db = new DatabaseSync(filename, { readOnly: true });
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='worker_slots'").get()) return [];
    return db.prepare('SELECT * FROM worker_slots').all();
  } catch (error) {
    const code = error.errcode & 0xff;
    if (code === 5 || code === 6) return null; // SQLITE_BUSY or SQLITE_LOCKED, including extended codes.
    throw error;
  } finally { db?.close(); }
}

export async function getWorkerCapacitySnapshot(config, { root, freeMemory = freemem, totalMemory = totalmem } = {}) {
  root = root ? path.resolve(root) : await admissionRoot();
  const totalMemoryBytes = totalMemory();
  const policy = workerPolicy(config, totalMemoryBytes);
  // Read markers first: admission commits row deletion before clearing a marker.
  const released = readReleasedWorkerTokens(root);
  const slots = readCommittedWorkerSlots(root);
  const at = Date.now();
  const active = slots?.filter(row => !released.has(row.token)
    && isActiveWorkerSlot(row, at, row => !workerLifetimeReleased(root, row)));
  return {
    freeMemoryMB: Math.floor(freeMemory() / MIB), totalMemoryMB: Math.floor(totalMemoryBytes / MIB),
    runningCount: active?.length ?? null,
    maxRunning: active ? activeRunningLimit(active, policy) : policy.runningLimit,
    minFreeMemoryMB: policy.freeMemoryMB,
  };
}

async function checkOrReserveSlot(config, { root, freeMemory = freemem, totalMemory = totalmem, priority } = {}, reserve = false) {
  root = root ? path.resolve(root) : await admissionRoot();
  const policy = workerPolicy(config, totalMemory());
  priority = workerPriority(priority);
  let released;
  const result = await readAdmissionSlots(root, db => {
    enforceFreeMemory(policy.freeMemoryMB, priority, freeMemory);
    released = readReleasedWorkerTokens(root);
    const { active, limit } = inspectWorkerSlots(db, root, policy, released);
    for (const row of active) released.delete(row.token);
    if (active.length >= limit) return { blocked: capacityError('slots', { running: active.length, limit }) };
    if (!reserve) return {};
    const used = new Set(active.map(row => row.slot));
    let slot = 1;
    while (used.has(slot)) slot++;
    const token = randomUUID();
    db.prepare('INSERT INTO worker_slots (slot, token, pid, expires, running_limit) VALUES (?, ?, ?, ?, ?)').run(
      slot, token, process.pid, Date.now() + CLAIM_WINDOW_MS, policy.runningLimit);
    return { root, slot, token, policy, freeMemory, priority };
  });
  clearReleasedWorkerTokens(root, released);
  if (result.blocked) throw result.blocked;
  return result;
}

export function checkWorkerCapacity(config, options) {
  return checkOrReserveSlot(config, options);
}

export function reserveWorkerSlot(config, options) {
  return checkOrReserveSlot(config, options, true);
}

function releaseWorkerSlot({ root, token }) {
  try {
    lockedSlots(root, db => {
      const row = db.prepare('SELECT pid, expires FROM worker_slots WHERE token=?').get(token);
      if (row && (row.expires || !isProcessAlive(row.pid))) {
        db.prepare('DELETE FROM worker_slots WHERE token=?').run(token);
      }
    });
  }
  catch { /* Missing release is recovered by the next admission. */ }
}

async function activateWorkerSlot() {
  const serialized = process.env[WORKER_SLOT_ENV];
  if (!serialized) return undefined;
  delete process.env[WORKER_SLOT_ENV];
  const value = JSON.parse(serialized);
  const { root, slot, token } = value;
  if (!path.isAbsolute(root) || !Number.isSafeInteger(slot) || slot < 1
      || typeof token !== 'string' || !/^[0-9a-f-]{36}$/i.test(token)) throw new Error('Invalid worker slot.');
  const until = Date.now() + CAGE_READY_TIMEOUT_MS;
  for (;;) {
    try {
      const lifetime = lockedSlots(root, db => {
        const row = db.prepare('SELECT expires FROM worker_slots WHERE slot=? AND token=?').get(slot, token);
        if (!row?.expires || row.expires <= Date.now()) throw new Error('Worker slot expired before activation.');
        const lock = lockWorkerLifetime(root, slot, true);
        try {
          db.prepare('UPDATE worker_slots SET pid=?, expires=0 WHERE slot=? AND token=?').run(process.pid, slot, token);
          return lock;
        } catch (error) { lock.close(); throw error; }
      });
      return { ...value, lifetime };
    } catch (error) {
      if ((error.errcode !== 5 && error.errcode !== 6) || Date.now() >= until) throw error;
      await delay(40);
    }
  }
}

function guardWorkerWrite(check) {
  const reason = check?.();
  if (reason) throw Object.assign(new Error('The task no longer permits a worker launch.'), {
    code: reason, terminal: true, notSent: true,
  });
}

// Reserve before the exclusive request file is published so a queued request
// keeps the same durable dispatch ID and creates no phantom worker receipt.
export async function withWorkerAdmission(input, deps, start) {
  const managed = input.managedResources === true || input.callerEnv?.FUTUREAIDE_MANAGED_CLI === '1'
    || input.reportConfig?.callerEnv?.FUTUREAIDE_MANAGED_CLI === '1';
  if (managed && !input.managedResources) input = { ...input, managedResources: true };
  if (!managed || deps.spawnWorker || !path.isAbsolute(input.directory ?? '')
      || existsSync(path.join(input.directory, 'owner.json'))) return start(input, deps);
  guardWorkerWrite(input.writeBlockReason);
  const admission = await reserveWorkerSlot(input.config, {
    ...deps.workerAdmission, priority: input.priority ?? deps.workerAdmission?.priority,
  });
  try { return await start(input, { ...deps, admission }); }
  finally {
    if (!admission.spawned) releaseWorkerSlot(admission);
  }
}

export const headlessWorkerEnvironment = env => Object.keys(env).some(key => process.platform === 'win32'
  ? key.toUpperCase() === 'UV_THREADPOOL_SIZE' : key === 'UV_THREADPOOL_SIZE')
  ? { ...env } : { ...env, UV_THREADPOOL_SIZE: '2' };

export async function spawnHeadlessWorker(script, directory, {
  env = process.env, config, managedResources, admission, writeBlockReason, priority,
} = {}) {
  const childEnv = headlessWorkerEnvironment(env);
  delete childEnv[WORKER_SLOT_ENV];
  let slot = admission;
  let child;
  let native;
  let pid;
  priority = workerPriority(priority ?? slot?.priority);
  try {
    guardWorkerWrite(writeBlockReason);
    if (!slot && managedResources) slot = await reserveWorkerSlot(config, { priority });
    if (slot && process.platform === 'win32') native = await ensureWin32Helper();
    const program = native ?? process.execPath;
    const args = native ? workerLauncherArgs(slot, priority, script, directory) : [script, '--turn', directory];
    const start = () => spawn(program, args, {
      detached: true, stdio: native ? ['ignore', 'pipe', 'ignore'] : 'ignore', windowsHide: true, env: childEnv,
    });
    if (slot) {
      const { root, token, policy } = slot;
      childEnv[WORKER_SLOT_ENV] = JSON.stringify({ root, token, slot: slot.slot, policy, priority, directory, prebound: Boolean(native) });
      try {
        lockedSlots(root, db => {
          const now = Date.now();
          const reserved = db.prepare('UPDATE worker_slots SET expires=? WHERE token=? AND pid=? AND expires>?')
            .run(now + CLAIM_WINDOW_MS, token, process.pid, now);
          if (!reserved.changes) throw capacityError('expired');
          enforceFreeMemory(policy.freeMemoryMB, priority, slot.freeMemory);
          guardWorkerWrite(writeBlockReason);
          child = start();
          if (child.pid) db.prepare('UPDATE worker_slots SET pid=? WHERE token=?').run(child.pid, token);
        });
      } catch (error) {
        // With no child, a lock collision is a retryable queue condition.
        if (!child && (error.errcode === 5 || error.errcode === 6)) throw capacityError('busy');
        if (!child) throw error;
      }
    } else child = start();
    if (slot) child.once('exit', () => {
      if (!native || !isProcessAlive(pid)) releaseWorkerSlot(slot);
    });
    if (native) pid = await nativeWorkerPid(child);
    else { await once(child, 'spawn'); pid = child.pid; }
    if (slot) slot.spawned = true;
    child.unref();
    return { pid };
  } catch (error) {
    if (slot && !slot.spawned) releaseWorkerSlot(slot);
    // The caller wrote this turn under its exclusive owner file. On a last
    // moment resource refusal leave it available for the same dispatch retry.
    if (error.notSent === true) {
      for (const name of ['state.json', 'turn.json', 'owner.json']) {
        await unlink(path.join(directory, name)).catch(error => {
          if (error.code !== 'ENOENT') throw error;
        });
      }
    }
    throw error;
  }
}

export async function nativeWorkerPid(child) {
  return new Promise((resolve, reject) => {
    let seen = '';
    const finish = (error, pid) => {
      clearTimeout(timer);
      child.stdout.destroy();
      child.off('exit', onExit);
      if (error) reject(error); else resolve(pid);
    };
    const onExit = code => {
      // RunLaunch returns 2 before creation or 3 if the suspended worker could
      // not resume. Other exits can race the acknowledgement of a live worker.
      if (code === 2 || code === 3) {
        const action = code === 2 ? 'create' : 'resume';
        return finish(Object.assign(new Error(`The Windows launcher could not ${action} the worker.`),
          { code: 'worker-launch-failed', terminal: true, notSent: true }));
      }
      finish(new Error('The Windows worker launcher exited before acknowledging the worker.'));
    };
    const timer = setTimeout(() => {
      child.kill();
      finish(new Error('The Windows worker launcher did not acknowledge the worker.'));
    }, CAGE_READY_TIMEOUT_MS);
    child.once('error', error => finish(error));
    child.once('exit', onExit);
    child.stdout.on('data', chunk => {
      seen = (seen + chunk.toString('utf8')).slice(0, 128);
      const started = /^LAUNCHED\t(\d+)\r?\n/.exec(seen);
      if (started) finish(null, Number(started[1]));
    });
  });
}

const workerJobName = root => 'Global\\FutureAide.WorkerCpu.v1.'
  + createHash('sha256').update(process.platform === 'win32' ? root.toLowerCase() : root).digest('hex').slice(0, 24);
const workerTreeName = slot => 'Local\\FutureAide.WorkerTree.' + slot.token;
const splitWorkerRate = policy => Math.max(1, Math.floor(policy.cpuRate / policy.runningLimit));

function workerLauncherArgs(slot, priority, script, directory) {
  const { policy } = slot;
  return ['launch', workerJobName(slot.root), workerTreeName(slot), String(policy.cpuRate),
    String(policy.processLimit), String(policy.memoryBytes), String(splitWorkerRate(policy)),
    priority, process.execPath, script, path.resolve(directory)];
}

function decodeCageResult(line, cagePid, jobName, treeName) {
  if (!jobName) return { ok: true, supported: true, cagePid };
  const [, mode, ...values] = line.trimEnd().split('\t');
  const [tree, sharedError, treeError, splitError, cpuFlags, cpuRate, priorityClass,
    treeFlags, activeProcessLimit, jobMemoryBytes, pointerBytes, extendedLimitBytes, jobMemoryOffset,
    sharedLimitFlags, sharedPriorityClass, treePriorityClass, treeSchedulingClass] = values.map(Number);
  return { ok: tree === 1, supported: true, cagePid, jobName, treeName, mode,
    sharedError, treeError, splitError, cpuFlags, cpuRate, priorityClass, treeFlags, activeProcessLimit,
    jobMemoryBytes, pointerBytes, extendedLimitBytes, jobMemoryOffset, sharedLimitFlags, sharedPriorityClass,
    treePriorityClass, treeSchedulingClass };
}

async function enterWorkerExecution(slot, limits) {
  const fallback = process.platform === 'win32' && (!limits.ok || limits.mode !== 'aggregate');
  const waitMs = fallback ? workerExclusiveWaitMs(process.env.FUTUREAIDE_EXCLUSIVE_WAIT_TIMEOUT_MS) : Infinity;
  const deadline = performance.now() + waitMs;
  const deadlineMs = Date.now() + waitMs;
  const expired = () => performance.now() >= deadline || Date.now() >= deadlineMs;
  const rolledBack = Symbol();
  limits.exclusive = fallback;
  if (fallback) {
    // The native launcher already applied the process class, including for fallback trees.
    if (!slot.prebound) {
      const priority = slot.priority === 'high' ? osConstants.priority.PRIORITY_BELOW_NORMAL : osConstants.priority.PRIORITY_LOW;
      try { setPriority(process.pid, priority); } catch { /* The host may deny it. */ }
    }
    limits.mode ??= 'single-tree';
  }
  await writeFile(path.join(slot.directory, 'worker-limits.json'), JSON.stringify(limits) + '\n', { mode: 0o600 })
    .catch(() => undefined);
  while (!expired()) {
    let result;
    try {
      result = lockedSlots(slot.root, db => {
        if (expired()) return 'timeout';
        if (fallback) db.prepare(`UPDATE worker_slots SET single_tree=1, running_limit=1, exclusive_deadline_ms=?
          WHERE token=? AND single_tree=0`).run(deadlineMs, slot.token);
        const { active } = inspectWorkerSlots(db, slot.root, slot.policy);
        const exclusive = active.find(row => row.single_tree);
        if (exclusive && (exclusive.token !== slot.token || active.some(row => row.token !== slot.token && row.executing))) {
          return 'waiting';
        }
        if (expired()) return 'timeout';
        return db.prepare('UPDATE worker_slots SET executing=1 WHERE token=?').run(slot.token).changes ? 'admitted' : 'missing';
      }, fallback ? 0 : undefined, result => {
        if (result === 'admitted' && expired()) throw rolledBack;
      });
    } catch (error) {
      if (error === rolledBack) break;
      if (!sqliteBusy(error)) throw error;
    }
    // A commit (or an OS process query inside the transaction) can cross the deadline.
    if (result === 'timeout' || expired()) break;
    if (result === 'admitted') return;
    if (result === 'missing') throw new Error('Worker slot was lost before execution.');
    await delay(Math.min(result === 'waiting' ? 1000 : 40, Math.max(0, deadline - performance.now())));
  }

  const error = Object.assign(new Error('The Windows worker cage could not start exclusively before its wait expired.'), {
    code: EXCLUSIVE_TIMEOUT_CODE, notSent: true,
  });
  try { await releaseTimedOutWorkerSlot(slot); }
  catch (cleanupError) { error.cause = cleanupError; }
  throw error;
}

export function workerExclusiveWaitMs(value) {
  const requested = Number(value);
  return Number.isSafeInteger(requested) && requested >= 1 ? Math.min(requested, EXCLUSIVE_WAIT_TIMEOUT_MS) : EXCLUSIVE_WAIT_TIMEOUT_MS;
}

async function releaseTimedOutWorkerSlot(slot) {
  try {
    for (let attempt = 0; ; attempt++) {
      try {
        return lockedSlots(slot.root, db => {
          db.prepare('DELETE FROM worker_slots WHERE token=?').run(slot.token);
        }, 0);
      } catch (error) {
        if (!sqliteBusy(error)) throw error;
        if (attempt === 4) {
          // The standalone WAL commit completes before releasing the lifetime lock.
          const db = openReleasedWorkers(slot.root);
          try { db.prepare('INSERT OR IGNORE INTO released_tokens VALUES (?, ?)').run(slot.token, Date.now()); }
          finally { db.close(); }
          return;
        }
        await delay(20 * (attempt + 1));
      }
    }
  } finally { slot.lifetime.close(); }
}

export function isProcessAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM' || error?.code === 'EACCES';
  }
}

async function isRegularFile(filePath) {
  try {
    return (await lstat(filePath)).isFile();
  } catch {
    return false;
  }
}

async function findCscCompiler() {
  const windir = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows';
  const candidates = [
    path.join(windir, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
    path.join(windir, 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe'),
  ];
  for (const candidate of candidates) {
    if (await isRegularFile(candidate)) return candidate;
  }
  return null;
}

async function compileWin32Helper(targetExe) {
  const cacheDir = path.dirname(targetExe);
  await mkdir(cacheDir, { recursive: true });
  // SQLite's file lock is atomic across processes and the OS releases it on
  // owner exit. Keep the lock file in place so every caller locks the same file.
  const lock = new DatabaseSync(targetExe + '.lock');
  try {
    const deadline = Date.now() + HELPER_TIMEOUT_MS + 1000;
    for (;;) {
      try { lock.exec('BEGIN IMMEDIATE'); break; }
      catch (error) {
        if (error.errcode !== 5 && error.errcode !== 6) throw error;
        if (await isRegularFile(targetExe)) return targetExe;
        if (Date.now() >= deadline) return null;
        await delay(100);
      }
    }
    if (await isRegularFile(targetExe)) return targetExe;
    const csc = await findCscCompiler();
    if (!csc) return null;

    const nonce = randomUUID();
    const tempCs = path.join(cacheDir, `cage-helper-${nonce}.cs`);
    const tempExe = path.join(cacheDir, `cage-helper-${nonce}.exe`);
    try {
      await writeFile(tempCs, CSHARP_HELPER_SOURCE, 'utf8');
      await execFileAsync(csc, ['/nologo', '/optimize+', '/target:exe', `/out:${tempExe}`, tempCs], {
        windowsHide: true,
        timeout: HELPER_TIMEOUT_MS,
      });
      await rename(tempExe, targetExe);
      return targetExe;
    } finally {
      await unlink(tempCs).catch(() => undefined);
      await unlink(tempExe).catch(() => undefined);
    }
  } finally { lock.close(); }
}

export async function ensureWin32Helper({ cachedOnly = false } = {}) {
  if (process.platform !== 'win32') return null;
  const targetExe = path.join(tmpdir(), 'futureaide-process-cage', `cage-helper-${HELPER_HASH}.exe`);
  if (await isRegularFile(targetExe)) return targetExe;
  if (cachedOnly) return null;
  return helperPromise ??= compileWin32Helper(targetExe).catch(() => null).finally(() => { helperPromise = null; });
}

const MONITOR_SCRIPT = fileURLToPath(new URL('./scoped-worker.mjs', import.meta.url));
const MONITOR_STARTUP_ENV = 'FUTUREAIDE_MONITOR_STARTUP';
const MONITOR_BROKERED_ENV = 'FUTUREAIDE_MONITOR_BROKERED';
const MONITOR_ADMISSION_BASE_ENV = 'FUTUREAIDE_TEST_ADMISSION_BASE';
const MONITOR_BOOTSTRAP_KEYS = new Set(['APPDATA', 'LOCALAPPDATA', 'ALLUSERSPROFILE', 'USERPROFILE', 'HOME',
  'HOMEDRIVE', 'HOMEPATH', 'PATH', 'PATHEXT', 'SYSTEMROOT', 'SYSTEMDRIVE', 'WINDIR', 'COMSPEC',
  'PROGRAMDATA', 'PROGRAMFILES', 'PROGRAMFILES(X86)', 'TEMP', 'TMP', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR',
  'XDG_CONFIG_HOME', 'ANTIGRAVITY_APP_DATA_DIR', 'DSH_CONTROL_CONFIG', 'NODE_EXTRA_CA_CERTS', MONITOR_ADMISSION_BASE_ENV]);
const MONITOR_APPLICATION_KEYS = new Set(['AGY_CLI', 'CLAUDE_CLI', 'CODEX_CLI', 'OPENAI_API_KEY', 'OPENAI_BASE_URL',
  'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_MODEL',
  'XDG_DATA_HOME', 'AGY_HOME', 'GEMINI_CLI_HOME']);
const monitorProxyKeys = new Set([FALLBACK_PROXY_ENV_KEY, ...Object.values(TARGET_ENV_KEYS).flat()]);
const validRoster = roster => typeof roster === 'string' && /^[a-f0-9]{64}$/.test(roster);
const invalidMonitorLaunch = () => new Error('Invalid monitor launch arguments or environment.');

function monitorEnvironment(env, ignoredKeys) {
  const normalized = new Map();
  for (const [name, value] of Object.entries(env ?? {})) {
    const key = name.toUpperCase();
    if (ignoredKeys?.has(key)) continue;
    if (normalized.has(key)) throw invalidMonitorLaunch();
    normalized.set(key, value);
  }
  return normalized;
}

const monitorBootstrapEnvironment = () => Object.fromEntries(
  [...monitorEnvironment(process.env)].filter(([key]) => MONITOR_BOOTSTRAP_KEYS.has(key)));

function monitorApplicationEnvironment(env) {
  const normalized = monitorEnvironment(env, MONITOR_BOOTSTRAP_KEYS);
  assertMonitorCanLaunch(Object.fromEntries(normalized));
  return new Map([...normalized].filter(([key, value]) =>
    (MONITOR_APPLICATION_KEYS.has(key) || monitorProxyKeys.has(key) || PROXY_ENV_KEY.test(key)
      || /^FUTUREAIDE_[A-Z0-9_]+$/.test(key))
      && typeof value === 'string' && !value.includes('\0')));
}

function validateMonitorArgs(argv) {
  const args = new Map();
  for (let i = 0; i < argv.length; i += 2) {
    const [flag, value] = argv.slice(i, i + 2);
    if (!['--config', '--lease', '--profile', '--state'].includes(flag) || args.has(flag)
        || typeof value !== 'string' || !value || value.includes('\0')) throw invalidMonitorLaunch();
    args.set(flag, value);
  }
  if (!path.isAbsolute(args.get('--config') ?? '') || !/^monitor-[0-9a-f-]{36}$/.test(args.get('--lease') ?? '')
      || (args.has('--state') && !path.isAbsolute(args.get('--state')))) throw invalidMonitorLaunch();
}

// Read through the normalizer: a worker thread's process.env is a plain copy, so a host
// that passes SYSTEMROOT in upper case leaves process.env.SystemRoot undefined there.
export const monitorPowerShell = () => path.join(monitorEnvironment(process.env).get('SYSTEMROOT') || 'C:\\Windows',
  'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const monitorPowerShellArgs = script => ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden',
  '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')];

async function runHiddenMonitorCommand(exe, args, env, input) {
  const child = spawn(exe, args, {
    env, windowsHide: true, stdio: [input ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    signal: AbortSignal.timeout(CAGE_READY_TIMEOUT_MS),
  });
  let stdout = '', stderr = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  if (input) {
    child.stdin.on('error', () => {}); // An early shell exit is reported by its status below.
    child.stdin.end(input);
  }
  const [code] = await once(child, 'close');
  if (code !== 0) throw new Error(stderr.trim() || 'The Windows monitor cage probe failed.');
  return stdout.trim();
}

export async function verifyWin32MonitorHost(config) {
  const helper = await ensureWin32Helper({ cachedOnly: true });
  const bootstrap = monitorBootstrapEnvironment();
  const testBase = process.env.FUTUREAIDE_TEST_ADMISSION_BASE;
  let root;
  if (testBase) root = path.resolve(testBase, 'FutureAide.WorkerAdmission.v2');
  else if (helper) root = await admissionRoot();
  else {
    const locate = '[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); '
      + '[Console]::WriteLine([Environment]::GetFolderPath([Environment+SpecialFolder]::CommonApplicationData))';
    const base = await runHiddenMonitorCommand(monitorPowerShell(), monitorPowerShellArgs(locate), bootstrap);
    if (!path.isAbsolute(base)) throw new Error('CommonApplicationData is unavailable.');
    root = path.join(base, 'FutureAide.WorkerAdmission.v2');
  }
  const options = { job: workerJobName(root), tree: workerTreeName({ token: randomUUID() }), policy: workerPolicy(config),
    exe: process.execPath, script: MONITOR_SCRIPT, directory: process.cwd(), pid: process.pid };
  // Exercise the production dual-Job CreateWorker while it is still suspended.
  // A cold cache builds the unchanged source in memory as a library.
  const probe = String.raw`
        $ErrorActionPreference = 'Stop'
        $ProgressPreference = 'SilentlyContinue'
        if ($env:FA_MONITOR_HELPER) {
          $type = [Reflection.Assembly]::LoadFrom($env:FA_MONITOR_HELPER).GetType('Program', $true)
        } else {
          $source = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd()))
          $type = Add-Type -TypeDefinition $source -PassThru | Where-Object Name -eq 'Program'
        }
        $probe = ConvertFrom-Json -InputObject $env:FA_MONITOR_PROBE
        $flags = [Reflection.BindingFlags]'NonPublic,Static'
        $sharedArgs = [object[]]@([string]$probe.job, [uint32]$probe.policy.cpuRate, [int]0)
        $shared = $type.GetMethod('OpenSharedJob', $flags).Invoke($null, $sharedArgs)
        $tree = [IntPtr]::Zero
        $close = $type.GetMethod('CloseHandle', $flags)
        try {
          $status = $sharedArgs[2]
          if ($shared -ne [IntPtr]::Zero) {
            $treeArgs = [object[]]@([string]$probe.tree, [uint32]$probe.policy.processLimit, [uint64]$probe.policy.memoryBytes,
              [uint32]0x40, [uint32]2, [int]0)
            $tree = $type.GetMethod('NewTree', $flags).Invoke($null, $treeArgs)
            $status = $treeArgs[5]
            if ($tree -ne [IntPtr]::Zero) {
              $createArgs = [object[]]@([string]$probe.exe, [string]$probe.script, [string]$probe.directory,
                [IntPtr[]]@($shared, $tree), [uint32]0x40, $null)
              $status = $type.GetMethod('CreateWorker', $flags).Invoke($null, $createArgs)
              if ($status -eq 0) {
                $child = $createArgs[5]
                try {
                  if (-not $type.GetMethod('TerminateProcess', $flags).Invoke($null, [object[]]@($child.process, [uint32]0)) -or
                      $type.GetMethod('WaitForSingleObject', $flags).Invoke($null, [object[]]@($child.process, [uint32]2000)) -ne 0) {
                    throw 'Suspended Job probe could not be stopped.'
                  }
                } finally {
                  [void]$close.Invoke($null, [object[]]@($child.thread))
                  [void]$close.Invoke($null, [object[]]@($child.process))
                }
              }
            }
          }
        } finally {
          if ($tree -ne [IntPtr]::Zero) { [void]$close.Invoke($null, [object[]]@($tree)) }
          if ($shared -ne [IntPtr]::Zero) { [void]$close.Invoke($null, [object[]]@($shared)) }
        }
        $monitor = Get-Process -Id ([int]$probe.pid)
        try {
          $membership = [object[]]@($monitor.Handle, [IntPtr]::Zero, $false)
          $check = $type.GetMethod('IsProcessInJob', $flags)
          if (-not $check.Invoke($null, $membership)) { throw 'Monitor Job membership could not be verified.' }
          [Console]::WriteLine(('{0}:{1}:{2}' -f $monitor.StartTime.ToFileTimeUtc(), [int]$membership[2], $status))
        } finally { $monitor.Dispose() }
  `;
  const result = await runHiddenMonitorCommand(monitorPowerShell(), monitorPowerShellArgs(probe),
    { ...bootstrap, FA_MONITOR_HELPER: helper ?? '', FA_MONITOR_PROBE: JSON.stringify(options) },
    helper ? undefined : Buffer.from(CSHARP_HELPER_SOURCE).toString('base64'));
  const [, startTime, inJob, status] = /^(\d+):([01]):(\d+)$/.exec(result) ?? [];
  if (!startTime) throw new Error('The Windows monitor Job probe did not report its result.');
  const sharedError = Number(status);
  return { ok: sharedError === 0, sharedError, startTime, inJob: inJob === '1' };
}

export function assertMonitorCanLaunch(env) {
  if (process.env.FUTUREAIDE_MONITOR_BROKERED === '1' || env?.FUTUREAIDE_MONITOR_BROKERED === '1') {
    throw Object.assign(new Error('A brokered shared monitor cannot start another monitor.'), {
      code: 'monitor-broker-recursion',
    });
  }
}

const WMI_MONITOR_SCRIPT = String.raw`
  $ErrorActionPreference = 'Stop'
  $ProgressPreference = 'SilentlyContinue'
  [Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
  $payload = ConvertFrom-Json -InputObject ([Console]::In.ReadToEnd())
  foreach ($file in @($payload.exe, $payload.worker)) {
    if (-not [IO.Path]::IsPathRooted($file)) { throw 'Invalid monitor launch path.' }
    $item = Get-Item -LiteralPath $file -Force
    if ($item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Invalid monitor launch file.' }
  }
  if ([IO.Path]::GetFileName($payload.exe) -ine 'node.exe' -or [IO.Path]::GetFileName($payload.worker) -ine 'scoped-worker.mjs') {
    throw 'Invalid monitor launch executable or script.'
  }
  $psSignature = Get-AuthenticodeSignature -LiteralPath (Join-Path $PSHOME 'powershell.exe')
  if ($psSignature.Status -ne 'Valid' -or $psSignature.SignerCertificate.Subject -notmatch 'O=Microsoft Corporation(?:,|$)' -or
      (Get-AuthenticodeSignature -LiteralPath $payload.exe).Status -ne 'Valid') { throw 'Invalid monitor launcher signature.' }
  $startup = ([wmiclass]'Win32_ProcessStartup').CreateInstance()
  $startup.SetPropertyValue('ShowWindow', [uint16]0)
  $startup.SetPropertyValue('CreateFlags', [uint32]0x08000000)
  $startup.SetPropertyValue('EnvironmentVariables', [string[]]$payload.env)
  $process = [wmiclass]'Win32_Process'
  $request = $process.GetMethodParameters('Create')
  $request.SetPropertyValue('CommandLine', [string]$payload.commandLine)
  $request.SetPropertyValue('CurrentDirectory', [string]$payload.cwd)
  $request.SetPropertyValue('ProcessStartupInformation', $startup)
  $result = $process.InvokeMethod('Create', $request, $null)
  if ($result.ReturnValue -eq 21) {
    $startup.SetPropertyValue('CreateFlags', [uint32]0x08000400)
    $request.SetPropertyValue('ProcessStartupInformation', $startup)
    $result = $process.InvokeMethod('Create', $request, $null)
  }
  if ($result.ReturnValue -ne 0) { throw ('Win32_Process.Create failed: ' + $result.ReturnValue) }
  [Console]::WriteLine("LAUNCHED" + [char]9 + $result.ProcessId)
`;

const quoteWindowsArg = value => '"' + value.replace(/(\\*)"/g, '$1$1\\"').replace(/\\+$/, '$&$&') + '"';

export function takeMonitorStartup() {
  const value = process.env[MONITOR_STARTUP_ENV];
  if (value === undefined) return undefined;
  delete process.env[MONITOR_STARTUP_ENV];
  const startup = JSON.parse(value);
  if (!Number.isSafeInteger(startup?.port) || startup.port < 1 || startup.port > 65535
      || !validRoster(startup.launchToken) || !validRoster(startup.roster)) throw invalidMonitorLaunch();
  return startup;
}

export async function reportMonitorHost(startup, status, { roster = startup.roster, win32Error = 0 } = {}) {
  const response = await fetch('http://127.0.0.1:' + startup.port + '/' + status, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(CAGE_READY_TIMEOUT_MS),
    headers: { 'x-monitor-token': startup.launchToken, 'x-monitor-pid': String(process.pid),
      'x-monitor-roster': roster, 'x-monitor-error': String(win32Error) },
  });
  if (response.status !== 204) throw new Error('The monitor host confirmation was rejected.');
}

export async function spawnWin32Monitor([script, ...argv], env = process.env, { invokeWmi, roster } = {}) {
  assertMonitorCanLaunch(env);
  if (script !== MONITOR_SCRIPT || !validRoster(roster)) throw invalidMonitorLaunch();
  validateMonitorArgs(argv);
  const exe = process.execPath, args = [script, ...argv], cwd = process.cwd();
  const bootstrap = monitorBootstrapEnvironment();
  const environment = monitorApplicationEnvironment(env);
  const noProxy = environment.get('NO_PROXY');
  environment.set('NO_PROXY', '127.0.0.1,localhost,::1' + (noProxy ? ',' + noProxy : ''));
  const restricted = cause => Object.assign(new Error('The host Windows Job prevents the shared monitor from detaching.', { cause }), {
    code: 'monitor-host-job-restricted',
  });
  const attempt = async (wmi, breakawayError) => {
    const token = randomBytes(32), launchToken = token.toString('hex');
    const started = Promise.withResolvers(), confirmed = Promise.withResolvers();
    const timeout = new AbortController();
    let accepted = false;
    const server = createServer({ maxHeaderSize: 2048 }, async (request, response) => {
      const reject = code => response.writeHead(code, { Connection: 'close' }).end(() => request.socket.destroy());
      const { 'transfer-encoding': encoding, 'content-length': length } = request.headers;
      if (encoding !== undefined || (length !== undefined && !/^0+$/.test(length))) return reject(413);
      const { 'x-monitor-token': candidate, 'x-monitor-pid': pid, 'x-monitor-roster': binding,
        'x-monitor-error': error } = request.headers;
      const status = request.url?.slice(1);
      if (request.method !== 'POST' || !['host-ready', 'host-enclosed', 'host-restricted'].includes(status)
          || !validRoster(candidate) || !timingSafeEqual(Buffer.from(candidate, 'hex'), token)
          || binding !== roster || !/^[1-9]\d*$/.test(pid ?? '')
          || (status === 'host-restricted' && !/^\d+$/.test(error ?? ''))) {
        return reject(403);
      }
      try {
        for await (const chunk of request.iterator({ destroyOnReturn: false })) {
          if (chunk.length) return reject(413);
        }
      } catch { return; }
      // WMI can start the child before the provider returns its PID.
      const expectedPid = await started.promise;
      if (accepted || Number(pid) !== expectedPid) return reject(403);
      accepted = true;
      response.writeHead(204).end(() => confirmed.resolve({ status, win32Error: Number(error) }));
    });
    try {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const startup = JSON.stringify({ port: server.address().port, launchToken, roster });
      const childEnv = { ...bootstrap, ...Object.fromEntries(environment), [MONITOR_STARTUP_ENV]: startup };
      delete childEnv[MONITOR_BROKERED_ENV];
      let pid;
      if (wmi) {
        childEnv[MONITOR_BROKERED_ENV] = '1';
        const envList = Object.entries(childEnv).map(([key, value]) => key + '=' + value);
        const payload = JSON.stringify({ exe, worker: script, cwd, env: envList,
          commandLine: [exe, ...args].map(quoteWindowsArg).join(' ') });
        const launch = () => runHiddenMonitorCommand(monitorPowerShell(), monitorPowerShellArgs(WMI_MONITOR_SCRIPT),
          bootstrap, Buffer.from(payload, 'utf8'));
        const result = invokeWmi ? await invokeWmi([exe, ...args], { launch, breakawayError, env: childEnv }) : await launch();
        const launched = /^LAUNCHED\t([1-9]\d*)$/.exec(result);
        if (!launched) throw new Error('The Windows launcher did not start the monitor.');
        pid = Number(launched[1]);
      } else {
        const child = spawn(exe, args, { cwd, detached: true, windowsHide: true, stdio: 'ignore', env: childEnv });
        await once(child, 'spawn');
        child.unref();
        pid = child.pid;
      }
      started.resolve(pid);
      const answer = await Promise.race([confirmed.promise, delay(CAGE_READY_TIMEOUT_MS, undefined, { signal: timeout.signal })]);
      if (answer?.status === 'host-ready') return pid;
      if (answer?.status === 'host-enclosed') {
        throw Object.assign(new Error('The shared monitor still belongs to the invoking Windows Job.'), { enclosed: true });
      }
      if (answer?.status === 'host-restricted') {
        throw Object.assign(new Error('The shared monitor could not enter the aggregate worker cage.'), {
          win32Error: answer.win32Error,
        });
      }
      throw new Error('The shared monitor did not confirm startup.');
    } finally {
      started.resolve();
      timeout.abort();
      server.close();
      server.closeAllConnections();
    }
  };
  try { return await attempt(false); }
  catch (breakawayError) {
    if (breakawayError.win32Error !== 5 && !breakawayError.enclosed) throw restricted(breakawayError);
    try { return await attempt(true, breakawayError); }
    catch (wmiError) { throw restricted(new AggregateError([breakawayError, wmiError])); }
  }
}

async function recordWorkerExclusiveTimeout(directory, error) {
  const { writeJsonFile, isAgyStateFileBusy } = await import('./agy-cli-runner.mjs');
  const state = JSON.parse(await readFile(path.join(directory, 'state.json'), 'utf8'));
  if (state.state !== 'running' || state.phase !== 'starting') return;
  const endedAt = new Date().toISOString();
  const snapshot = {
    ...state, state: 'failed', phase: 'exited', endedAt, updatedAt: endedAt, heartbeatAt: endedAt,
    workerPid: process.pid, notSent: true, error: { code: error.code, message: error.message, notSent: true },
  };
  // All three turn readers accept the terminal snapshot when a reader keeps
  // state.json locked. Use the same atomic writer and publication budget.
  try {
    await writeJsonFile(directory, 'state.json', snapshot, { retryMs: 30000, mode: 0o600 });
  } catch (publishError) {
    if (!isAgyStateFileBusy(publishError)) throw publishError;
    await writeJsonFile(directory, 'terminal.json', snapshot, { mode: 0o600 });
  }
}

/**
 * Bind the current Worker process to a Windows Job Object configured with
 * JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE (0x2000). A lightweight windowless holder
 * owns the Job handle and waits on the Worker's kernel process handle: the
 * instant the Worker exits normally, throws, or is killed, the holder closes
 * the Job handle and the Windows kernel terminates every descendant process
 * (including grandchildren orphaned by an exited intermediate cmd.exe).
 */
export async function attachCurrentProcessToJobCage() {
  try {
    activeWorkerSlot ??= await activateWorkerSlot();
    let result;
    if (activeWorkerSlot?.prebound) {
      const [pid, jobName, treeName, status] = (await readFile(
        path.join(activeWorkerSlot.directory, 'worker-job.ready'), 'utf8')).split(/\r?\n/);
      activeCagePid = Number(pid);
      result = activeCageResult = decodeCageResult(status, activeCagePid, jobName, treeName);
    } else if (process.platform === 'win32') result = await attachWin32JobCage(activeWorkerSlot?.priority);
    else result = { ok: true, supported: false, mode: 'unsupported' };
    if (activeWorkerSlot && !activeWorkerSlot.executing) {
      await enterWorkerExecution(activeWorkerSlot, result);
      activeWorkerSlot.executing = true;
    }
    return result;
  } catch (error) {
    const index = process.argv.indexOf('--turn');
    const directory = index >= 0 ? process.argv[index + 1] : undefined;
    let message = 'FutureAide worker startup was fenced: ' + error.message + '\n';
    if (error.cause) message += 'Worker slot cleanup failed: ' + error.cause.message + '\n';
    if (directory && error.code === EXCLUSIVE_TIMEOUT_CODE) {
      try { await recordWorkerExclusiveTimeout(directory, error); }
      catch (publishError) { message += 'Failed to publish the worker terminal state: ' + publishError.message + '\n'; }
    }
    if (directory) await writeFile(path.join(directory, 'worker.stderr.log'), message, { flag: 'a', mode: 0o600 })
      .catch(logError => { message += 'Failed to write the worker startup log: ' + logError.message + '\n'; });
    await new Promise(resolve => process.stderr.write(message, resolve));
    process.exit(1);
  }
}

async function attachWin32JobCage(priority) {
  if (activeCagePid && isProcessAlive(activeCagePid)) {
    return activeCageResult;
  }
  if (activeCagePromise) return activeCagePromise;
  const tier = workerPriority(priority);

  activeCagePromise = (async () => {
    const helper = await ensureWin32Helper();
    if (helper) {
      return await new Promise(resolve => {
        let settled = false;
        let stdoutText = '';
        let stderrText = '';
        const finish = value => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          try { child.stdout?.destroy(); } catch { /* ignore */ }
          try { child.stderr?.destroy(); } catch { /* ignore */ }
          try { child.unref(); } catch { /* ignore */ }
          resolve(value);
        };
        const child = spawn(helper, ['cage', String(process.pid), tier], {
          detached: true,
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
        });
        const timer = setTimeout(() => {
          try { child.kill(); } catch { /* ignore */ }
          finish({ ok: false, supported: true, error: 'Timed out waiting for Job Object cage holder.' });
        }, CAGE_READY_TIMEOUT_MS);
        timer.unref?.();

        child.stdout.on('data', chunk => {
          stdoutText = (stdoutText + String(chunk)).slice(0, 1024);
          const line = stdoutText.split(/\r?\n/)[0];
          if (stdoutText.includes('\n') && /^READY(?:\t|$)/.test(line)) {
            activeCagePid = child.pid ?? null;
            activeCageResult = { ok: true, supported: true, cagePid: activeCagePid };
            finish(activeCageResult);
          }
        });
        child.stderr.on('data', chunk => {
          stderrText = (stderrText + String(chunk)).slice(0, 1024);
        });
        child.once('error', error => {
          finish({ ok: false, supported: true, error: String(error?.message ?? error) });
        });
        child.once('exit', code => {
          finish({
            ok: false,
            supported: true,
            error: `Job cage holder exited early (code ${code ?? 'unknown'}): ${stderrText.trim().slice(0, 240)}`,
          });
        });
      });
    }

    // Fallback when csc.exe is unavailable: PowerShell P/Invoke Job Object holder.
    const psScript = [
      '$ErrorActionPreference = "Stop"',
      'Add-Type -TypeDefinition @"',
      'using System; using System.Runtime.InteropServices;',
      'public static class FaJob {',
      '  [StructLayout(LayoutKind.Sequential)] public struct BL { public long a,b; public uint LimitFlags; public UIntPtr c,d; public uint e; public UIntPtr f; public uint g,h; }',
      '  [StructLayout(LayoutKind.Sequential)] public struct IO { public ulong a,b,c,d,e,f; }',
      '  [StructLayout(LayoutKind.Sequential)] public struct EL { public BL Basic; public IO Io; public UIntPtr a,b,c,d; }',
      '  [DllImport("kernel32.dll", SetLastError=true)] public static extern IntPtr OpenProcess(uint a, bool b, int pid);',
      '  [DllImport("kernel32.dll", SetLastError=true)] public static extern IntPtr CreateJobObject(IntPtr a, string n);',
      '  [DllImport("kernel32.dll", SetLastError=true)] public static extern bool SetInformationJobObject(IntPtr j, int c, ref EL i, int s);',
      '  [DllImport("kernel32.dll", SetLastError=true)] public static extern bool AssignProcessToJobObject(IntPtr j, IntPtr p);',
      '  [DllImport("kernel32.dll", SetLastError=true)] public static extern uint WaitForSingleObject(IntPtr h, uint ms);',
      '  [DllImport("kernel32.dll", SetLastError=true)] public static extern bool CloseHandle(IntPtr h);',
      '}',
      '"@',
      `$hProc = [FaJob]::OpenProcess(0x00100101, $false, ${process.pid})`,
      '$hJob = [FaJob]::CreateJobObject([IntPtr]::Zero, $null)',
      '$el = New-Object FaJob+EL; $el.Basic.LimitFlags = 0x2000',
      'if (-not [FaJob]::SetInformationJobObject($hJob, 9, [ref]$el, [Runtime.InteropServices.Marshal]::SizeOf($el))) { exit 4 }',
      'if (-not [FaJob]::AssignProcessToJobObject($hJob, $hProc)) { exit 5 }',
      '[Console]::Out.WriteLine("READY"); [Console]::Out.Flush()',
      '[void][FaJob]::WaitForSingleObject($hProc, 0xFFFFFFFF)',
      '[void][FaJob]::CloseHandle($hJob); [void][FaJob]::CloseHandle($hProc)',
    ].join('\n');

    return await new Promise(resolve => {
      let settled = false;
      let stdoutText = '';
      const finish = value => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try { child.stdout?.destroy(); } catch { /* ignore */ }
        try { child.unref(); } catch { /* ignore */ }
        resolve(value);
      };
      const child = spawn('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', psScript], {
        detached: true,
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsHide: true,
      });
      const timer = setTimeout(() => {
        try { child.kill(); } catch { /* ignore */ }
        finish({ ok: false, supported: true, error: 'Timed out starting fallback Job cage.' });
      }, CAGE_READY_TIMEOUT_MS);
      timer.unref?.();
      child.stdout.on('data', chunk => {
        stdoutText += String(chunk);
        if (stdoutText.includes('READY')) {
          activeCagePid = child.pid ?? null;
          activeCageResult = { ok: true, supported: true, cagePid: activeCagePid };
          finish(activeCageResult);
        }
      });
      child.once('error', err => finish({ ok: false, supported: true, error: String(err?.message ?? err) }));
      child.once('exit', code => finish({ ok: false, supported: true, error: `Fallback Job cage exited (${code})` }));
    });
  })();

  try {
    return await activeCagePromise;
  } finally {
    activeCagePromise = null;
  }
}

export function lowerBackgroundProcessPriority({ cachedOnly = false } = {}) {
  try {
    setPriority(process.pid, osConstants.priority.PRIORITY_BELOW_NORMAL);
  } catch { /* ignore */ }
  if (process.platform !== 'win32') return;
  try {
    ensureWin32Helper({ cachedOnly }).then(helper => {
      if (!helper) return;
      try {
        const child = spawn(helper, ['lower-background', String(process.pid)], {
          stdio: 'ignore',
          windowsHide: true,
        });
        child.on('error', () => {});
        child.unref();
      } catch { /* ignore */ }
    }).catch(() => {});
  } catch { /* ignore */ }
}

export async function queryWin32ProcessPriorities(pid) {
  if (process.platform !== 'win32' || !Number.isSafeInteger(pid) || pid <= 0) return null;
  if (!isProcessAlive(pid)) return null;
  const helper = await ensureWin32Helper();
  if (!helper) return null;
  try {
    const { stdout } = await execFileAsync(helper, ['query-priorities', String(pid)], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: HELPER_TIMEOUT_MS,
      maxBuffer: 64 * 1024,
    });
    const parts = String(stdout ?? '').trim().split('\t');
    if (parts.length < 3) return null;
    const [priorityClass, ioPriority, pagePriority] = parts.map(Number);
    if (!Number.isSafeInteger(priorityClass) || priorityClass <= 0) return null;
    return { priorityClass, ioPriority, pagePriority };
  } catch {
    return null;
  }
}

export async function queryWin32WorkerJob(jobName, pid) {
  if (process.platform !== 'win32' || !isProcessAlive(pid)) return null;
  const helper = await ensureWin32Helper();
  if (!helper) return null;
  try {
    const { stdout } = await execFileAsync(helper, ['job-member', jobName, String(pid)], {
      windowsHide: true, encoding: 'utf8', timeout: 2500,
    });
    const [member, cpuFlags, cpuRate, priorityClass] = stdout.trim().split('\t').map(Number);
    return { member: member === 1, cpuFlags, cpuRate, priorityClass };
  } catch { return null; }
}

/**
 * Fast Win32 process startTime (UTC FileTime 100ns ticks, identical to
 * StartTime.ToFileTimeUtc()) and parentProcessId query (~15ms, zero PowerShell).
 */
export async function queryWin32ProcessInfo(pid) {
  if (process.platform !== 'win32' || !Number.isSafeInteger(pid) || pid <= 0) return null;
  if (!isProcessAlive(pid)) return null;
  const helper = await ensureWin32Helper();
  if (!helper) return null;
  try {
    const { stdout } = await execFileAsync(helper, ['proc-info', String(pid)], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: HELPER_TIMEOUT_MS,
      maxBuffer: 64 * 1024,
    });
    const trimmed = String(stdout ?? '').trim();
    const tab = trimmed.indexOf('\t');
    if (tab <= 0) return null;
    const startTime = trimmed.slice(0, tab).trim();
    const ppidRaw = Number.parseInt(trimmed.slice(tab + 1).trim(), 10);
    if (!/^\d+$/.test(startTime)) return null;
    return {
      startTime,
      parentPid: Number.isSafeInteger(ppidRaw) && ppidRaw > 0 ? ppidRaw : null,
    };
  } catch {
    return null;
  }
}

async function killSingleTree(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid) return false;
  if (!isProcessAlive(pid)) return false;
  if (process.platform !== 'win32') {
    try { process.kill(-pid, 'SIGKILL'); } catch { /* not a process group leader */ }
    try { process.kill(pid, 'SIGKILL'); return true; }
    catch (error) { return error?.code !== 'ESRCH'; }
  }
  const child = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  const code = await new Promise(resolve => {
    child.once('exit', value => resolve(value ?? null));
    child.once('error', () => resolve(-1));
  });
  return code === 0 || !isProcessAlive(pid);
}

function buildSearchSpec({ turnDir, runId, sessionId }) {
  const rawCmd = [];
  const rawEnv = [];
  if (typeof turnDir === 'string' && turnDir.trim().length > 8) {
    const trimmed = turnDir.trim();
    const resolved = path.resolve(trimmed);
    rawCmd.push(trimmed, resolved, resolved.replace(/\\/g, '/'), resolved.replace(/\\/g, '\\\\'));
    rawEnv.push(`FUTUREAIDE_TURN_DIR=${trimmed}`, `FUTUREAIDE_TURN_DIR=${resolved}`);
  }
  if (typeof runId === 'string' && runId.trim().length > 8) {
    const trimmed = runId.trim();
    rawCmd.push(trimmed);
    rawEnv.push(`FUTUREAIDE_RUN_ID=${trimmed}`);
  }
  // Note: sessionId can be shared across sequential turns of the same persistent session;
  // only match sessionId when neither turnDir nor runId was given, so finishing turn 1
  // never kills a sibling turn or shared session watcher.
  if (!rawCmd.length && typeof sessionId === 'string' && sessionId.trim().length > 8) {
    rawCmd.push(sessionId.trim());
  }
  const dedup = list => {
    const seen = new Set();
    const out = [];
    for (const item of list) {
      if (typeof item !== 'string' || item.length <= 8) continue;
      const key = item.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(item);
    }
    return out;
  };
  return { cmdMarkers: dedup(rawCmd), envExactLines: dedup(rawEnv) };
}

function runWin32ProcessCommand(command, args, input) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true, timeout: HELPER_TIMEOUT_MS,
    });
    let out = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => { out += chunk; });
    child.once('error', reject);
    child.once('close', code => {
      if (code === 0) resolve(out);
      else reject(new Error('Process command exited with code ' + code));
    });
    child.stdin.once('error', reject);
    child.stdin.end(input, 'utf8');
  });
}

async function scanWin32Pids(command, args, input, excludePids) {
  const stdout = await runWin32ProcessCommand(command, args, input);
  return stdout.trim().split(/\r?\n/).filter(Boolean).map(line => {
    const pid = Number(line.trim());
    if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('Invalid PID from orphan enumeration');
    return pid;
  }).filter(pid => !excludePids.has(pid));
}

function win32MarkerInput({ cmdMarkers, envExactLines }) {
  return [...cmdMarkers.map(m => `CMD:${m}`), ...envExactLines.map(e => `ENV:${e}`)].join('\n') + '\n';
}

async function findOrphansWin32({ cmdMarkers, envExactLines }, excludePids) {
  if (!cmdMarkers.length && !envExactLines.length) return [];
  const helper = await ensureWin32Helper();
  if (helper) {
    try {
      return await scanWin32Pids(helper, ['find-orphans', [...excludePids].join(',')],
        win32MarkerInput({ cmdMarkers, envExactLines }), excludePids);
    } catch {
      // Fall through to CIM command-line scan if helper fails.
    }
  }

  if (!cmdMarkers.length) throw new Error('CIM cannot enumerate environment markers');
  // Fallback CIM scan by CommandLine when csc.exe helper is unavailable.
  const script = [
    '$ErrorActionPreference = "Stop"',
    '[Console]::InputEncoding = [System.Text.Encoding]::UTF8',
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
    '$markers = @([Console]::In.ReadToEnd() -split "\\r?\\n" | Where-Object { $_.Length -gt 8 })',
    'if ($markers.Count -eq 0) { exit 0 }',
    'foreach ($p in @(Get-CimInstance Win32_Process -ErrorAction Stop)) {',
    '  $cmd = [string]$p.CommandLine',
    '  if (-not $cmd) { continue }',
    '  foreach ($m in $markers) {',
    '    if ($cmd.IndexOf($m, [StringComparison]::OrdinalIgnoreCase) -ge 0) { [Console]::Out.WriteLine($p.ProcessId); break }',
    '  }',
    '}',
  ].join('\n');
  return scanWin32Pids('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script],
    cmdMarkers.join('\n') + '\n', excludePids);
}

const procCommandLine = pid => `/proc/${pid}/cmdline`;
const procEnvironment = pid => `/proc/${pid}/environ`;

async function findOrphansPosix({ cmdMarkers, envExactLines }, excludePids) {
  if (!cmdMarkers.length && !envExactLines.length) return [];
  const lowerCmd = cmdMarkers.map(m => m.toLowerCase());
  const lowerEnv = envExactLines.map(e => e.toLowerCase());
  const matched = [];
  const entries = await readdir('/proc');
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number.parseInt(name, 10);
    if (!Number.isSafeInteger(pid) || pid <= 1 || excludePids.has(pid)) continue;
    try {
      const cmd = (await readFile(procCommandLine(pid), 'utf8').catch(() => '')).split('\0').join(' ').toLowerCase();
      if (lowerCmd.some(m => cmd.includes(m))) { matched.push(pid); continue; }
      const envEntries = (await readFile(procEnvironment(pid), 'utf8').catch(() => '')).split('\0').map(s => s.toLowerCase());
      if (lowerEnv.some(e => envEntries.includes(e))) matched.push(pid);
    } catch { /* process exited */ }
  }
  return matched;
}

export async function killVerifiedProcessTree(pid, { creationDate, turnDir, runId, sessionId } = {}) {
  if (!Number.isSafeInteger(pid) || pid <= 4 || pid === process.pid) return { ok: false };
  const exited = { ok: true, exited: true };
  const reused = { ok: true, reused: true };
  const killed = { ok: true, reused: false };
  const spec = buildSearchSpec({ turnDir, runId, sessionId });
  if (process.platform === 'win32') {
    let ticks = '';
    if (creationDate != null) {
      const ms = creationDate instanceof Date ? creationDate.getTime() : Date.parse(creationDate);
      if (!Number.isFinite(ms)) return { ok: false };
      ticks = String(BigInt(ms) * 10000n + 116444736000000000n);
    }
    const helper = await ensureWin32Helper();
    if (helper) {
      try {
        const result = await runWin32ProcessCommand(helper, ['kill-verified-tree', String(pid), ticks], win32MarkerInput(spec));
        switch (result.trim()) {
          case 'KILLED': return killed;
          case 'EXITED': return exited;
          case 'REUSED': return reused;
        }
      } catch { /* the helper could not verify termination */ }
      return { ok: false };
    }
    return isProcessAlive(pid) ? { ok: false } : exited;
  }

  if (!isProcessAlive(pid)) return exited;
  if (creationDate != null || (!spec.cmdMarkers.length && !spec.envExactLines.length)) return { ok: false };
  try {
    const cmd = readFileSync(procCommandLine(pid), 'utf8').split('\0').join(' ').toLowerCase();
    let matches = spec.cmdMarkers.some(marker => cmd.includes(marker.toLowerCase()));
    if (!matches && spec.envExactLines.length) {
      const env = readFileSync(procEnvironment(pid), 'utf8').toLowerCase().split('\0');
      matches = spec.envExactLines.some(marker => env.includes(marker.toLowerCase()));
    }
    if (!matches) return reused;
    process.kill(pid, 'SIGKILL');
    return killed;
  } catch {
    return isProcessAlive(pid) ? { ok: false } : exited;
  }
}

/**
 * Terminate recorded PIDs (`taskkill /PID <pid> /T /F`) and sweep any surviving
 * orphan descendants whose command line or environment carries `turnDir`, `runId`,
 * or `sessionId` (catching grandchildren detached when an intermediate `cmd.exe`
 * exited early).
 */
export async function killProcessCage({ pids = [], turnDir, runId, sessionId } = {}, {
  findOrphans = process.platform === 'win32' ? findOrphansWin32 : findOrphansPosix,
} = {}) {
  const killed = new Set();
  const excluded = new Set([
    process.pid,
    ...(Number.isSafeInteger(activeCagePid) && activeCagePid > 0 ? [activeCagePid] : []),
  ]);

  const directPids = [...new Set(
    (Array.isArray(pids) ? pids : [pids])
      .filter(pid => Number.isSafeInteger(pid) && pid > 0 && !excluded.has(pid)),
  )];

  for (const pid of directPids) {
    if (isProcessAlive(pid)) {
      await killSingleTree(pid);
      killed.add(pid);
    }
  }

  const searchSpec = buildSearchSpec({ turnDir, runId, sessionId });
  if (searchSpec.cmdMarkers.length || searchSpec.envExactLines.length) {
    for (let pass = 0; ; pass++) {
      let orphans;
      try {
        orphans = await findOrphans(searchSpec, excluded);
        if (!Array.isArray(orphans)) throw new Error('Orphan enumeration did not return a PID list');
      }
      catch { return { ok: false, code: 'cage-enumeration-failed', killed: [...killed] }; }
      if (!orphans.length) break;
      if (pass === 2) return { ok: false, code: 'cage-processes-still-running', killed: [...killed] };
      for (const pid of orphans) {
        const result = await killVerifiedProcessTree(pid, { turnDir, runId, sessionId });
        if (result.ok && !result.exited && !result.reused) killed.add(pid);
      }
      await delay(40);
    }
  }

  const tracked = [...new Set([...directPids, ...killed])];
  const deadline = Date.now() + 1500;
  while (Date.now() < deadline && tracked.some(pid => isProcessAlive(pid))) {
    await delay(40);
  }

  const remaining = tracked.filter(pid => isProcessAlive(pid));
  return {
    ok: remaining.length === 0,
    killed: [...killed],
  };
}
