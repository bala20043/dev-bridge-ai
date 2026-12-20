using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.IO.Compression;
using System.Reflection;
using System.Text;
using System.Text.RegularExpressions;
using System.Windows.Forms;
using Microsoft.Win32;

namespace DevBridgeSetup
{
    /// <summary>
    /// Self-contained graphical per-user Windows Installer / Repair / Upgrade / Uninstall utility
    /// for DevBridge AI Unified Backend (Native Messaging host com.devbridge.ai.host).
    /// Embeds the entire payload (bundled Node runtime, backend bundles, native host stub,
    /// extension, manifest template) inside this single EXE — no external payload folder needed!
    /// Unsigned build — requires no administrator privileges (installs under HKCU &amp; %LOCALAPPDATA%).
    /// </summary>
    internal static class Program
    {
        public const string HostName = "com.devbridge.ai.host";
        public const string AppVersion = "0.2.2";
        public const string EmbeddedPayloadResource = "DevBridgePayload.zip";
        public const string EdgeRegistryKey = @"Software\Microsoft\Edge\NativeMessagingHosts\" + HostName;
        private static readonly Regex ExtensionIdRegex = new Regex("^[a-p]{32}$", RegexOptions.IgnoreCase);

        [STAThread]
        private static int Main(string[] args)
        {
            var opts = ParseArgs(args);
            if (opts.Silent)
            {
                return RunSilent(opts);
            }
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            Application.Run(new SetupForm(opts));
            return 0;
        }

