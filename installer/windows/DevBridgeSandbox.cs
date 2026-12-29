using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using System.Web.Script.Serialization;

namespace DevBridgeSandbox
{
    internal static class Native
    {
        public const uint EXTENDED_STARTUPINFO_PRESENT = 0x00080000;
        public const uint CREATE_UNICODE_ENVIRONMENT = 0x00000400;
        public const uint CREATE_NEW_PROCESS_GROUP = 0x00000200;
        public const uint CREATE_NO_WINDOW = 0x08000000;
        public const uint CREATE_SUSPENDED = 0x00000004;
        public const uint STARTF_USESTDHANDLES = 0x00000100;
        public const uint HANDLE_FLAG_INHERIT = 0x00000001;
        public const uint INFINITE = 0xFFFFFFFF;
        public const uint WAIT_OBJECT_0 = 0x00000000;
        public const uint WAIT_TIMEOUT = 0x00000102;
        public const uint STILL_ACTIVE = 259;

        public const int PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES = 0x00020009;
        public const int PROC_THREAD_ATTRIBUTE_HANDLE_LIST = 0x00020002;
        public const int JobObjectExtendedLimitInformation = 9;
        public const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;
        public const uint JOB_OBJECT_LIMIT_ACTIVE_PROCESS = 0x00000008;

        public const uint SE_GROUP_ENABLED = 0x00000004;
        public const string INTERNET_CLIENT_SID = "S-1-15-3-1";

