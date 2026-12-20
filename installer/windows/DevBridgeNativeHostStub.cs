using System;
using System.Diagnostics;
using System.IO;
using System.Threading;

namespace DevBridgeNativeHost
{
    /// <summary>
    /// Thin native Windows stdio launcher for Edge Native Messaging (com.devbridge.ai.host).
    /// Launches the bundled node.exe + native-host.mjs with CreateNoWindow=true and relays
    /// raw binary stdin/stdout frames byte-for-byte without touching stdout with text logs.
    /// </summary>
    internal static class Program
    {
        private static int Main(string[] args)
        {
            string baseDir = AppDomain.CurrentDomain.BaseDirectory;
            string nodeExe = Path.Combine(baseDir, "runtime", "node.exe");
            string hostScript = Path.Combine(baseDir, "backend", "native-host.mjs");

            if (!File.Exists(nodeExe))
            {
                string pathNode = FindInPath("node.exe");
                if (pathNode != null)
                {
                    nodeExe = pathNode;
                }
            }

            if (!File.Exists(nodeExe))
            {
                Console.Error.WriteLine("{\"level\":\"error\",\"event\":\"missing_node_runtime\",\"message\":\"Bundled node.exe not found.\"}");
                return 2;
            }
            if (!File.Exists(hostScript))
            {
                Console.Error.WriteLine("{\"level\":\"error\",\"event\":\"missing_host_script\",\"message\":\"backend/native-host.mjs not found.\"}");
                return 3;
            }

            var argList = "\"" + hostScript.Replace("\"", "\\\"") + "\"";
            foreach (var a in args)
            {
                argList += " \"" + a.Replace("\"", "\\\"") + "\"";
            }

            var psi = new ProcessStartInfo
            {
                FileName = nodeExe,
                Arguments = argList,
                WorkingDirectory = baseDir,
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardInput = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true
            };

            try
            {
                using (var proc = Process.Start(psi))
                {
                    if (proc == null)
                    {
                        Console.Error.WriteLine("{\"level\":\"error\",\"event\":\"spawn_failed\"}");
                        return 4;
                    }

                    var inStream = Console.OpenStandardInput();
                    var outStream = Console.OpenStandardOutput();
                    var errStream = Console.OpenStandardError();

                    var tIn = new Thread(() => CopyStream(inStream, proc.StandardInput.BaseStream, closeDest: true)) { IsBackground = true };
                    var tOut = new Thread(() => CopyStream(proc.StandardOutput.BaseStream, outStream, closeDest: false)) { IsBackground = true };
                    var tErr = new Thread(() => CopyStream(proc.StandardError.BaseStream, errStream, closeDest: false)) { IsBackground = true };

                    tIn.Start();
                    tOut.Start();
                    tErr.Start();

                    proc.WaitForExit();
                    tOut.Join(2000);
                    tErr.Join(1000);
                    return proc.ExitCode;
                }
            }
            catch (Exception ex)
            {
                Console.Error.WriteLine("{\"level\":\"error\",\"event\":\"launcher_exception\",\"message\":\"" + ex.Message.Replace("\\", "\\\\").Replace("\"", "'") + "\"}");
                return 5;
            }
        }

        private static void CopyStream(Stream src, Stream dst, bool closeDest)
        {
            var buf = new byte[16384];
            try
            {
                int read;
                while ((read = src.Read(buf, 0, buf.Length)) > 0)
                {
                    dst.Write(buf, 0, read);
                    dst.Flush();
                }
            }
            catch
            {
                // Pipe closed normally on host/browser exit
            }
            finally
            {
                if (closeDest)
                {
                    try { dst.Close(); } catch { }
                }
            }
        }

        private static string FindInPath(string exe)
        {
            var pathVar = Environment.GetEnvironmentVariable("PATH") ?? string.Empty;
            foreach (var dir in pathVar.Split(Path.PathSeparator))
            {
                if (string.IsNullOrWhiteSpace(dir)) continue;
                try
                {
                    var candidate = Path.Combine(dir.Trim(), exe);
                    if (File.Exists(candidate)) return candidate;
                }
                catch { }
            }
            return null;
        }
    }
}