        internal sealed class CliOptions
        {
            public string Mode = "install"; // install | repair | uninstall | health
            public string InstallDir = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "Programs",
                "DevBridge AI");
            public string PayloadDir = ""; // Optional override; defaults to embedded resource
            public string ExtensionId = "";
            public string CodexConfigPath = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.UserProfile),
                ".codex",
                "config.toml");
            public bool ConfigureCodexMcp = false;
            public bool NoRegistry = false;
            public bool Silent = false;
        }

        private static CliOptions ParseArgs(string[] args)
        {
            var o = new CliOptions();
            foreach (var raw in args)
            {
                if (raw.Equals("/silent", StringComparison.OrdinalIgnoreCase) || raw.Equals("--silent", StringComparison.OrdinalIgnoreCase))
                    o.Silent = true;
                else if (raw.Equals("/no-registry", StringComparison.OrdinalIgnoreCase) || raw.Equals("--no-registry", StringComparison.OrdinalIgnoreCase))
                    o.NoRegistry = true;
                else if (raw.Equals("/configure-codex", StringComparison.OrdinalIgnoreCase))
                    o.ConfigureCodexMcp = true;
                else if (raw.StartsWith("/mode=", StringComparison.OrdinalIgnoreCase))
                    o.Mode = raw.Substring(6).Trim().ToLowerInvariant();
                else if (raw.StartsWith("/install-dir=", StringComparison.OrdinalIgnoreCase))
                    o.InstallDir = raw.Substring(13).Trim().Trim('"');
                else if (raw.StartsWith("/payload-dir=", StringComparison.OrdinalIgnoreCase))
                    o.PayloadDir = raw.Substring(13).Trim().Trim('"');
                else if (raw.StartsWith("/ext-id=", StringComparison.OrdinalIgnoreCase))
                    o.ExtensionId = raw.Substring(8).Trim().ToLowerInvariant();
                else if (raw.StartsWith("/codex-config=", StringComparison.OrdinalIgnoreCase))
                    o.CodexConfigPath = raw.Substring(14).Trim().Trim('"');
            }
            return o;
        }

        internal static bool HasEmbeddedPayload()
        {
            var asm = Assembly.GetExecutingAssembly();
            return asm.GetManifestResourceInfo(EmbeddedPayloadResource) != null;
        }

        internal static bool IsValidExtensionId(string id)
        {
            return !string.IsNullOrWhiteSpace(id) && ExtensionIdRegex.IsMatch(id.Trim());
        }

        internal static string EscapeJsonString(string s)
        {
            return (s ?? "").Replace("\\", "\\\\").Replace("\"", "\\\"");
        }

        internal static string EscapeTomlString(string s)
        {
            return (s ?? "").Replace("\\", "\\\\").Replace("\"", "\\\"");
        }

        internal static List<string> DetectProviders()
        {
            var lines = new List<string>();
            var home = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
            bool codexFound = File.Exists(Path.Combine(home, ".codex", "config.toml")) || FindInPath("codex.cmd") != null || FindInPath("codex.exe") != null;
            lines.Add(codexFound ? "OpenAI Codex CLI: Detected" : "OpenAI Codex CLI: Not detected (optional until you connect ChatGPT)");

            bool agFound = Directory.Exists(Path.Combine(home, ".gemini", "antigravity")) || File.Exists(Path.Combine(home, ".gemini", "bin", "agy.exe"));
            lines.Add(agFound ? "Google Antigravity: Detected" : "Google Antigravity: Not detected (optional until you connect Antigravity)");

            string edgeExe = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86), "Microsoft", "Edge", "Application", "msedge.exe");
            bool edgeFound = File.Exists(edgeExe) || File.Exists(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "Microsoft", "Edge", "Application", "msedge.exe"));
            lines.Add(edgeFound ? "Microsoft Edge: Detected" : "Microsoft Edge: Not detected in standard path");
            lines.Add(HasEmbeddedPayload() ? "Installer payload: Self-contained (embedded)" : "Installer payload: External directory mode");
            return lines;
        }

        private static string FindInPath(string name)
        {
            var pathVar = Environment.GetEnvironmentVariable("PATH") ?? "";
            foreach (var dir in pathVar.Split(Path.PathSeparator))
            {
                if (string.IsNullOrWhiteSpace(dir)) continue;
                try
                {
                    var p = Path.Combine(dir.Trim(), name);
                    if (File.Exists(p)) return p;
                }
                catch { }
            }
            return null;
        }

        internal static string BuildManifestJson(string hostExePath, string extensionId)
        {
            return "{\r\n" +
                   "  \"name\": \"" + HostName + "\",\r\n" +
                   "  \"description\": \"DevBridge AI Unified Native Messaging Backend Host\",\r\n" +
                   "  \"path\": \"" + EscapeJsonString(hostExePath) + "\",\r\n" +
                   "  \"type\": \"stdio\",\r\n" +
                   "  \"allowed_origins\": [\r\n" +
                   "    \"chrome-extension://" + extensionId.Trim().ToLowerInvariant() + "/\"\r\n" +
                   "  ]\r\n" +
                   "}\r\n";
        }

        /// <summary>
        /// Safely updates ONLY [mcp_servers.devbridge_chatgpt] in Codex config.toml,
        /// preserving all unrelated sections and comments verbatim.
        /// </summary>
        internal static void UpdateCodexMcpConfig(string configPath, string nodeExe, string chatgptServerMjs, Action<string> log)
        {
            string sectionText =
                "[mcp_servers.devbridge_chatgpt]\r\n" +
                "command = \"" + EscapeTomlString(nodeExe) + "\"\r\n" +
                "args = [\"" + EscapeTomlString(chatgptServerMjs) + "\"]\r\n" +
                "startup_timeout_sec = 30\r\n";

            string dir = Path.GetDirectoryName(configPath);
            if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);

            if (!File.Exists(configPath))
            {
                File.WriteAllText(configPath, sectionText, new UTF8Encoding(false));
                log("Created Codex MCP config with devbridge_chatgpt pointing to installed server.");
                return;
            }

            string existing = File.ReadAllText(configPath, Encoding.UTF8);
            // Backup existing config before modifying
            string backupPath = configPath + ".devbridge-bak";
            File.Copy(configPath, backupPath, overwrite: true);

            var sectionRegex = new Regex(@"\[mcp_servers\.devbridge_chatgpt\][\s\S]*?(?=\r?\n\[|\z)", RegexOptions.Multiline);
            string updated;
            if (sectionRegex.IsMatch(existing))
            {
                updated = sectionRegex.Replace(existing, sectionText.TrimEnd('\r', '\n'));
                log("Updated [mcp_servers.devbridge_chatgpt] in Codex config (backup saved to config.toml.devbridge-bak).");
            }
            else
            {
                string sep = existing.EndsWith("\n") ? "\r\n" : "\r\n\r\n";
                updated = existing + sep + sectionText;
                log("Added [mcp_servers.devbridge_chatgpt] to Codex config (unrelated settings preserved).");
            }
            File.WriteAllText(configPath, updated, new UTF8Encoding(false));
        }

        private static void ExtractEmbeddedPayload(string destDir, Action<string> log)
        {
            var asm = Assembly.GetExecutingAssembly();
            using (var stream = asm.GetManifestResourceStream(EmbeddedPayloadResource))
            {
                if (stream == null)
                {
                    throw new InvalidOperationException("Embedded installer payload resource is missing.");
                }
                log("Extracting embedded DevBridge AI runtime payload...");
                Directory.CreateDirectory(destDir);
                using (var archive = new ZipArchive(stream, ZipArchiveMode.Read))
                {
                    foreach (var entry in archive.Entries)
                    {
                        if (string.IsNullOrEmpty(entry.Name))
                        {
                            string dirTarget = Path.Combine(destDir, entry.FullName.Replace('/', Path.DirectorySeparatorChar));
                            Directory.CreateDirectory(dirTarget);
                            continue;
                        }
                        string targetPath = Path.GetFullPath(Path.Combine(destDir, entry.FullName.Replace('/', Path.DirectorySeparatorChar)));
                        string fullDest = Path.GetFullPath(destDir);
                        if (!targetPath.StartsWith(fullDest, StringComparison.OrdinalIgnoreCase))
                        {
                            throw new InvalidOperationException("Refusing unsafe zip entry path: " + entry.FullName);
                        }
                        string parent = Path.GetDirectoryName(targetPath);
                        if (!string.IsNullOrEmpty(parent)) Directory.CreateDirectory(parent);
                        entry.ExtractToFile(targetPath, overwrite: true);
                    }
                }
            }
        }

        internal static void PerformInstallOrRepair(CliOptions opts, Action<string> log)
        {
            if (!IsValidExtensionId(opts.ExtensionId))
            {
                throw new InvalidOperationException(
                    "Please enter a valid 32-character Microsoft Edge extension ID (letters a-p only).");
            }

            bool useExternal = !string.IsNullOrWhiteSpace(opts.PayloadDir);
            if (useExternal && !Directory.Exists(opts.PayloadDir))
            {
                throw new DirectoryNotFoundException("Installer payload directory not found: " + opts.PayloadDir);
            }
            if (!useExternal && !HasEmbeddedPayload())
            {
                throw new InvalidOperationException("No embedded payload or /payload-dir specified.");
            }

            bool isUpgrade = File.Exists(Path.Combine(opts.InstallDir, "devbridge-native-host.exe"));
            log(isUpgrade ? "Existing installation detected. Upgrading while preserving all user data..." : "Installing DevBridge AI to " + opts.InstallDir + "...");

            string backupDir = null;
            if (isUpgrade)
            {
                backupDir = Path.Combine(Path.GetTempPath(), "devbridge-upgrade-backup-" + Guid.NewGuid().ToString("N"));
                Directory.CreateDirectory(backupDir);
                CopyDirectory(opts.InstallDir, backupDir);
            }

            try
            {
                Directory.CreateDirectory(opts.InstallDir);
                if (useExternal)
                {
                    CopyDirectory(opts.PayloadDir, opts.InstallDir);
                }
                else
                {
                    ExtractEmbeddedPayload(opts.InstallDir, log);
                }

                string hostExe = Path.Combine(opts.InstallDir, "devbridge-native-host.exe");
                if (!File.Exists(hostExe))
                {
                    throw new FileNotFoundException("Missing native host executable after install: " + hostExe);
                }

                string manifestDir = Path.Combine(opts.InstallDir, "manifests");
                Directory.CreateDirectory(manifestDir);
                string manifestPath = Path.Combine(manifestDir, HostName + ".json");
                File.WriteAllText(manifestPath, BuildManifestJson(hostExe, opts.ExtensionId), new UTF8Encoding(false));
                log("Wrote Native Messaging host manifest: " + manifestPath);

                string metaPath = Path.Combine(opts.InstallDir, "install-meta.json");
                string meta = "{\r\n" +
                              "  \"version\": \"" + AppVersion + "\",\r\n" +
                              "  \"extensionId\": \"" + opts.ExtensionId + "\",\r\n" +
                              "  \"hostName\": \"" + HostName + "\",\r\n" +
                              "  \"selfContained\": " + (!useExternal ? "true" : "false") + ",\r\n" +
                              "  \"installedAt\": \"" + DateTime.UtcNow.ToString("o") + "\",\r\n" +
                              "  \"signed\": false\r\n" +
                              "}\r\n";
                File.WriteAllText(metaPath, meta, new UTF8Encoding(false));

                if (opts.ConfigureCodexMcp)
                {
                    string nodeExe = Path.Combine(opts.InstallDir, "runtime", "node.exe");
                    string chatgptMjs = Path.Combine(opts.InstallDir, "backend", "chatgpt-server.mjs");
                    UpdateCodexMcpConfig(opts.CodexConfigPath, nodeExe, chatgptMjs, log);
                }

                if (!opts.NoRegistry)
                {
                    using (var key = Registry.CurrentUser.CreateSubKey(EdgeRegistryKey))
                    {
                        if (key == null) throw new InvalidOperationException("Failed to create HKCU registry key.");
                        key.SetValue(null, manifestPath, RegistryValueKind.String);
                    }
                    log("Registered HKCU\\" + EdgeRegistryKey);
                }
                else
                {
                    log("Skipped registry write (/no-registry mode).");
                }

                RunHealthCheck(opts, log);

                if (backupDir != null && Directory.Exists(backupDir))
                {
                    try { Directory.Delete(backupDir, true); } catch { }
                }
            }
            catch
            {
                if (backupDir != null && Directory.Exists(backupDir))
                {
                    try
                    {
                        log("Setup failed. Rolling back previous installation files...");
                        CopyDirectory(backupDir, opts.InstallDir);
                        Directory.Delete(backupDir, true);
                    }
                    catch { }
                }
                throw;
            }
        }

        internal static void PerformUninstall(CliOptions opts, Action<string> log)
        {
            if (!opts.NoRegistry)
            {
                try
                {
                    Registry.CurrentUser.DeleteSubKeyTree(EdgeRegistryKey, throwOnMissingSubKey: false);
                    log("Removed HKCU\\" + EdgeRegistryKey);
                }
                catch (Exception ex)
                {
                    log("Warning removing registry key: " + ex.Message);
                }
            }
            if (Directory.Exists(opts.InstallDir))
            {
                Directory.Delete(opts.InstallDir, true);
                log("Removed application directory: " + opts.InstallDir);
            }
            log("Clean uninstall complete. Your workspaces, projects, preferences, credentials, and MCP configs were preserved.");
        }

        internal static bool RunHealthCheck(CliOptions opts, Action<string> log)
        {
            string[] required = new[]
            {
                Path.Combine(opts.InstallDir, "devbridge-native-host.exe"),
                Path.Combine(opts.InstallDir, "runtime", "node.exe"),
                Path.Combine(opts.InstallDir, "backend", "native-host.mjs"),
                Path.Combine(opts.InstallDir, "backend", "chatgpt-server.mjs"),
                Path.Combine(opts.InstallDir, "backend", "antigravity-server.mjs"),
                Path.Combine(opts.InstallDir, "extension", "manifest.json"),
                Path.Combine(opts.InstallDir, "manifests", HostName + ".json")
            };
            foreach (var f in required)
            {
                if (!File.Exists(f)) throw new FileNotFoundException("Health check failed: missing " + f);
            }

            string manifestPath = Path.Combine(opts.InstallDir, "manifests", HostName + ".json");
            string manifestText = File.ReadAllText(manifestPath, Encoding.UTF8);
            if (!manifestText.Contains(HostName) || !manifestText.Contains("chrome-extension://"))
            {
                throw new InvalidOperationException("Health check failed: host manifest missing required origin or host name.");
            }
            if (!opts.NoRegistry)
            {
                using (var key = Registry.CurrentUser.OpenSubKey(EdgeRegistryKey))
                {
                    var val = key != null ? Convert.ToString(key.GetValue(null)) : null;
                    if (string.IsNullOrWhiteSpace(val) || !File.Exists(val))
                        throw new InvalidOperationException("Health check failed: HKCU NativeMessagingHosts registry entry invalid.");
                }
            }
            log("Health check passed: native host exe, bundled Node runtime, all 3 backend bundles, extension, and manifest verified.");
            return true;
        }

        private static int RunSilent(CliOptions opts)
        {
            var logs = new List<string>();
            Action<string> log = s => logs.Add(s);
            try
            {
                if (opts.Mode == "uninstall") PerformUninstall(opts, log);
                else if (opts.Mode == "health") RunHealthCheck(opts, log);
                else PerformInstallOrRepair(opts, log);
                foreach (var l in logs) Console.WriteLine(l);
                return 0;
            }
            catch (Exception ex)
            {
                Console.Error.WriteLine("SETUP_ERROR: " + ex.Message);
                return 1;
            }
        }

        private static void CopyDirectory(string sourceDir, string destDir)
        {
            Directory.CreateDirectory(destDir);
            foreach (var file in Directory.GetFiles(sourceDir))
            {
                string destFile = Path.Combine(destDir, Path.GetFileName(file));
                File.Copy(file, destFile, overwrite: true);
            }
            foreach (var sub in Directory.GetDirectories(sourceDir))
            {
                CopyDirectory(sub, Path.Combine(destDir, Path.GetFileName(sub)));
            }
        }
    }

    internal sealed class SetupForm : Form
    {
        private readonly Program.CliOptions _opts;
        private readonly TextBox _extIdBox;
        private readonly TextBox _dirBox;
        private readonly CheckBox _codexCheckBox;
        private readonly TextBox _logBox;
        private readonly Button _installBtn;
        private readonly Button _repairBtn;
        private readonly Button _uninstallBtn;

        public SetupForm(Program.CliOptions opts)
        {
            _opts = opts;
            Text = "DevBridge AI Setup (Self-Contained v" + Program.AppVersion + ")";
            Size = new Size(650, 535);
            StartPosition = FormStartPosition.CenterScreen;
            FormBorderStyle = FormBorderStyle.FixedDialog;
            MaximizeBox = false;
            Font = new Font("Segoe UI", 9.5f);

            var title = new Label
            {
                Text = "DevBridge AI — Unified Backend Setup",
                Font = new Font("Segoe UI", 14f, FontStyle.Bold),
                Location = new Point(20, 16),
                Size = new Size(590, 30)
            };
            var sub = new Label
            {
                Text = "Self-contained per-user installer for Microsoft Edge Native Messaging.\r\nNo administrator rights, PowerShell commands, or localhost servers required.",
                Location = new Point(20, 48),
                Size = new Size(590, 38),
                ForeColor = Color.DimGray
            };

            var dirLabel = new Label { Text = "Install Folder (per-user):", Location = new Point(20, 96), Size = new Size(200, 20) };
            _dirBox = new TextBox { Text = _opts.InstallDir, Location = new Point(20, 118), Size = new Size(505, 24) };
            var browseBtn = new Button { Text = "Browse...", Location = new Point(532, 117), Size = new Size(80, 26) };
            browseBtn.Click += (s, e) =>
            {
                using (var dlg = new FolderBrowserDialog { SelectedPath = _dirBox.Text })
                {
                    if (dlg.ShowDialog(this) == DialogResult.OK) _dirBox.Text = dlg.SelectedPath;
                }
            };

            var extLabel = new Label { Text = "Microsoft Edge Extension ID (32 letters a-p, from edge://extensions):", Location = new Point(20, 152), Size = new Size(570, 20) };
            _extIdBox = new TextBox { Text = _opts.ExtensionId, Location = new Point(20, 174), Size = new Size(592, 24) };

            _codexCheckBox = new CheckBox
            {
                Text = "Also configure Codex MCP (~/.codex/config.toml) to use this installed server (preserves other settings)",
                Checked = _opts.ConfigureCodexMcp,
                Location = new Point(20, 206),
                Size = new Size(595, 24)
            };

            _installBtn = new Button { Text = "Install / Upgrade", Location = new Point(20, 240), Size = new Size(140, 32), BackColor = Color.FromArgb(37, 99, 235), ForeColor = Color.White, FlatStyle = FlatStyle.Flat };
            _repairBtn = new Button { Text = "Repair Setup", Location = new Point(170, 240), Size = new Size(120, 32) };
            _uninstallBtn = new Button { Text = "Uninstall", Location = new Point(300, 240), Size = new Size(110, 32) };
            var closeBtn = new Button { Text = "Close", Location = new Point(522, 240), Size = new Size(90, 32) };

            _installBtn.Click += (s, e) => RunAction("install");
            _repairBtn.Click += (s, e) => RunAction("repair");
            _uninstallBtn.Click += (s, e) => RunAction("uninstall");
            closeBtn.Click += (s, e) => Close();

            _logBox = new TextBox
            {
                Multiline = true,
                ReadOnly = true,
                ScrollBars = ScrollBars.Vertical,
                Location = new Point(20, 286),
                Size = new Size(592, 165),
                Font = new Font("Consolas", 8.5f),
                BackColor = Color.WhiteSmoke
            };

            var footer = new Label
            {
                Text = "Unsigned local build (no code-signing certificate applied). Preserves all user workspaces, projects, and MCP configs.",
                Location = new Point(20, 460),
                Size = new Size(592, 22),
                ForeColor = Color.Gray,
                Font = new Font("Segoe UI", 8f)
            };

            Controls.AddRange(new Control[] { title, sub, dirLabel, _dirBox, browseBtn, extLabel, _extIdBox, _codexCheckBox, _installBtn, _repairBtn, _uninstallBtn, closeBtn, _logBox, footer });

            AppendLog("Environment detection:");
            foreach (var line in Program.DetectProviders()) AppendLog("  • " + line);
        }

        private void AppendLog(string msg)
        {
            _logBox.AppendText(msg + Environment.NewLine);
        }

        private void RunAction(string mode)
        {
            _opts.InstallDir = _dirBox.Text.Trim();
            _opts.ExtensionId = _extIdBox.Text.Trim().ToLowerInvariant();
            _opts.ConfigureCodexMcp = _codexCheckBox.Checked;
            _opts.Mode = mode;
            _installBtn.Enabled = _repairBtn.Enabled = _uninstallBtn.Enabled = false;
            try
            {
                if (mode == "uninstall")
                {
                    Program.PerformUninstall(_opts, AppendLog);
                    MessageBox.Show(this, "DevBridge AI has been uninstalled cleanly.\r\nYour workspaces, projects, and MCP configs were preserved.", "Uninstall Complete", MessageBoxButtons.OK, MessageBoxIcon.Information);
                }
                else
                {
                    Program.PerformInstallOrRepair(_opts, AppendLog);
                    MessageBox.Show(this, "DevBridge AI Unified Backend installed successfully!\r\nOpen Microsoft Edge and launch DevBridge AI.", "Setup Complete", MessageBoxButtons.OK, MessageBoxIcon.Information);
                }
            }
            catch (Exception ex)
            {
                AppendLog("ERROR: " + ex.Message);
                MessageBox.Show(this, ex.Message, "DevBridge AI Setup Error", MessageBoxButtons.OK, MessageBoxIcon.Error);
            }
            finally
            {
                _installBtn.Enabled = _repairBtn.Enabled = _uninstallBtn.Enabled = true;
            }
        }
    }
}