        [StructLayout(LayoutKind.Sequential)]
        public struct SECURITY_ATTRIBUTES
        {
            public int nLength;
            public IntPtr lpSecurityDescriptor;
            [MarshalAs(UnmanagedType.Bool)]
            public bool bInheritHandle;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct SECURITY_CAPABILITIES
        {
            public IntPtr AppContainerSid;
            public IntPtr Capabilities;
            public uint CapabilityCount;
            public uint Reserved;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct SID_AND_ATTRIBUTES
        {
            public IntPtr Sid;
            public uint Attributes;
        }

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        public struct STARTUPINFOW
        {
            public int cb;
            public string lpReserved;
            public string lpDesktop;
            public string lpTitle;
            public int dwX;
            public int dwY;
            public int dwXSize;
            public int dwYSize;
            public int dwXCountChars;
            public int dwYCountChars;
            public int dwFillAttribute;
            public uint dwFlags;
            public short wShowWindow;
            public short cbReserved2;
            public IntPtr lpReserved2;
            public IntPtr hStdInput;
            public IntPtr hStdOutput;
            public IntPtr hStdError;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct STARTUPINFOEXW
        {
            public STARTUPINFOW StartupInfo;
            public IntPtr lpAttributeList;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct PROCESS_INFORMATION
        {
            public IntPtr hProcess;
            public IntPtr hThread;
            public uint dwProcessId;
            public uint dwThreadId;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct JOBOBJECT_BASIC_LIMIT_INFORMATION
        {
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
        public struct IO_COUNTERS
        {
            public ulong ReadOperationCount;
            public ulong WriteOperationCount;
            public ulong OtherOperationCount;
            public ulong ReadTransferCount;
            public ulong WriteTransferCount;
            public ulong OtherTransferCount;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION
        {
            public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
            public IO_COUNTERS IoInfo;
            public UIntPtr ProcessMemoryLimit;
            public UIntPtr JobMemoryLimit;
            public UIntPtr PeakProcessMemoryUsed;
            public UIntPtr PeakJobMemoryUsed;
        }

        [DllImport("userenv.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern int CreateAppContainerProfile(
            string pszAppContainerName,
            string pszDisplayName,
            string pszDescription,
            IntPtr pCapabilities,
            uint dwCapabilityCount,
            out IntPtr ppSidAppContainerSid);

        [DllImport("userenv.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern int DeriveAppContainerSidFromAppContainerName(
            string pszAppContainerName,
            out IntPtr ppsidAppContainerSid);

        [DllImport("userenv.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern int DeleteAppContainerProfile(string pszAppContainerName);

        [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool ConvertSidToStringSidW(IntPtr pSid, out IntPtr strSid);

        [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool ConvertStringSidToSidW(string stringSid, out IntPtr ptrSid);

        [DllImport("advapi32.dll", SetLastError = true)]
        public static extern IntPtr FreeSid(IntPtr pSid);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern IntPtr LocalFree(IntPtr hMem);

        [DllImport("kernel32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool InitializeProcThreadAttributeList(
            IntPtr lpAttributeList,
            int dwAttributeCount,
            int dwFlags,
            ref IntPtr lpSize);

        [DllImport("kernel32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool UpdateProcThreadAttribute(
            IntPtr lpAttributeList,
            uint dwFlags,
            IntPtr attribute,
            IntPtr lpValue,
            IntPtr cbSize,
            IntPtr lpPreviousValue,
            IntPtr lpReturnSize);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern void DeleteProcThreadAttributeList(IntPtr lpAttributeList);

        [DllImport("kernel32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool CreatePipe(
            out IntPtr hReadPipe,
            out IntPtr hWritePipe,
            ref SECURITY_ATTRIBUTES lpPipeAttributes,
            uint nSize);

        [DllImport("kernel32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool SetHandleInformation(
            IntPtr hObject,
            uint dwMask,
            uint dwFlags);

        [DllImport("kernel32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool ReadFile(
            IntPtr hFile,
            byte[] lpBuffer,
            uint nNumberOfBytesToRead,
            out uint lpNumberOfBytesRead,
            IntPtr lpOverlapped);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool CreateProcessW(
            string lpApplicationName,
            StringBuilder lpCommandLine,
            IntPtr lpProcessAttributes,
            IntPtr lpThreadAttributes,
            [MarshalAs(UnmanagedType.Bool)] bool bInheritHandles,
            uint dwCreationFlags,
            IntPtr lpEnvironment,
            string lpCurrentDirectory,
            ref STARTUPINFOEXW lpStartupInfo,
            out PROCESS_INFORMATION lpProcessInformation);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern uint ResumeThread(IntPtr hThread);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);

        [DllImport("kernel32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool GetExitCodeProcess(IntPtr hProcess, out uint lpExitCode);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern IntPtr CreateJobObjectW(IntPtr lpJobAttributes, string lpName);

        [DllImport("kernel32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool SetInformationJobObject(
            IntPtr hJob,
            int jobObjectInfoClass,
            IntPtr lpJobObjectInfo,
            uint cbJobObjectInfoLength);

        [DllImport("kernel32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);

        [DllImport("kernel32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool TerminateJobObject(IntPtr hJob, uint uExitCode);

        [DllImport("kernel32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool CloseHandle(IntPtr hObject);
    }

    internal sealed class ExecConfig
    {
        public string profileName { get; set; }
        public string executable { get; set; }
        public string[] args { get; set; }
        public string cwd { get; set; }
        public string[] writableDirs { get; set; }
        public string[] readonlyDirs { get; set; }
        public bool allowNetwork { get; set; }
        public int timeoutMs { get; set; }
        public int maxActiveProcesses { get; set; }
        public Dictionary<string, string> env { get; set; }
    }

    internal static class Program
    {
        private static readonly JavaScriptSerializer Json = new JavaScriptSerializer { MaxJsonLength = int.MaxValue };

        private static string SidToString(IntPtr pSid)
        {
            IntPtr ptr;
            if (!Native.ConvertSidToStringSidW(pSid, out ptr))
            {
                return string.Empty;
            }
            try
            {
                return Marshal.PtrToStringUni(ptr) ?? string.Empty;
            }
            finally
            {
                Native.LocalFree(ptr);
            }
        }

        private static string QuoteArg(string arg)
        {
            if (arg == null) return "\"\"";
            if (arg.Length == 0) return "\"\"";
            bool needsQuote = false;
            foreach (char c in arg)
            {
                if (char.IsWhiteSpace(c) || c == '"')
                {
                    needsQuote = true;
                    break;
                }
            }
            if (!needsQuote) return arg;
            StringBuilder sb = new StringBuilder();
            sb.Append('"');
            int backslashes = 0;
            foreach (char c in arg)
            {
                if (c == '\\')
                {
                    backslashes++;
                }
                else if (c == '"')
                {
                    sb.Append('\\', backslashes * 2 + 1);
                    sb.Append('"');
                    backslashes = 0;
                }
                else
                {
                    sb.Append('\\', backslashes);
                    sb.Append(c);
                    backslashes = 0;
                }
            }
            sb.Append('\\', backslashes * 2);
            sb.Append('"');
            return sb.ToString();
        }

        private static byte[] BuildUnicodeEnvBlock(Dictionary<string, string> env)
        {
            SortedDictionary<string, string> sorted = new SortedDictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            foreach (var kv in env)
            {
                if (!string.IsNullOrEmpty(kv.Key) && kv.Value != null)
                {
                    sorted[kv.Key] = kv.Value;
                }
            }
            StringBuilder sb = new StringBuilder();
            foreach (var kv in sorted)
            {
                sb.Append(kv.Key).Append('=').Append(kv.Value).Append('\0');
            }
            sb.Append('\0');
            return Encoding.Unicode.GetBytes(sb.ToString());
        }

        private static FileSystemAccessRule GrantDirAccess(string dirPath, SecurityIdentifier sid, FileSystemRights rights)
        {
            DirectoryInfo di = new DirectoryInfo(dirPath);
            DirectorySecurity ds = di.GetAccessControl();
            FileSystemAccessRule rule = new FileSystemAccessRule(
                sid,
                rights,
                InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit,
                PropagationFlags.None,
                AccessControlType.Allow);
            ds.AddAccessRule(rule);
            di.SetAccessControl(ds);
            return rule;
        }

        private static void RevokeDirAccess(string dirPath, FileSystemAccessRule rule)
        {
            try
            {
                if (!Directory.Exists(dirPath)) return;
                DirectoryInfo di = new DirectoryInfo(dirPath);
                DirectorySecurity ds = di.GetAccessControl();
                ds.RemoveAccessRuleSpecific(rule);
                di.SetAccessControl(ds);
            }
            catch
            {
                // Best-effort cleanup; never crash after execution.
            }
        }

        private static string ReadAllPipe(IntPtr hRead, int maxBytes)
        {
            MemoryStream ms = new MemoryStream();
            byte[] buf = new byte[8192];
            while (true)
            {
                uint bytesRead;
                bool ok = Native.ReadFile(hRead, buf, (uint)buf.Length, out bytesRead, IntPtr.Zero);
                if (!ok || bytesRead == 0) break;
                int remaining = maxBytes - (int)ms.Length;
                if (remaining > 0)
                {
                    ms.Write(buf, 0, Math.Min((int)bytesRead, remaining));
                }
            }
            return Encoding.UTF8.GetString(ms.ToArray());
        }

        private static int RunProbe()
        {
            string probeName = "DevBridge.Probe." + Guid.NewGuid().ToString("N");
            IntPtr pSid = IntPtr.Zero;
            IntPtr hJob = IntPtr.Zero;
            bool profileOk = false;
            bool jobOk = false;
            string sidStr = string.Empty;
            string errorMsg = null;

            try
            {
                int hr = Native.CreateAppContainerProfile(
                    probeName,
                    "DevBridge Sandbox Probe",
                    "Temporary capability probe for DevBridge workspace isolation",
                    IntPtr.Zero,
                    0,
                    out pSid);

                if (hr == 0 && pSid != IntPtr.Zero)
                {
                    sidStr = SidToString(pSid);
                    profileOk = !string.IsNullOrEmpty(sidStr);
                }
                else
                {
                    errorMsg = "CreateAppContainerProfile failed with HRESULT 0x" + hr.ToString("X8");
                }

                hJob = Native.CreateJobObjectW(IntPtr.Zero, null);
                if (hJob != IntPtr.Zero)
                {
                    Native.JOBOBJECT_EXTENDED_LIMIT_INFORMATION jeli = new Native.JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
                    jeli.BasicLimitInformation.LimitFlags = Native.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
                    int len = Marshal.SizeOf(typeof(Native.JOBOBJECT_EXTENDED_LIMIT_INFORMATION));
                    IntPtr pJeli = Marshal.AllocHGlobal(len);
                    try
                    {
                        Marshal.StructureToPtr(jeli, pJeli, false);
                        jobOk = Native.SetInformationJobObject(hJob, Native.JobObjectExtendedLimitInformation, pJeli, (uint)len);
                    }
                    finally
                    {
                        Marshal.FreeHGlobal(pJeli);
                    }
                }
            }
            catch (Exception ex)
            {
                errorMsg = ex.Message;
            }
            finally
            {
                if (hJob != IntPtr.Zero) Native.CloseHandle(hJob);
                if (pSid != IntPtr.Zero) Native.FreeSid(pSid);
                try { Native.DeleteAppContainerProfile(probeName); } catch { }
            }

            bool ok = profileOk && jobOk;
            Console.WriteLine(Json.Serialize(new Dictionary<string, object>
            {
                { "ok", ok },
                { "osSandboxAvailable", ok },
                { "mechanism", "windows-appcontainer-jobobject" },
                { "platform", "win32" },
                { "osVersion", Environment.OSVersion.VersionString },
                { "appContainerProbeOk", profileOk },
                { "jobObjectProbeOk", jobOk },
                { "probeSidPrefix", sidStr.Length > 16 ? sidStr.Substring(0, 16) : sidStr },
                { "error", errorMsg }
            }));
            return ok ? 0 : 1;
        }

        private static int RunExec(string configPath)
        {
            string startedAt = DateTime.UtcNow.ToString("o");
            ExecConfig cfg;
            try
            {
                string raw = string.IsNullOrEmpty(configPath) ? Console.In.ReadToEnd() : File.ReadAllText(configPath, Encoding.UTF8);
                cfg = Json.Deserialize<ExecConfig>(raw);
            }
            catch (Exception ex)
            {
                Console.WriteLine(Json.Serialize(new Dictionary<string, object>
                {
                    { "ok", false },
                    { "code", "INVALID_SANDBOX_CONFIG" },
                    { "error", ex.Message },
                    { "enforcementLevel", "UNSUPPORTED" }
                }));
                return 2;
            }

            if (cfg == null || string.IsNullOrWhiteSpace(cfg.executable) || string.IsNullOrWhiteSpace(cfg.cwd))
            {
                Console.WriteLine(Json.Serialize(new Dictionary<string, object>
                {
                    { "ok", false },
                    { "code", "INVALID_SANDBOX_CONFIG" },
                    { "error", "executable and cwd are required." },
                    { "enforcementLevel", "UNSUPPORTED" }
                }));
                return 2;
            }

            string profileName = string.IsNullOrWhiteSpace(cfg.profileName)
                ? "DevBridge.Sbx." + Guid.NewGuid().ToString("N")
                : cfg.profileName;
            int timeoutMs = cfg.timeoutMs > 0 ? cfg.timeoutMs : 60000;

            IntPtr pAppContainerSid = IntPtr.Zero;
            IntPtr pNetCapSid = IntPtr.Zero;
            IntPtr pCapArray = IntPtr.Zero;
            IntPtr pSecCaps = IntPtr.Zero;
            IntPtr pAttrList = IntPtr.Zero;
            IntPtr pHandleList = IntPtr.Zero;
            IntPtr pEnvBlock = IntPtr.Zero;
            IntPtr hJob = IntPtr.Zero;
            IntPtr hOutRead = IntPtr.Zero, hOutWrite = IntPtr.Zero;
            IntPtr hErrRead = IntPtr.Zero, hErrWrite = IntPtr.Zero;
            Native.PROCESS_INFORMATION pi = new Native.PROCESS_INFORMATION();
            var appliedRules = new List<KeyValuePair<string, FileSystemAccessRule>>();
            bool profileCreated = false;
            bool timedOut = false;
            uint exitCode = 1;
            string sidStr = string.Empty;
            string stdoutStr = string.Empty;
            string stderrStr = string.Empty;
            bool cleanupOk = true;
            string initError = null;
            bool jobAssigned = false;

            try
            {
                int hr = Native.CreateAppContainerProfile(
                    profileName,
                    "DevBridge Isolated Execution",
                    "Per-execution OS-enforced workspace sandbox",
                    IntPtr.Zero,
                    0,
                    out pAppContainerSid);
                if (hr == unchecked((int)0x800700B7)) // ALREADY_EXISTS
                {
                    hr = Native.DeriveAppContainerSidFromAppContainerName(profileName, out pAppContainerSid);
                }
                if (hr != 0 || pAppContainerSid == IntPtr.Zero)
                {
                    throw new InvalidOperationException("CreateAppContainerProfile failed with HRESULT 0x" + hr.ToString("X8"));
                }
                profileCreated = true;
                sidStr = SidToString(pAppContainerSid);
                SecurityIdentifier acSid = new SecurityIdentifier(sidStr);

                // Grant ONLY explicitly authorized directories.
                if (cfg.writableDirs != null)
                {
                    foreach (string dir in cfg.writableDirs)
                    {
                        if (!string.IsNullOrWhiteSpace(dir) && Directory.Exists(dir))
                        {
                            appliedRules.Add(new KeyValuePair<string, FileSystemAccessRule>(
                                dir,
                                GrantDirAccess(dir, acSid, FileSystemRights.FullControl)));
                        }
                    }
                }
                if (cfg.readonlyDirs != null)
                {
                    foreach (string dir in cfg.readonlyDirs)
                    {
                        if (!string.IsNullOrWhiteSpace(dir) && Directory.Exists(dir))
                        {
                            appliedRules.Add(new KeyValuePair<string, FileSystemAccessRule>(
                                dir,
                                GrantDirAccess(dir, acSid, FileSystemRights.ReadAndExecute | FileSystemRights.ListDirectory | FileSystemRights.ReadAttributes)));
                        }
                    }
                }

                // Create Job Object for guaranteed process-tree termination.
                hJob = Native.CreateJobObjectW(IntPtr.Zero, null);
                if (hJob == IntPtr.Zero)
                {
                    throw new Win32Exception(Marshal.GetLastWin32Error(), "CreateJobObjectW failed");
                }
                Native.JOBOBJECT_EXTENDED_LIMIT_INFORMATION jeli = new Native.JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
                uint limitFlags = Native.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
                if (cfg.maxActiveProcesses > 0)
                {
                    limitFlags |= Native.JOB_OBJECT_LIMIT_ACTIVE_PROCESS;
                    jeli.BasicLimitInformation.ActiveProcessLimit = (uint)cfg.maxActiveProcesses;
                }
                jeli.BasicLimitInformation.LimitFlags = limitFlags;
                int jeliLen = Marshal.SizeOf(typeof(Native.JOBOBJECT_EXTENDED_LIMIT_INFORMATION));
                IntPtr pJeli = Marshal.AllocHGlobal(jeliLen);
                try
                {
                    Marshal.StructureToPtr(jeli, pJeli, false);
                    if (!Native.SetInformationJobObject(hJob, Native.JobObjectExtendedLimitInformation, pJeli, (uint)jeliLen))
                    {
                        throw new Win32Exception(Marshal.GetLastWin32Error(), "SetInformationJobObject failed");
                    }
                }
                finally
                {
                    Marshal.FreeHGlobal(pJeli);
                }

                // Create stdout/stderr pipes.
                Native.SECURITY_ATTRIBUTES sa = new Native.SECURITY_ATTRIBUTES();
                sa.nLength = Marshal.SizeOf(typeof(Native.SECURITY_ATTRIBUTES));
                sa.bInheritHandle = true;
                if (!Native.CreatePipe(out hOutRead, out hOutWrite, ref sa, 0) ||
                    !Native.CreatePipe(out hErrRead, out hErrWrite, ref sa, 0))
                {
                    throw new Win32Exception(Marshal.GetLastWin32Error(), "CreatePipe failed");
                }
                Native.SetHandleInformation(hOutRead, Native.HANDLE_FLAG_INHERIT, 0);
                Native.SetHandleInformation(hErrRead, Native.HANDLE_FLAG_INHERIT, 0);

                // Configure AppContainer SECURITY_CAPABILITIES.
                Native.SECURITY_CAPABILITIES secCaps = new Native.SECURITY_CAPABILITIES();
                secCaps.AppContainerSid = pAppContainerSid;
                if (cfg.allowNetwork)
                {
                    if (!Native.ConvertStringSidToSidW(Native.INTERNET_CLIENT_SID, out pNetCapSid))
                    {
                        throw new Win32Exception(Marshal.GetLastWin32Error(), "ConvertStringSidToSidW failed");
                    }
                    Native.SID_AND_ATTRIBUTES cap = new Native.SID_AND_ATTRIBUTES();
                    cap.Sid = pNetCapSid;
                    cap.Attributes = Native.SE_GROUP_ENABLED;
                    pCapArray = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(Native.SID_AND_ATTRIBUTES)));
                    Marshal.StructureToPtr(cap, pCapArray, false);
                    secCaps.Capabilities = pCapArray;
                    secCaps.CapabilityCount = 1;
                }
                else
                {
                    secCaps.Capabilities = IntPtr.Zero;
                    secCaps.CapabilityCount = 0;
                }
                pSecCaps = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(Native.SECURITY_CAPABILITIES)));
                Marshal.StructureToPtr(secCaps, pSecCaps, false);

                // Attribute list: SECURITY_CAPABILITIES + explicit stdio HANDLE_LIST (blocks arbitrary handle inheritance!).
                IntPtr attrSize = IntPtr.Zero;
                Native.InitializeProcThreadAttributeList(IntPtr.Zero, 2, 0, ref attrSize);
                pAttrList = Marshal.AllocHGlobal(attrSize);
                if (!Native.InitializeProcThreadAttributeList(pAttrList, 2, 0, ref attrSize))
                {
                    throw new Win32Exception(Marshal.GetLastWin32Error(), "InitializeProcThreadAttributeList failed");
                }
                if (!Native.UpdateProcThreadAttribute(
                    pAttrList,
                    0,
                    (IntPtr)Native.PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES,
                    pSecCaps,
                    (IntPtr)Marshal.SizeOf(typeof(Native.SECURITY_CAPABILITIES)),
                    IntPtr.Zero,
                    IntPtr.Zero))
                {
                    throw new Win32Exception(Marshal.GetLastWin32Error(), "UpdateProcThreadAttribute(SECURITY_CAPABILITIES) failed");
                }

                IntPtr[] inheritHandles = new IntPtr[] { hOutWrite, hErrWrite };
                pHandleList = Marshal.AllocHGlobal(IntPtr.Size * inheritHandles.Length);
                Marshal.Copy(inheritHandles, 0, pHandleList, inheritHandles.Length);
                if (!Native.UpdateProcThreadAttribute(
                    pAttrList,
                    0,
                    (IntPtr)Native.PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
                    pHandleList,
                    (IntPtr)(IntPtr.Size * inheritHandles.Length),
                    IntPtr.Zero,
                    IntPtr.Zero))
                {
                    throw new Win32Exception(Marshal.GetLastWin32Error(), "UpdateProcThreadAttribute(HANDLE_LIST) failed");
                }

                // Build minimal sanitized environment block (NO inherited secrets/tokens).
                Dictionary<string, string> env = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
                string sysRoot = Environment.GetEnvironmentVariable("SYSTEMROOT") ?? @"C:\Windows";
                env["SystemDrive"] = Path.GetPathRoot(sysRoot).TrimEnd('\\');
                env["SystemRoot"] = sysRoot;
                env["windir"] = sysRoot;
                env["ComSpec"] = Path.Combine(sysRoot, @"System32\cmd.exe");
                env["PATHEXT"] = ".COM;.EXE;.BAT;.CMD";
                env["PATH"] = Path.GetDirectoryName(cfg.executable) + ";" + Path.Combine(sysRoot, "System32") + ";" + sysRoot;
                if (cfg.writableDirs != null && cfg.writableDirs.Length > 0)
                {
                    env["TEMP"] = cfg.writableDirs[0];
                    env["TMP"] = cfg.writableDirs[0];
                    env["USERPROFILE"] = cfg.writableDirs[0];
                    env["LOCALAPPDATA"] = cfg.writableDirs[0];
                    env["APPDATA"] = cfg.writableDirs[0];
                    env["HOME"] = cfg.writableDirs[0];
                }
                if (cfg.env != null)
                {
                    foreach (var kv in cfg.env)
                    {
                        if (!string.IsNullOrEmpty(kv.Key) && kv.Value != null)
                        {
                            env[kv.Key] = kv.Value;
                        }
                    }
                }
                byte[] envBytes = BuildUnicodeEnvBlock(env);
                pEnvBlock = Marshal.AllocHGlobal(envBytes.Length);
                Marshal.Copy(envBytes, 0, pEnvBlock, envBytes.Length);

                // Build escaped command line.
                StringBuilder cmdLine = new StringBuilder();
                cmdLine.Append(QuoteArg(cfg.executable));
                if (cfg.args != null)
                {
                    foreach (string a in cfg.args)
                    {
                        cmdLine.Append(' ').Append(QuoteArg(a));
                    }
                }

                Native.STARTUPINFOEXW siex = new Native.STARTUPINFOEXW();
                siex.StartupInfo.cb = Marshal.SizeOf(typeof(Native.STARTUPINFOEXW));
                siex.StartupInfo.dwFlags = Native.STARTF_USESTDHANDLES;
                siex.StartupInfo.hStdInput = IntPtr.Zero;
                siex.StartupInfo.hStdOutput = hOutWrite;
                siex.StartupInfo.hStdError = hErrWrite;
                siex.lpAttributeList = pAttrList;

                uint flags = Native.EXTENDED_STARTUPINFO_PRESENT |
                             Native.CREATE_UNICODE_ENVIRONMENT |
                             Native.CREATE_NEW_PROCESS_GROUP |
                             Native.CREATE_NO_WINDOW |
                             Native.CREATE_SUSPENDED;

                bool created = Native.CreateProcessW(
                    cfg.executable,
                    cmdLine,
                    IntPtr.Zero,
                    IntPtr.Zero,
                    true,
                    flags,
                    pEnvBlock,
                    cfg.cwd,
                    ref siex,
                    out pi);

                if (!created)
                {
                    int werr = Marshal.GetLastWin32Error();
                    throw new Win32Exception(werr, "CreateProcessW(AppContainer) failed (win32=" + werr + ")");
                }

                // Close parent copies of write ends immediately so ReadFile ends when child exits.
                Native.CloseHandle(hOutWrite); hOutWrite = IntPtr.Zero;
                Native.CloseHandle(hErrWrite); hErrWrite = IntPtr.Zero;

                // Assign to Job Object BEFORE resuming the first thread!
                if (!Native.AssignProcessToJobObject(hJob, pi.hProcess))
                {
                    Native.TerminateJobObject(hJob, 1);
                    throw new Win32Exception(Marshal.GetLastWin32Error(), "AssignProcessToJobObject failed");
                }
                jobAssigned = true;

                Native.ResumeThread(pi.hThread);

                // Read stdout and stderr asynchronously on background threads to prevent pipe deadlocks.
                var outTask = System.Threading.Tasks.Task.Factory.StartNew(() => ReadAllPipe(hOutRead, 2 * 1024 * 1024));
                var errTask = System.Threading.Tasks.Task.Factory.StartNew(() => ReadAllPipe(hErrRead, 1 * 1024 * 1024));

                uint waitRes = Native.WaitForSingleObject(pi.hProcess, (uint)timeoutMs);
                if (waitRes == Native.WAIT_TIMEOUT)
                {
                    timedOut = true;
                    Native.TerminateJobObject(hJob, 124);
                    Native.WaitForSingleObject(pi.hProcess, 5000);
                }

                // Closing job handle guarantees any remaining child/descendant is terminated immediately.
                Native.CloseHandle(hJob);
                hJob = IntPtr.Zero;

                outTask.Wait(5000);
                errTask.Wait(5000);
                stdoutStr = outTask.IsCompleted ? outTask.Result : string.Empty;
                stderrStr = errTask.IsCompleted ? errTask.Result : string.Empty;

                if (timedOut)
                {
                    exitCode = 124;
                }
                else
                {
                    Native.GetExitCodeProcess(pi.hProcess, out exitCode);
                }
            }
            catch (Exception ex)
            {
                initError = ex.Message;
                exitCode = 1;
            }
            finally
            {
                if (hJob != IntPtr.Zero)
                {
                    try { Native.TerminateJobObject(hJob, 1); } catch { }
                    Native.CloseHandle(hJob);
                }
                if (pi.hThread != IntPtr.Zero) Native.CloseHandle(pi.hThread);
                if (pi.hProcess != IntPtr.Zero) Native.CloseHandle(pi.hProcess);
                if (hOutWrite != IntPtr.Zero) Native.CloseHandle(hOutWrite);
                if (hErrWrite != IntPtr.Zero) Native.CloseHandle(hErrWrite);
                if (hOutRead != IntPtr.Zero) Native.CloseHandle(hOutRead);
                if (hErrRead != IntPtr.Zero) Native.CloseHandle(hErrRead);
                if (pEnvBlock != IntPtr.Zero) Marshal.FreeHGlobal(pEnvBlock);
                if (pHandleList != IntPtr.Zero) Marshal.FreeHGlobal(pHandleList);
                if (pAttrList != IntPtr.Zero)
                {
                    Native.DeleteProcThreadAttributeList(pAttrList);
                    Marshal.FreeHGlobal(pAttrList);
                }
                if (pSecCaps != IntPtr.Zero) Marshal.FreeHGlobal(pSecCaps);
                if (pCapArray != IntPtr.Zero) Marshal.FreeHGlobal(pCapArray);
                if (pNetCapSid != IntPtr.Zero) Native.LocalFree(pNetCapSid);
                if (pAppContainerSid != IntPtr.Zero) Native.FreeSid(pAppContainerSid);

                // Revoke every ACE we added so no stale AppContainer SIDs linger on disk!
                for (int i = appliedRules.Count - 1; i >= 0; i--)
                {
                    RevokeDirAccess(appliedRules[i].Key, appliedRules[i].Value);
                }
                if (profileCreated)
                {
                    try
                    {
                        int delHr = Native.DeleteAppContainerProfile(profileName);
                        if (delHr != 0) cleanupOk = false;
                    }
                    catch
                    {
                        cleanupOk = false;
                    }
                }
            }

            string endedAt = DateTime.UtcNow.ToString("o");
            bool initSucceeded = string.IsNullOrEmpty(initError) && profileCreated && jobAssigned;

            Console.WriteLine(Json.Serialize(new Dictionary<string, object>
            {
                { "ok", initSucceeded },
                { "exitCode", (int)exitCode },
                { "timedOut", timedOut },
                { "stdout", stdoutStr },
                { "stderr", stderrStr },
                { "profileName", profileName },
                { "appContainerSid", sidStr },
                { "enforcementLevel", initSucceeded ? "OS_SANDBOX_ENFORCED" : "UNSUPPORTED" },
                { "mechanism", "windows-appcontainer-jobobject" },
                { "jobObjectEnforced", jobAssigned },
                { "processTreeKilledOnClose", jobAssigned },
                { "networkAllowed", cfg.allowNetwork },
                { "startedAt", startedAt },
                { "endedAt", endedAt },
                { "cleanupOk", cleanupOk },
                { "error", initError }
            }));

            return initSucceeded ? 0 : 1;
        }

        private static int Main(string[] args)
        {
            if (args.Length == 0)
            {
                Console.Error.WriteLine("Usage: devbridge-sandbox.exe <probe | exec [--config <path>]>");
                return 2;
            }
            string cmd = args[0].ToLowerInvariant();
            if (cmd == "probe")
            {
                return RunProbe();
            }
            if (cmd == "exec")
            {
                string configPath = null;
                for (int i = 1; i < args.Length - 1; i++)
                {
                    if (args[i] == "--config") configPath = args[i + 1];
                }
                return RunExec(configPath);
            }
            Console.Error.WriteLine("Unknown command: " + args[0]);
            return 2;
        }
    }
}
