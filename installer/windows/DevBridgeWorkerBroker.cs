using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;

namespace DevBridgeWorkerBroker
{
    internal static class Native
    {
        public const int JobObjectExtendedLimitInformation = 9;
        public const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;
        public const uint JOB_OBJECT_LIMIT_ACTIVE_PROCESS = 0x00000008;
        public const uint CREATE_SUSPENDED = 0x00000004;
        public const uint CREATE_NO_WINDOW = 0x08000000;
        public const uint CREATE_UNICODE_ENVIRONMENT = 0x00000400;
        public const uint STARTF_USESTDHANDLES = 0x00000100;
        public const uint HANDLE_FLAG_INHERIT = 0x00000001;
        public const uint WAIT_OBJECT_0 = 0x00000000;

        [StructLayout(LayoutKind.Sequential)]
        public struct SECURITY_ATTRIBUTES
        {
            public int nLength;
            public IntPtr lpSecurityDescriptor;
            [MarshalAs(UnmanagedType.Bool)]
            public bool bInheritHandle;
        }

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        public struct STARTUPINFOW
        {
            public int cb;
            public string lpReserved;
            public string lpDesktop;
            public string lpTitle;
            public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute;
            public uint dwFlags;
            public short wShowWindow, cbReserved2;
            public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct PROCESS_INFORMATION
        {
            public IntPtr hProcess, hThread;
            public uint dwProcessId, dwThreadId;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct JOBOBJECT_BASIC_LIMIT_INFORMATION
        {
            public long PerProcessUserTimeLimit, PerJobUserTimeLimit;
            public uint LimitFlags;
            public UIntPtr MinimumWorkingSetSize, MaximumWorkingSetSize;
            public uint ActiveProcessLimit;
            public UIntPtr Affinity;
            public uint PriorityClass, SchedulingClass;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct IO_COUNTERS
        {
            public ulong ReadOperationCount, WriteOperationCount, OtherOperationCount;
            public ulong ReadTransferCount, WriteTransferCount, OtherTransferCount;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION
        {
            public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
            public IO_COUNTERS IoInfo;
            public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed;
        }

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern IntPtr CreateJobObjectW(IntPtr lpJobAttributes, string lpName);

        [DllImport("kernel32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool SetInformationJobObject(IntPtr hJob, int cls, IntPtr info, uint len);

        [DllImport("kernel32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);

        [DllImport("kernel32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool TerminateJobObject(IntPtr hJob, uint uExitCode);

        [DllImport("kernel32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool TerminateProcess(IntPtr hProcess, uint uExitCode);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern uint ResumeThread(IntPtr hThread);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);

        [DllImport("kernel32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool GetExitCodeProcess(IntPtr hProcess, out uint lpExitCode);

        [DllImport("kernel32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool CreatePipe(out IntPtr hRead, out IntPtr hWrite, ref SECURITY_ATTRIBUTES sa, uint size);

        [DllImport("kernel32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool SetHandleInformation(IntPtr hObject, uint mask, uint flags);

        [DllImport("kernel32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool ReadFile(IntPtr hFile, byte[] buf, uint toRead, out uint read, IntPtr overlapped);

        [DllImport("kernel32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool WriteFile(IntPtr hFile, byte[] buf, uint toWrite, out uint written, IntPtr overlapped);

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
            ref STARTUPINFOW lpStartupInfo,
            out PROCESS_INFORMATION lpProcessInformation);

        [DllImport("kernel32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool CloseHandle(IntPtr hObject);
    }

    internal sealed class BrokerJob : IDisposable
    {
        public IntPtr Handle { get; private set; }
        public bool ConfiguredOk { get; private set; }
        public volatile bool Cancelled;

        public BrokerJob(uint maxActiveProcesses)
        {
            Handle = Native.CreateJobObjectW(IntPtr.Zero, null);
            if (Handle == IntPtr.Zero) return;

            var info = new Native.JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
            info.BasicLimitInformation.LimitFlags =
                Native.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | Native.JOB_OBJECT_LIMIT_ACTIVE_PROCESS;
            info.BasicLimitInformation.ActiveProcessLimit = maxActiveProcesses;

            int size = Marshal.SizeOf(typeof(Native.JOBOBJECT_EXTENDED_LIMIT_INFORMATION));
            IntPtr ptr = Marshal.AllocHGlobal(size);
            try
            {
                Marshal.StructureToPtr(info, ptr, false);
                ConfiguredOk = Native.SetInformationJobObject(Handle, Native.JobObjectExtendedLimitInformation, ptr, (uint)size);
            }
            finally
            {
                Marshal.FreeHGlobal(ptr);
            }
        }

        public bool AssignHandle(IntPtr hProcess)
        {
            if (Handle == IntPtr.Zero || !ConfiguredOk || hProcess == IntPtr.Zero) return false;
            return Native.AssignProcessToJobObject(Handle, hProcess);
        }

        public void TerminateAll()
        {
            Cancelled = true;
            if (Handle != IntPtr.Zero)
            {
                Native.TerminateJobObject(Handle, 1);
            }
        }

        public void Dispose()
        {
            if (Handle != IntPtr.Zero)
            {
                Native.CloseHandle(Handle);
                Handle = IntPtr.Zero;
            }
        }
    }

    internal static class Program
    {
        private const string WorkerAccountName = "DevBridgeWorker";
        private const int MaxRequestBytes = 2 * 1024 * 1024;
        private const int MaxOutputBytes = 2 * 1024 * 1024;
        private const int MaxStderrBytes = 256 * 1024;
        private const int MaxConcurrentConnections = 8;

        private static readonly HashSet<string> AllowedOps = new HashSet<string>(StringComparer.Ordinal)
        {
            "ping",
            "auth_status",
            "security_check",
            "generate_proposal",
            "cancel"
        };
        private static readonly object StateLock = new object();
        private static readonly HashSet<string> SeenRequestIds = new HashSet<string>(StringComparer.Ordinal);
        private static readonly Dictionary<string, BrokerJob> ActiveJobs = new Dictionary<string, BrokerJob>(StringComparer.Ordinal);
        private static readonly HashSet<string> CancelledKeys = new HashSet<string>(StringComparer.Ordinal);
        private static readonly JavaScriptSerializer Json = new JavaScriptSerializer { MaxJsonLength = MaxRequestBytes };

        private static int Main(string[] args)
        {
            try
            {
                string mode = args.Length > 0 ? args[0].Trim().ToLowerInvariant() : "probe";
                if (mode == "probe")
                {
                    WriteJson(BuildProbeResult());
                    return 0;
                }
                if (mode == "plan")
                {
                    WriteJson(BuildSetupPlan());
                    return 0;
                }
                if (mode == "serve")
                {
                    string pipeName = GetArgValue(args, "--pipe") ?? ("devbridge-worker-" + Environment.UserName.ToLowerInvariant());
                    string allowedSid = GetArgValue(args, "--allowed-client-sid");
                    string expectedWorkerSid = GetArgValue(args, "--expected-worker-sid");
                    string providerExe = GetArgValue(args, "--provider-exe");
#if DEVBRIDGE_TEST_BROKER
                    bool allowTestDouble = HasFlag(args, "--allow-test-double") &&
                        string.Equals(Environment.GetEnvironmentVariable("DEVBRIDGE_BROKER_TEST_MODE"), "1", StringComparison.Ordinal);
#else
                    bool allowTestDouble = false;
#endif
                    int maxConns = 1;
                    string maxRaw = GetArgValue(args, "--max-requests");
                    if (!string.IsNullOrEmpty(maxRaw)) int.TryParse(maxRaw, out maxConns);
                    if (maxConns < 1) maxConns = 1;
                    if (maxConns > 64) maxConns = 64;
                    return RunConcurrentPipeServer(pipeName, allowedSid, expectedWorkerSid, providerExe, allowTestDouble, maxConns);
                }
                WriteJson(new Dictionary<string, object> { { "ok", false }, { "error", "Unsupported mode. Use probe, plan, or serve." } });
                return 2;
            }
            catch (Exception ex)
            {
                WriteJson(new Dictionary<string, object> { { "ok", false }, { "error", ex.Message } });
                return 1;
            }
        }

        private static Dictionary<string, object> BuildProbeResult()
        {
            var currentId = WindowsIdentity.GetCurrent();
            var principal = new WindowsPrincipal(currentId);
            bool isAdmin = principal.IsInRole(WindowsBuiltInRole.Administrator);
            bool isWorkerUser = string.Equals(Environment.UserName, WorkerAccountName, StringComparison.OrdinalIgnoreCase);

            bool jobOk = false;
            using (var job = new BrokerJob(8))
            {
                jobOk = job.Handle != IntPtr.Zero && job.ConfiguredOk;
            }

            return new Dictionary<string, object>
            {
                { "ok", true },
                { "mechanism", "windows-named-pipe-sddl-jobobject-suspended" },
                { "workerAccountName", WorkerAccountName },
                { "runningAs", currentId.Name },
                { "runningAsSid", currentId.User != null ? currentId.User.Value : "" },
                { "runningAsWorker", isWorkerUser },
                { "isAdministrator", isAdmin },
                { "jobObjectSupported", jobOk },
                { "namedPipeNoTcp", true },
                { "credentialSelfIsolationVerified", false },
                { "note", "Dedicated worker broker ready (concurrent pipe + suspended Job Object assignment). Self-credential isolation remains unverified for agy.exe 1.6.4." }
            };
        }

        private static Dictionary<string, object> BuildSetupPlan()
        {
            return new Dictionary<string, object>
            {
                { "ok", true },
                { "accountName", WorkerAccountName },
                { "accountType", "Standard (non-administrator) local account" },
                { "apiKeyRequired", false },
                { "credentialCopying", false },
                { "localhostHttpBridge", false },
                { "proposedChanges", new[]
                    {
                        "Create standard local Windows user: " + WorkerAccountName + " (refuse collision with existing accounts).",
                        "Create isolated worker workspace root outside main user profile.",
                        "Apply narrowly scoped NTFS Deny ACEs for " + WorkerAccountName + " SID on sensitive main-user paths.",
                        "Create outbound Windows Firewall rule scoped to " + WorkerAccountName + " SID blocking loopback and private LAN ranges.",
                        "Write atomic rollback journal before any modification.",
                        "Prompt user to sign in once inside " + WorkerAccountName + " via official Google OAuth (agy login)."
                    }
                }
            };
        }

        private static PipeSecurity CreatePipeSecurity(SecurityIdentifier currentSid, SecurityIdentifier allowedSid)
        {
            var ps = new PipeSecurity();
            ps.SetAccessRuleProtection(true, false);
            ps.AddAccessRule(new PipeAccessRule(new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null), PipeAccessRights.FullControl, AccessControlType.Allow));
            ps.AddAccessRule(new PipeAccessRule(currentSid, PipeAccessRights.FullControl, AccessControlType.Allow));
            if (allowedSid != null && !allowedSid.Equals(currentSid))
            {
                ps.AddAccessRule(new PipeAccessRule(allowedSid, PipeAccessRights.ReadWrite, AccessControlType.Allow));
            }
            return ps;
        }

        private static int RunConcurrentPipeServer(
            string pipeName,
            string allowedClientSid,
            string expectedWorkerSid,
            string providerExe,
            bool allowTestDouble,
            int maxConns)
        {
            var currentSid = WindowsIdentity.GetCurrent().User;
            SecurityIdentifier allowedSid = string.IsNullOrEmpty(allowedClientSid)
                ? currentSid
                : new SecurityIdentifier(allowedClientSid);

            var pipeSecurity = CreatePipeSecurity(currentSid, allowedSid);
            int serverMaxInstances = Math.Min(MaxConcurrentConnections, Math.Max(2, maxConns));
            var threads = new List<Thread>();
            var slots = new Semaphore(MaxConcurrentConnections, MaxConcurrentConnections);

            for (int i = 0; i < maxConns; i++)
            {
                var server = new NamedPipeServerStream(
                    pipeName,
                    PipeDirection.InOut,
                    serverMaxInstances,
                    PipeTransmissionMode.Byte,
                    PipeOptions.Asynchronous,
                    65536,
                    65536,
                    pipeSecurity);

                server.WaitForConnection();
                slots.WaitOne();
                var captured = server;
                var t = new Thread(() =>
                {
                    try
                    {
                        using (captured)
                        {
                            HandleSingleConnection(captured, allowedSid, expectedWorkerSid, providerExe, allowTestDouble);
                        }
                    }
                    finally
                    {
                        slots.Release();
                    }
                }) { IsBackground = true };
                threads.Add(t);
                t.Start();
            }

            foreach (var t in threads) t.Join();
            return 0;
        }

        private static string BuildJobKey(string projectId, string taskId, string attempt)
        {
            return Json.Serialize(new string[] { projectId, taskId, attempt });
        }

        private static int HandleSingleConnection(
            NamedPipeServerStream server,
            SecurityIdentifier allowedSid,
            string expectedWorkerSid,
            string providerExe,
            bool allowTestDouble)
        {
            using (var reader = new StreamReader(server, Encoding.UTF8, false, 65536, true))
            using (var writer = new StreamWriter(server, new UTF8Encoding(false), 65536, true) { AutoFlush = true })
            {
                string line;
                try {
                    var bounded = new StringBuilder();
                    int c;
                    while ((c = reader.Read()) != -1 && c != 10) {
                        if (bounded.Length >= MaxRequestBytes) return 4;
                        bounded.Append((char)c);
                    }
                    line = c == 10 ? bounded.ToString() : null;
                }
                catch { return 4; }

                bool authorized = false;
                string clientSid = "";
                try
                {
                    server.RunAsClient(() =>
                    {
                        var clientId = WindowsIdentity.GetCurrent();
                        clientSid = clientId.User != null ? clientId.User.Value : "";
                        authorized = (allowedSid != null && clientSid == allowedSid.Value);
                    });
                }
                catch { authorized = false; }

                if (!authorized)
                {
                    SafeWrite(writer, new Dictionary<string, object> { { "ok", false }, { "code", "UNAUTHORIZED_PIPE_CLIENT" }, { "clientSid", clientSid } });
                    return 3;
                }
                if (string.IsNullOrEmpty(line) || Encoding.UTF8.GetByteCount(line) > MaxRequestBytes)
                {
                    SafeWrite(writer, new Dictionary<string, object> { { "ok", false }, { "code", "INVALID_REQUEST_SIZE" } });
                    return 4;
                }

                Dictionary<string, object> req;
                try { req = Json.Deserialize<Dictionary<string, object>>(line); }
                catch
                {
                    SafeWrite(writer, new Dictionary<string, object> { { "ok", false }, { "code", "MALFORMED_JSON" } });
                    return 4;
                }

                string op = GetStr(req, "op");
                string reqId = GetStr(req, "requestId");
                string projectId = GetStr(req, "projectId");
                string taskId = GetStr(req, "taskId");
                if (string.IsNullOrEmpty(taskId)) taskId = reqId;
                var payload = req != null && req.ContainsKey("payload") ? req["payload"] as Dictionary<string, object> : null;
                string attempt = payload != null && payload.ContainsKey("attemptNumber") ? Convert.ToString(payload["attemptNumber"]) : "1";

                if (string.IsNullOrEmpty(reqId) || !AllowedOps.Contains(op))
                {
                    SafeWrite(writer, new Dictionary<string, object> { { "ok", false }, { "code", "UNSUPPORTED_OR_INVALID_OP" } });
                    return 4;
                }
                lock (StateLock)
                {
                    if (SeenRequestIds.Contains(reqId))
                    {
                        SafeWrite(writer, new Dictionary<string, object> { { "ok", false }, { "code", "REPLAY_DETECTED" } });
                        return 4;
                    }
                    if (SeenRequestIds.Count > 4096) SeenRequestIds.Clear();
                    SeenRequestIds.Add(reqId);
                }

                if (payload != null && (payload.ContainsKey("command") || payload.ContainsKey("shell") || payload.ContainsKey("cmd") || payload.ContainsKey("powershell")))
                {
                    SafeWrite(writer, new Dictionary<string, object> { { "ok", false }, { "requestId", reqId }, { "code", "ARBITRARY_SHELL_REJECTED" } });
                    return 4;
                }

                if (op == "ping" || op == "security_check")
                {
                    var probe = BuildProbeResult();
                    probe["requestId"] = reqId;
                    probe["clientSidVerified"] = clientSid;
                    SafeWrite(writer, probe);
                    return 0;
                }

                string jobKey = BuildJobKey(projectId, taskId, attempt);
                if (op == "cancel")
                {
                    bool cancelled = false;
                    lock (StateLock)
                    {
                        
                        BrokerJob active;
                        if (ActiveJobs.TryGetValue(jobKey, out active))
                        {
                            CancelledKeys.Add(jobKey);
                            active.TerminateAll();
                            cancelled = true;
                        }
                    }
                    SafeWrite(writer, new Dictionary<string, object>
                    {
                        { "ok", true },
                        { "requestId", reqId },
                        { "code", cancelled ? "CANCELLED" : "NO_ACTIVE_TASK" },
                        { "message", cancelled ? "Active worker Job Object terminated." : "No matching active worker job for project/task/attempt." }
                    });
                    return 0;
                }

                if (op == "auth_status")
                {
                    SafeWrite(writer, HandleAuthStatus(reqId, expectedWorkerSid, providerExe, allowTestDouble));
                    return 0;
                }

                if (op == "generate_proposal")
                {
                    SafeWrite(writer, HandleGenerateProposal(reqId, jobKey, payload, expectedWorkerSid, providerExe, allowTestDouble));
                    return 0;
                }

                SafeWrite(writer, new Dictionary<string, object> { { "ok", false }, { "requestId", reqId }, { "code", "WORKER_NOT_PROVISIONED" } });
                return 0;
            }
        }

        private static bool IsWorkerIdentityAllowed(string expectedWorkerSid, bool allowTestDouble)
        {
            if (allowTestDouble) return true;
            var currentSid = WindowsIdentity.GetCurrent().User;
            if (!string.IsNullOrEmpty(expectedWorkerSid))
            {
                return currentSid != null &&
                    string.Equals(Environment.UserName, WorkerAccountName, StringComparison.OrdinalIgnoreCase) &&
                    !new WindowsPrincipal(WindowsIdentity.GetCurrent()).IsInRole(WindowsBuiltInRole.Administrator) &&
                    string.Equals(currentSid.Value, expectedWorkerSid, StringComparison.OrdinalIgnoreCase);
            }
            return false;
        }

        private static IntPtr BuildSanitizedEnvironmentBlock()
        {
            string[] allowKeys = new[]
            {
                "SystemRoot", "WINDIR", "COMSPEC", "USERPROFILE", "HOME",
                "LOCALAPPDATA", "APPDATA", "HOMEDRIVE", "HOMEPATH", "USERNAME", "TEMP", "TMP", "LANG"
            };
            var vars = new SortedDictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            foreach (var k in allowKeys)
            {
                string v = Environment.GetEnvironmentVariable(k);
                if (!string.IsNullOrEmpty(v)) vars[k] = v;
            }
            string sysRoot = vars.ContainsKey("SystemRoot") ? vars["SystemRoot"] : @"C:\Windows";
            vars["PATH"] = Path.Combine(sysRoot, "System32");

            var sb = new StringBuilder();
            foreach (var kv in vars)
            {
                sb.Append(kv.Key).Append('=').Append(kv.Value).Append('\0');
            }
            sb.Append('\0');
            byte[] bytes = Encoding.Unicode.GetBytes(sb.ToString());
            IntPtr ptr = Marshal.AllocHGlobal(bytes.Length);
            Marshal.Copy(bytes, 0, ptr, bytes.Length);
            return ptr;
        }

        private static Dictionary<string, object> RunContainedCommand(
            string executable,
            string arguments,
            string workingDir,
            string stdinText,
            int timeoutMs,
            BrokerJob job,
            out int exitCode,
            out bool timedOut,
            out string stdoutText,
            out string stderrText)
        {
            exitCode = -1;
            timedOut = false;
            stdoutText = "";
            stderrText = "";

            if (!job.ConfiguredOk)
            {
                return new Dictionary<string, object> { { "ok", false }, { "code", "JOB_INIT_FAILED" }, { "message", "Failed to initialize Windows Job Object." } };
            }

            var sa = new Native.SECURITY_ATTRIBUTES { nLength = Marshal.SizeOf(typeof(Native.SECURITY_ATTRIBUTES)), bInheritHandle = true };
            IntPtr inR = IntPtr.Zero, inW = IntPtr.Zero, outR = IntPtr.Zero, outW = IntPtr.Zero, errR = IntPtr.Zero, errW = IntPtr.Zero;
            IntPtr envBlock = IntPtr.Zero;
            var pi = new Native.PROCESS_INFORMATION();

            try
            {
                if (!Native.CreatePipe(out inR, out inW, ref sa, 0) ||
                    !Native.CreatePipe(out outR, out outW, ref sa, 0) ||
                    !Native.CreatePipe(out errR, out errW, ref sa, 0))
                {
                    return new Dictionary<string, object> { { "ok", false }, { "code", "PIPE_INIT_FAILED" }, { "message", "CreatePipe failed." } };
                }

                if (!Native.SetHandleInformation(inW, Native.HANDLE_FLAG_INHERIT, 0) ||
                    !Native.SetHandleInformation(outR, Native.HANDLE_FLAG_INHERIT, 0) ||
                    !Native.SetHandleInformation(errR, Native.HANDLE_FLAG_INHERIT, 0))
                    return new Dictionary<string, object> { { "ok", false }, { "code", "HANDLE_CONFIGURATION_FAILED" } };

                var si = new Native.STARTUPINFOW
                {
                    cb = Marshal.SizeOf(typeof(Native.STARTUPINFOW)),
                    dwFlags = Native.STARTF_USESTDHANDLES,
                    hStdInput = inR,
                    hStdOutput = outW,
                    hStdError = errW
                };

                string cmdLineStr = "\"" + executable + "\"" + (string.IsNullOrEmpty(arguments) ? "" : " " + arguments);
                var cmdLine = new StringBuilder(cmdLineStr);
                envBlock = BuildSanitizedEnvironmentBlock();

                // Create SUSPENDED so we assign & verify the Job Object BEFORE a single instruction runs.
                bool created = Native.CreateProcessW(
                    null, cmdLine, IntPtr.Zero, IntPtr.Zero, true,
                    Native.CREATE_SUSPENDED | Native.CREATE_NO_WINDOW | Native.CREATE_UNICODE_ENVIRONMENT,
                    envBlock, workingDir, ref si, out pi);

                Native.CloseHandle(inR); inR = IntPtr.Zero;
                Native.CloseHandle(outW); outW = IntPtr.Zero;
                Native.CloseHandle(errW); errW = IntPtr.Zero;

                if (!created)
                {
                    return new Dictionary<string, object> { { "ok", false }, { "code", "SPAWN_FAILED" }, { "message", "CreateProcessW failed: " + Marshal.GetLastWin32Error() } };
                }

                if (!job.AssignHandle(pi.hProcess))
                {
                    Native.TerminateProcess(pi.hProcess, 1);
                    Native.WaitForSingleObject(pi.hProcess, 3000);
                    return new Dictionary<string, object> { { "ok", false }, { "code", "JOB_ASSIGN_FAILED" }, { "message", "Failed to assign suspended process to Job Object; aborted safely." } };
                }

                if (Native.ResumeThread(pi.hThread) == 0xFFFFFFFF)
                {
                    job.TerminateAll();
                    Native.WaitForSingleObject(pi.hProcess, 3000);
                    return new Dictionary<string, object> { { "ok", false }, { "code", "RESUME_FAILED" }, { "message", "ResumeThread failed; job terminated." } };
                }

                // Keep the wait thread independent of provider stdin backpressure.
                IntPtr inputHandle = inW;
                bool inputComplete = false;
                var inputThread = new Thread(() => {
                    try {
                        byte[] bytes = Encoding.UTF8.GetBytes(stdinText ?? "");
                        uint written;
                        inputComplete = bytes.Length == 0 ||
                            (Native.WriteFile(inputHandle, bytes, (uint)bytes.Length, out written, IntPtr.Zero) && written == bytes.Length);
                    } catch { inputComplete = false; }
                    finally { Native.CloseHandle(inputHandle); }
                }) { IsBackground = true };

                var outBuf = new MemoryStream();
                var errBuf = new MemoryStream();
                IntPtr capturedOut = outR, capturedErr = errR;
                var outThread = new Thread(() => DrainPipeBounded(capturedOut, outBuf, MaxOutputBytes)) { IsBackground = true };
                var errThread = new Thread(() => DrainPipeBounded(capturedErr, errBuf, MaxStderrBytes)) { IsBackground = true };
                outThread.Start();
                errThread.Start();
                inputThread.Start();
                inW = IntPtr.Zero;

                uint waitRes = Native.WaitForSingleObject(pi.hProcess, (uint)Math.Max(100, timeoutMs));
                if (waitRes != Native.WAIT_OBJECT_0)
                {
                    timedOut = true;
                    job.TerminateAll();
                    Native.WaitForSingleObject(pi.hProcess, 3000);
                }

                bool inputDone = inputThread.Join(1000);
                bool outputDone = outThread.Join(1000);
                bool errorDone = errThread.Join(1000);
                if (timedOut || job.Cancelled) return null;
                if (!inputDone || !inputComplete || !outputDone || !errorDone)
                    return new Dictionary<string, object> { { "ok", false }, { "code", "WORKER_IO_INCOMPLETE" } };

                uint rawExit = 1;
                Native.GetExitCodeProcess(pi.hProcess, out rawExit);
                exitCode = (int)rawExit;
                stdoutText = Encoding.UTF8.GetString(outBuf.ToArray());
                stderrText = Encoding.UTF8.GetString(errBuf.ToArray());
                return null;
            }
            finally
            {
                if (inR != IntPtr.Zero) Native.CloseHandle(inR);
                if (inW != IntPtr.Zero) Native.CloseHandle(inW);
                if (outR != IntPtr.Zero) Native.CloseHandle(outR);
                if (outW != IntPtr.Zero) Native.CloseHandle(outW);
                if (errR != IntPtr.Zero) Native.CloseHandle(errR);
                if (errW != IntPtr.Zero) Native.CloseHandle(errW);
                if (pi.hThread != IntPtr.Zero) Native.CloseHandle(pi.hThread);
                if (pi.hProcess != IntPtr.Zero) Native.CloseHandle(pi.hProcess);
                if (envBlock != IntPtr.Zero) Marshal.FreeHGlobal(envBlock);
            }
        }

        private static void DrainPipeBounded(IntPtr hPipe, MemoryStream dest, int maxBytes)
        {
            byte[] buf = new byte[8192];
            uint read;
            while (Native.ReadFile(hPipe, buf, (uint)buf.Length, out read, IntPtr.Zero) && read > 0)
            {
                int remaining = maxBytes - (int)dest.Length;
                if (remaining > 0)
                {
                    dest.Write(buf, 0, Math.Min(remaining, (int)read));
                }
            }
        }

        private static Dictionary<string, object> HandleAuthStatus(string reqId, string expectedWorkerSid, string providerExe, bool allowTestDouble)
        {
            if (!IsWorkerIdentityAllowed(expectedWorkerSid, allowTestDouble))
                return new Dictionary<string, object> { { "ok", false }, { "requestId", reqId }, { "code", "INVALID_WORKER_IDENTITY" } };
            if (string.IsNullOrEmpty(providerExe) || !File.Exists(providerExe))
                return new Dictionary<string, object> { { "ok", false }, { "requestId", reqId }, { "code", "PROVIDER_NOT_FOUND" } };

            using (var job = new BrokerJob(8))
            {
                int exitCode; bool timedOut; string stdoutText, stderrText;
                var err = RunContainedCommand(providerExe, "login --status", Path.GetTempPath(), "", 8000, job, out exitCode, out timedOut, out stdoutText, out stderrText);
                if (err != null) { err["requestId"] = reqId; return err; }
                if (timedOut) return new Dictionary<string, object> { { "ok", false }, { "requestId", reqId }, { "code", "AUTH_TIMEOUT" } };

                string combined = (stdoutText + " " + stderrText).Trim();
                bool signedIn = exitCode == 0 &&
                    combined.IndexOf("Google OAuth", StringComparison.OrdinalIgnoreCase) >= 0 &&
                    combined.IndexOf("not signed", StringComparison.OrdinalIgnoreCase) < 0 &&
                    combined.IndexOf("signed out", StringComparison.OrdinalIgnoreCase) < 0;
                return new Dictionary<string, object>
                {
                    { "ok", signedIn },
                    { "requestId", reqId },
                    { "code", signedIn ? "AUTH_VERIFIED" : "PROVIDER_AUTH_MISSING" },
                    { "credentialSelfIsolationVerified", false }
                };
            }
        }

        private static Dictionary<string, object> HandleGenerateProposal(
            string reqId,
            string jobKey,
            Dictionary<string, object> payload,
            string expectedWorkerSid,
            string providerExe,
            bool allowTestDouble)
        {
            if (!IsWorkerIdentityAllowed(expectedWorkerSid, allowTestDouble))
                return new Dictionary<string, object> { { "ok", false }, { "requestId", reqId }, { "code", "INVALID_WORKER_IDENTITY" } };
            // A pipe client cannot authorize generation independently of the host.
            // The current CLI cannot prove isolation of its own credentials.
            if (!allowTestDouble)
                return new Dictionary<string, object> { { "ok", false }, { "requestId", reqId }, { "code", "SECURE_PROVIDER_EXECUTION_UNAVAILABLE" } };
            if (payload == null || !payload.ContainsKey("prompt"))
                return new Dictionary<string, object> { { "ok", false }, { "requestId", reqId }, { "code", "INVALID_PROPOSAL_INPUT" } };
            if (string.IsNullOrEmpty(providerExe) || !File.Exists(providerExe))
                return new Dictionary<string, object> { { "ok", false }, { "requestId", reqId }, { "code", "PROVIDER_NOT_FOUND" } };

            int timeoutMs = 120000;
            if (payload.ContainsKey("timeoutMs"))
            {
                int parsed;
                if (int.TryParse(Convert.ToString(payload["timeoutMs"]), out parsed))
                    timeoutMs = Math.Max(300, Math.Min(300000, parsed));
            }

            string tempDir = Path.Combine(Path.GetTempPath(), "devbridge-worker-gen-" + Guid.NewGuid().ToString("N"));
            Directory.CreateDirectory(tempDir);
            try
            {
                using (var job = new BrokerJob(16))
                {
                    lock (StateLock)
                    {
                        if (CancelledKeys.Contains(jobKey))
                        {
                            return new Dictionary<string, object> { { "ok", false }, { "requestId", reqId }, { "code", "JOB_CANCELLED" } };
                        }
                        if (ActiveJobs.ContainsKey(jobKey))
                            return new Dictionary<string, object> { { "ok", false }, { "requestId", reqId }, { "code", "DUPLICATE_ACTIVE_JOB" } };
                        ActiveJobs.Add(jobKey, job);
                    }
                    try
                    {
                        int exitCode; bool timedOut; string stdoutText, stderrText;
                        var err = RunContainedCommand(
                            providerExe,
                            "--input-format text --output-format json --print-timeout 105s",
                            tempDir,
                            Convert.ToString(payload["prompt"]),
                            timeoutMs,
                            job,
                            out exitCode, out timedOut, out stdoutText, out stderrText);
                        if (err != null) { err["requestId"] = reqId; return err; }
                        if (timedOut)
                        {
                            return new Dictionary<string, object> { { "ok", false }, { "requestId", reqId }, { "code", "WORKER_TIMEOUT" }, { "message", "Worker timed out; Job Object terminated." } };
                        }
                        if (job.Cancelled)
                        {
                            return new Dictionary<string, object> { { "ok", false }, { "requestId", reqId }, { "code", "JOB_CANCELLED" }, { "message", "Job cancelled; late response rejected." } };
                        }
                        if (exitCode != 0)
                        {
                            return new Dictionary<string, object> { { "ok", false }, { "requestId", reqId }, { "code", "GENERATION_FAILED" }, { "message", "Provider exited with code " + exitCode + "." } };
                        }
                        Dictionary<string, object> proposalObj;
                        try { proposalObj = Json.Deserialize<Dictionary<string, object>>(stdoutText.Trim()); }
                        catch
                        {
                            return new Dictionary<string, object> { { "ok", false }, { "requestId", reqId }, { "code", "MALFORMED_PROPOSAL" } };
                        }
                        return new Dictionary<string, object>
                        {
                            { "ok", true },
                            { "requestId", reqId },
                            { "credentialSelfIsolationVerified", false },
                            { "data", proposalObj }
                        };
                    }
                    finally
                    {
                        lock (StateLock)
                        {
                            ActiveJobs.Remove(jobKey);
                            CancelledKeys.Remove(jobKey);
                        }
                    }
                }
            }
            finally
            {
                try { Directory.Delete(tempDir, true); } catch { }
            }
        }

        private static string GetStr(Dictionary<string, object> d, string key)
        {
            return d != null && d.ContainsKey(key) && d[key] != null ? Convert.ToString(d[key]) : "";
        }

        private static void SafeWrite(StreamWriter w, object data)
        {
            try { w.WriteLine(Json.Serialize(data)); } catch { }
        }

        private static string GetArgValue(string[] args, string flag)
        {
            for (int i = 0; i < args.Length - 1; i++)
                if (string.Equals(args[i], flag, StringComparison.OrdinalIgnoreCase)) return args[i + 1];
            return null;
        }

        private static bool HasFlag(string[] args, string flag)
        {
            for (int i = 0; i < args.Length; i++)
                if (string.Equals(args[i], flag, StringComparison.OrdinalIgnoreCase)) return true;
            return false;
        }

        private static void WriteJson(object data)
        {
            Console.Out.WriteLine(Json.Serialize(data));
        }
    }
}
