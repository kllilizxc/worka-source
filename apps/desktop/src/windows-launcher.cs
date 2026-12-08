// Windows' system .NET Framework runs this entry even when Electron is absent.
// Keep this binary independent of app versions. Delta manifests cannot replace it.
using System;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Web.Script.Serialization;
using Microsoft.Win32;

[assembly: System.Runtime.Versioning.TargetFramework(".NETFramework,Version=v4.8")]

internal static class WorkaLauncher {
    const string RuntimeName = "Worka-runtime.exe";
    const string LauncherName = "Worka.exe";
    const string ReceiptName = ".worka-install.ini";
    static readonly JavaScriptSerializer Json = new JavaScriptSerializer { MaxJsonLength = 64 * 1024 * 1024, RecursionLimit = 64 };
    static readonly UTF8Encoding Utf8 = new UTF8Encoding(false, true);
    static readonly string[] InstallValues = { "InstallLocation", "KeepShortcuts", "ShortcutName", "MenuDirectory" };
    static readonly string[] UninstallValues = { "DisplayName", "DisplayVersion", "UninstallString", "QuietUninstallString", "DisplayIcon", "Publisher", "Comments", "NoModify", "NoRepair", "EstimatedSize" };
    static readonly HashSet<string> Metadata = new HashSet<string>(new[] { ReceiptName, ".worka-setup.ini", ".worka-install.json" }, StringComparer.OrdinalIgnoreCase);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool MoveFileEx(string source, string target, int flags);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    static extern uint GetPrivateProfileString(string section, string key, string fallback, StringBuilder result, uint length, string path);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool WritePrivateProfileString(string section, string key, string value, string path);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern IntPtr CreateFile(string path, int access, int share, IntPtr security, int disposition, int flags, IntPtr template);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern uint GetFinalPathNameByHandle(IntPtr file, StringBuilder name, uint length, uint flags);
    [DllImport("kernel32.dll")]
    static extern bool CloseHandle(IntPtr handle);

    [STAThread]
    static int Main(string[] args) {
        AppContext.SetSwitch("Switch.System.IO.UseLegacyPathHandling", false);
        AppContext.SetSwitch("Switch.System.IO.BlockLongPaths", false);
        try { return Run(args); }
        catch (Exception error) {
            // No request headers, tokens, URLs or arbitrary exception stacks are logged.
            if (args.Length == 0) System.Windows.Forms.MessageBox.Show("Worka could not safely finish its update. Your previous files have been retained. Close other Worka windows and try again.\n\n" + error.Message,
                "Worka update", System.Windows.Forms.MessageBoxButtons.OK, System.Windows.Forms.MessageBoxIcon.Error);
            return 2;
        }
    }
    static int Run(string[] args) {
        string self = Path.GetFullPath(Process.GetCurrentProcess().MainModule.FileName);
        string install = Path.GetDirectoryName(self);
        if (args.Length == 3 && (args[0] == "--worka-commit" || args[0] == "--worka-release")) {
            if (Path.GetFileName(self) != LauncherName) throw new Exception("Unexpected commit entry.");
            CommitNative(install, Absolute(args[1]), args[2], args[0] == "--worka-release"); return 0;
        }
        if (args.Length == 2 && args[0] == "--worka-check-idle") {
            string target = Absolute(args[1]);
            // Installer preflight executes the new launcher in its candidate tree.
            if (!Same(install, target) && !Same(install, target + ".worka-setup\\candidate")) throw new Exception("Unexpected installer preflight location.");
            Plain(target); RequireIdle(target); return 0;
        }
        if (args.Length == 2 && args[0] == "--worka-setup-status") {
            string target = Absolute(args[1]);
            if (!Same(install, target + ".worka-setup") || Path.GetFileName(self) != "recovery.exe") throw new Exception("Unexpected setup status entry.");
            string owner = Path.Combine(install, "owner.ini"), root = Absolute(Ini(owner, "Worka", "DataRoot"));
            string id = Ini(owner, "Worka", "RoundId");
            if (!Round(id) || !Same(Ini(owner, "Worka", "Target"), target)) throw new Exception("Unexpected setup owner.");
            using (Decision(root, id)) {
                if (Committed(root, id, Ini(owner, "Worka", "Version"), Ini(owner, "Worka", "Edition"))) return 0;
                RequireIdle(target);
                // NSIS may restore after this command exits. Retire commit eligibility
                // under the same lock used by a still-running commit subprocess.
                SetIni(owner, "Worka", "RollingBack", "1"); return 3;
            }
        }
        if (args.Length == 3 && args[0] == "--worka-setup-mark") {
            string target = Absolute(args[1]);
            if (!Same(install, target + ".worka-setup") || Path.GetFileName(self) != "recovery.exe"
                || !new[] { "files-staged", "files-switched", "registered" }.Contains(args[2])) throw new Exception("Unexpected setup event.");
            string owner = Path.Combine(install, "owner.ini"), root = Absolute(Ini(owner, "Worka", "DataRoot"));
            if (!Same(Ini(owner, "Worka", "Target"), target)) throw new Exception("Unexpected setup owner.");
            if (args[2] == "files-staged") {
                foreach (string file in new[] { owner, Path.Combine(install, "candidate\\.worka-setup.ini"), Path.Combine(install, "candidate\\" + ReceiptName) }) {
                    Plain(file); WritePrivateProfileString(null, null, null, file);
                    using (var output = new FileStream(file, FileMode.Open, FileAccess.ReadWrite, FileShare.Read)) output.Flush(true);
                }
            }
            if (args[2] == "registered") {
                var keys = Registration(target, Path.Combine(target, ReceiptName), true);
                using (var user = RegistryKey.OpenBaseKey(RegistryHive.CurrentUser, RegistryView.Registry64))
                foreach (string key in keys.Values) using (var installed = user.OpenSubKey(key, true)) installed.Flush();
                WritePrivateProfileString(null, null, null, owner);
                using (var file = new FileStream(owner, FileMode.Open, FileAccess.ReadWrite, FileShare.Read)) file.Flush(true);
            }
            Mark(root, Ini(owner, "Worka", "RoundId"), args[2]); return 0;
        }
        bool full = args.Length == 2 && args[0] == "--worka-full";
        if (full) {
            install = Absolute(args[1]);
            if (!Same(Path.GetDirectoryName(self), install + ".worka-setup") || Path.GetFileName(self) != "recovery.exe") throw new Exception("Unexpected recovery entry.");
        }
        Plain(install); Plain(Path.GetDirectoryName(install));
        bool created;
        string identity = Ini(Path.Combine(install, ReceiptName), "Worka", "InstallKey");
        if (full) identity = Ini(Path.Combine(install + ".worka-setup", "owner.ini"), "Worka", "InstallKey");
        string gateName = Regex.IsMatch(identity, @"^Software\\\{?[0-9a-fA-F-]{36}\}?$") ? identity.Substring(9)
            : HashBytes(Utf8.GetBytes(install.ToUpperInvariant())).Substring(0, 32);
        using (Mutex gate = new Mutex(false, "Global\\Worka-Update-" + gateName, out created)) {
            bool acquired;
            try { acquired = gate.WaitOne(full ? 5000 : 0); } catch (AbandonedMutexException) { acquired = true; }
            if (!acquired) return 0;
            try {
                if (full) return Full(install);
                if (args.Length == 2 && args[0] == "--worka-apply") {
                    if (!Round(args[1])) throw new Exception("Invalid update round.");
                    return Delta(install, args[1], true);
                }
                if (args.Length != 0 && args[0].StartsWith("--worka-", StringComparison.Ordinal)) throw new Exception("Invalid recovery invocation.");
                string setup = install + ".worka-setup", owner = Path.Combine(setup, "owner.ini");
                if (File.Exists(owner) && Ini(owner, "Worka", "RoundId") != "") {
                    if (!Same(Ini(owner, "Worka", "Target"), install)) throw new Exception("Unexpected installer owner.");
                    string helper = Path.Combine(setup, "recovery.exe"); Plain(helper);
                    if (!File.Exists(helper)) throw new Exception("Full update recovery executable is missing.");
                    // The recovery process must run outside the directory it may restore.
                    Start(helper, new[] { "--worka-full", install }, Path.GetDirectoryName(install), null);
                    return 0;
                }
                string transactions = install + ".worka-delta";
                if (Directory.Exists(transactions)) {
                    Plain(transactions);
                    foreach (string path in Directory.GetDirectories(transactions).OrderBy(p => p, StringComparer.Ordinal)) {
                        string id = Path.GetFileName(path);
                        if (!Round(id)) throw new Exception("Unexpected update directory.");
                        string statePath = Path.Combine(path, "state.json");
                        if (!File.Exists(statePath)) continue; // incomplete non-destructive staging
                        var state = Object(ReadJson(statePath));
                        if (Text(state, "state") == "prepared") {
                            // prepareApp may have changed the profile before installation
                            // started. The old shell's maintenance.recover restores it.
                            continue;
                        }
                        if (Text(state, "state") != "rolled-back") return Delta(install, id, false);
                    }
                }
                StartRuntime(install, args, null); return 0;
            } finally { gate.ReleaseMutex(); }
        }
    }
    static string Absolute(string value) {
        if (String.IsNullOrEmpty(value) || !Regex.IsMatch(value, @"^[A-Za-z]:[\\/]") || value.IndexOf('\0') >= 0) throw new Exception("Invalid update root.");
        string full = Path.GetFullPath(value).TrimEnd('\\', '/');
        if (full.Length < 4 || value.IndexOf(':', 2) >= 0) throw new Exception("Invalid update root.");
        return full;
    }
    static bool Same(string left, string right) { return String.Equals(Path.GetFullPath(left).TrimEnd('\\'), Path.GetFullPath(right).TrimEnd('\\'), StringComparison.OrdinalIgnoreCase); }
    static bool Inside(string parent, string child) { return child.StartsWith(parent.TrimEnd('\\') + "\\", StringComparison.OrdinalIgnoreCase); }
    static void SeparateData(string install, string root) {
        string left = Physical(install), right = Physical(root);
        if (Same(left, right) || Inside(left, right) || Inside(right, left)) throw new Exception("Installation overlaps user data.");
    }
    static string Physical(string path) {
        Plain(path);
        if (!Directory.Exists(path)) return Path.GetFullPath(path);
        IntPtr handle = CreateFile(path, 0, 7, IntPtr.Zero, 3, 0x02000000, IntPtr.Zero);
        if (handle == new IntPtr(-1)) throw new Exception("Cannot verify the physical update directory.");
        try {
            var result = new StringBuilder(32768); uint size = GetFinalPathNameByHandle(handle, result, (uint)result.Capacity, 0);
            if (size == 0 || size >= result.Capacity) throw new Exception("Cannot verify the physical update directory.");
            string value = result.ToString(); return value.StartsWith(@"\\?\", StringComparison.Ordinal) ? value.Substring(4) : value;
        } finally { CloseHandle(handle); }
    }
    static bool Round(string id) { return id != null && Regex.IsMatch(id, "^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$"); }
    static void Plain(string path) {
        for (string current = Path.GetFullPath(path); current != null; current = Path.GetDirectoryName(current)) {
            try { if ((File.GetAttributes(current) & FileAttributes.ReparsePoint) != 0) throw new Exception("A recovery path is a reparse point."); }
            catch (FileNotFoundException) { } catch (DirectoryNotFoundException) { }
        }
    }
    static string RelativePath(string path) {
        if (String.IsNullOrEmpty(path) || path.Length > 1024 || path != path.Normalize(NormalizationForm.FormC)
            || Regex.IsMatch(path, "[\\\\\x00-\x1f\x7f<>:\"|?*]") || path[0] == '/' || path.EndsWith("/", StringComparison.Ordinal)) throw new Exception("Invalid managed path.");
        foreach (string part in path.Split('/')) {
            if (part == "" || part == "." || part == ".." || part.EndsWith(".", StringComparison.Ordinal) || part.EndsWith(" ", StringComparison.Ordinal)
                || Regex.IsMatch(part, @"^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(\.|$)", RegexOptions.IgnoreCase)) throw new Exception("Invalid managed path.");
        }
        return path;
    }
    static string Under(string root, string relative) {
        string path = Path.GetFullPath(Path.Combine(root, RelativePath(relative).Replace('/', '\\')));
        if (!Inside(root, path)) throw new Exception("Managed path escaped its root.");
        Plain(path); return path;
    }
    static Dictionary<string, object> Object(object value) {
        var result = value as Dictionary<string, object>;
        if (result == null) throw new Exception("Invalid recovery document."); return result;
    }
    static object ReadJson(string path) {
        Plain(path);
        if (new FileInfo(path).Length > 64 * 1024 * 1024) throw new Exception("Oversized recovery document.");
        using (var file = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
        using (var reader = new StreamReader(file, Utf8)) return Json.DeserializeObject(reader.ReadToEnd());
    }
    static string Text(Dictionary<string, object> value, string key) {
        object item; if (!value.TryGetValue(key, out item) || !(item is string)) throw new Exception("Missing recovery field."); return (string)item;
    }
    static string NullableText(Dictionary<string, object> value, string key) {
        object item; if (!value.TryGetValue(key, out item) || item != null && !(item is string)) throw new Exception("Invalid recovery hash."); return (string)item;
    }
    static long Number(Dictionary<string, object> value, string key) {
        object item; if (!value.TryGetValue(key, out item) || !(item is int) && !(item is long) && !(item is decimal)) throw new Exception("Invalid recovery number.");
        decimal number = Convert.ToDecimal(item); if (number < 0 || number != Decimal.Truncate(number) || number > 16L * 1024 * 1024 * 1024) throw new Exception("Invalid recovery number.");
        return (long)number;
    }
    static IEnumerable<Dictionary<string, object>> Array(Dictionary<string, object> value, string key) {
        object item; if (!value.TryGetValue(key, out item) || !(item is object[])) throw new Exception("Invalid recovery list.");
        var list = (object[])item; if (list.Length > 200000) throw new Exception("Oversized recovery list."); return list.Select(Object);
    }
    static string HashBytes(byte[] bytes) { using (var hash = SHA256.Create()) return BitConverter.ToString(hash.ComputeHash(bytes)).Replace("-", "").ToLowerInvariant(); }
    static string Hash(string file) {
        Plain(file);
        using (var input = new FileStream(file, FileMode.Open, FileAccess.Read, FileShare.Read, 128 * 1024, FileOptions.SequentialScan))
        using (var hash = SHA256.Create()) return BitConverter.ToString(hash.ComputeHash(input)).Replace("-", "").ToLowerInvariant();
    }
    static void VerifyFile(string root, Dictionary<string, object> entry) {
        string path = Under(root, Text(entry, "path")), expected = Text(entry, "sha256");
        if (!Regex.IsMatch(expected, "^[a-f0-9]{64}$") || !File.Exists(path) || new FileInfo(path).Length != Number(entry, "size") || Hash(path) != expected)
            throw new Exception("Installed or staged file failed integrity verification.");
    }
    static Dictionary<string, Dictionary<string, object>> Inventory(Dictionary<string, object> manifest, string key) {
        var items = new Dictionary<string, Dictionary<string, object>>(StringComparer.OrdinalIgnoreCase);
        foreach (var entry in Array(manifest, key)) {
            string path = RelativePath(Text(entry, "path"));
            if (Metadata.Contains(path) || items.ContainsKey(path) || !Regex.IsMatch(Text(entry, "sha256"), "^[a-f0-9]{64}$")) throw new Exception("Invalid managed inventory.");
            Number(entry, "size"); items.Add(path, entry);
        }
        foreach (string required in new[] { LauncherName, RuntimeName, "Uninstall Worka.exe", "resources/app.asar", "resources/runtime/release.json" })
            if (!items.ContainsKey(required)) throw new Exception("Incomplete managed inventory.");
        foreach (string path in items.Keys) {
            string parent = path;
            while (parent.Contains('/')) { parent = parent.Substring(0, parent.LastIndexOf('/')); if (items.ContainsKey(parent)) throw new Exception("File and directory conflict."); }
        }
        return items;
    }
    static IEnumerable<string> Files(string root, string prefix) {
        Plain(root);
        foreach (string path in Directory.GetFileSystemEntries(root)) {
            Plain(path); string relative = prefix + Path.GetFileName(path);
            if (Directory.Exists(path)) { foreach (string child in Files(path, relative + "/")) yield return child; }
            else yield return relative;
        }
    }
    static void VerifyInventory(string root, Dictionary<string, Dictionary<string, object>> entries) {
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (string path in Files(root, "")) {
            if (Metadata.Contains(path)) continue;
            if (!entries.ContainsKey(path) || !seen.Add(path)) throw new Exception("Installation has unrecognized files; a full update is required.");
        }
        if (seen.Count != entries.Count) throw new Exception("Installation is incomplete; a full update is required.");
        foreach (var item in entries.Values) VerifyFile(root, item);
    }
    static void Durable(string path, object value) {
        DurableBytes(path, Utf8.GetBytes(Json.Serialize(value)));
    }
    static void DurableBytes(string path, byte[] bytes) {
        Plain(path); string temporary = path + ".tmp-" + Guid.NewGuid().ToString("N");
        Directory.CreateDirectory(Path.GetDirectoryName(path));
        using (var file = new FileStream(temporary, FileMode.CreateNew, FileAccess.Write, FileShare.None, 4096, FileOptions.WriteThrough)) {
            file.Write(bytes, 0, bytes.Length); file.Flush(true);
        }
        if (!MoveFileEx(temporary, path, 1 | 8)) throw new IOException("Could not persist recovery state.", new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error()));
    }
    static void Move(string source, string target) {
        Plain(source); Plain(target); Directory.CreateDirectory(Path.GetDirectoryName(target));
        if (File.Exists(target) || Directory.Exists(target)) throw new Exception("Recovery destination is occupied.");
        if (!MoveFileEx(source, target, 8)) throw new IOException("Could not move an update file.", new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error()));
    }
    static string Ini(string file, string section, string key) {
        Plain(file); var value = new StringBuilder(32768);
        GetPrivateProfileString(section, key, "", value, (uint)value.Capacity, file); return value.ToString();
    }
    static bool TryIni(string file, string section, string key, out string result) {
        Plain(file); string missing = Guid.NewGuid().ToString("N"); var value = new StringBuilder(32768);
        GetPrivateProfileString(section, key, missing, value, (uint)value.Capacity, file);
        result = value.ToString(); return result != missing;
    }
    static void SetIni(string file, string section, string key, string value) {
        Plain(file);
        string temporary = file + ".tmp-" + Guid.NewGuid().ToString("N");
        // Never truncate ownership metadata in place. Preserve Unicode receipts;
        // new derived INIs explicitly use UTF-16 so custom paths survive.
        File.WriteAllBytes(temporary, File.Exists(file) ? File.ReadAllBytes(file) : new byte[] { 0xff, 0xfe });
        if (!WritePrivateProfileString(section, key, value, temporary) || !WritePrivateProfileString(null, null, null, temporary)) throw new Exception("Could not persist installer metadata.");
        using (var output = new FileStream(temporary, FileMode.Open, FileAccess.ReadWrite, FileShare.Read)) output.Flush(true);
        if (!MoveFileEx(temporary, file, 1 | 8)) throw new IOException("Could not persist installer metadata.", new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error()));
        WritePrivateProfileString(null, null, null, file);
    }
    static void Mark(string root, string round, string stage) {
        if (!Round(round)) throw new Exception("Invalid update round.");
        try {
            string directory = Path.Combine(root, "update-rounds"); Plain(directory); Directory.CreateDirectory(directory);
            string path = Path.Combine(directory, round + ".jsonl"); Plain(path);
            byte[] bytes = Utf8.GetBytes(Json.Serialize(new { format = 1, roundId = round, stage = stage, at = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() }) + "\n");
            using (var file = new FileStream(path, FileMode.Append, FileAccess.Write, FileShare.ReadWrite, 4096, FileOptions.WriteThrough)) { file.Write(bytes, 0, bytes.Length); file.Flush(true); }
        } catch (Exception) {
            // Diagnostics do not decide recovery. A full disk, locked log or unsafe
            // log path must not prevent rollback, commit or restarting the old app.
        }
    }
    static bool Committed(string root, string round, string version, string edition) {
        string file = Path.Combine(root, "update-rounds", round + ".commit.json"); Plain(file);
        if (!File.Exists(file)) return false;
        var marker = Object(ReadJson(file));
        if (Number(marker, "format") != 1 || Text(marker, "roundId") != round || Text(marker, "version") != version || Text(marker, "edition") != edition)
            throw new Exception("Commit receipt does not match the pending update.");
        return true;
    }
    static void CommitNative(string install, string root, string id, bool releaseBusiness) {
        if (!Round(id)) throw new Exception("Invalid update round.");
        using (Decision(root, id)) CommitNativeLocked(install, root, id, releaseBusiness);
    }
    sealed class DecisionGuard : IDisposable {
        readonly Mutex gate;
        public DecisionGuard(string name) {
            gate = new Mutex(false, name);
            bool acquired;
            try { acquired = gate.WaitOne(10000); } catch (AbandonedMutexException) { acquired = true; }
            if (!acquired) { gate.Dispose(); throw new Exception("The update decision is busy."); }
        }
        public void Dispose() { gate.ReleaseMutex(); gate.Dispose(); }
    }
    static IDisposable Decision(string root, string id) {
        if (!Round(id)) throw new Exception("Invalid update round.");
        // This is independent of the long-lived product mutex: the candidate must
        // be able to commit while its recovery supervisor owns that mutex.
        return new DecisionGuard("Global\\Worka-Update-Decision-" + HashBytes(Utf8.GetBytes(Physical(root).ToUpperInvariant() + "|" + id)));
    }
    static void CommitNativeLocked(string install, string root, string id, bool releaseBusiness) {
        Plain(install); Plain(root);
        SeparateData(install, root);
        if (!Round(id) || Same(install, root) || Inside(root, install) || Inside(install, root)) throw new Exception("Invalid commit owner.");
        var release = Object(ReadJson(Path.Combine(install, "resources\\runtime\\release.json")));
        string version = Text(release, "version"), edition = Text(release, "edition");
        if (!Regex.IsMatch(version, @"^\d+\.\d+\.\d+$") || edition != "internal" && edition != "external") throw new Exception("Invalid installed identity.");
        string file = Path.Combine(root, "update-rounds", id + ".commit.json");
        if (releaseBusiness) {
            if (!Committed(root, id, version, edition)) throw new Exception("Business writes require a committed update.");
            var receipt = Object(ReadJson(file));
            if (!receipt.ContainsKey("releasedAt")) { receipt["releasedAt"] = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(); Durable(file, receipt); }
            return;
        }
        if (Committed(root, id, version, edition)) return;
        var journal = Object(ReadJson(Path.Combine(root, "worka-maintenance.json")));
        var target = Object(journal["plan"]);
        object started, failed;
        if (Text(journal, "kind") != "app" || Text(journal, "roundId") != id || !journal.TryGetValue("started", out started) || !(started is bool) || !(bool)started
            || journal.TryGetValue("failed", out failed) && failed is bool && (bool)failed || Text(target, "version") != version || Text(target, "edition") != edition)
            throw new Exception("Maintenance has not verified this candidate.");
        string owner = Path.Combine(install + ".worka-setup", "owner.ini"), fullRound = Ini(owner, "Worka", "RoundId");
        string deltaPath = Path.Combine(install + ".worka-delta", id, "state.json");
        if (fullRound != "" && fullRound != id) throw new Exception("A different full update is pending.");
        if (fullRound == id) {
            if (!Same(Ini(owner, "Worka", "Target"), install) || !Same(Ini(owner, "Worka", "DataRoot"), root)
                || Ini(owner, "Worka", "Version") != version || Ini(owner, "Worka", "Edition") != edition || Ini(owner, "Worka", "CandidateReady") != "1"
                || Ini(owner, "Worka", "RollingBack") == "1"
                || !File.Exists(Path.Combine(install + ".worka-setup", "candidate-started.json"))) throw new Exception("Full update is not awaiting commit.");
        } else if (File.Exists(deltaPath)) {
            var state = Object(ReadJson(deltaPath));
            if (Text(state, "roundId") != id || Text(state, "state") != "started" || !Same(Text(state, "installDir"), install) || !Same(Text(state, "root"), root)
                || Text(state, "version") != version || Text(state, "edition") != edition) throw new Exception("Delta update is not awaiting commit.");
        } else {
            object format;
            if (journal.TryGetValue("commitFormat", out format) && Convert.ToInt32(format) == 1) throw new Exception("Native update transaction is missing.");
            // A pre-transition client has no native transaction; its verified
            // maintenance journal is the compatibility boundary for this upgrade.
        }
        Durable(file, new { format = 1, roundId = id, version = version, edition = edition, at = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() });
        if (!Committed(root, id, version, edition)) throw new Exception("Commit receipt did not persist.");
    }
    static Dictionary<string, object> State(string path, string round, string install, string root, string version, string edition, string state) {
        var value = new Dictionary<string, object> { { "format", 1 }, { "roundId", round }, { "installDir", install }, { "root", root }, { "version", version }, { "edition", edition }, { "state", state } };
        Durable(path, value); return value;
    }
    static string Quote(string value) {
        // CommandLineToArgvW quoting, including trailing backslashes.
        var result = new StringBuilder("\""); int slashes = 0;
        foreach (char ch in value) { if (ch == '\\') { slashes++; continue; } if (ch == '"') { result.Append('\\', slashes * 2 + 1); result.Append(ch); } else { result.Append('\\', slashes); result.Append(ch); } slashes = 0; }
        return result.Append('\\', slashes * 2).Append('"').ToString();
    }
    static Process Start(string executable, string[] args, string working, string root) {
        Plain(executable);
        var start = new ProcessStartInfo(executable, String.Join(" ", args.Select(Quote))) { UseShellExecute = false, WorkingDirectory = working, CreateNoWindow = true };
        start.EnvironmentVariables.Remove("ELECTRON_RUN_AS_NODE");
        start.EnvironmentVariables.Remove("WORKA_UPDATE_ROUND_ID"); start.EnvironmentVariables.Remove("WORKA_UPDATE_DATA_ROOT");
        if (root != null) start.EnvironmentVariables["WORKA_DESKTOP_DATA_DIR"] = root;
        return Process.Start(start);
    }
    static Process StartRuntime(string install, string[] args, string root) {
        string executable = Path.Combine(install, RuntimeName);
        if (!File.Exists(executable)) {
            executable = Path.Combine(install, LauncherName);
            // Only a pre-transition native Electron binary is a legacy fallback.
            // Starting this managed launcher again would recursively spawn itself.
            using (var input = new BinaryReader(File.OpenRead(executable))) {
                input.BaseStream.Position = 0x3c; int pe = input.ReadInt32();
                input.BaseStream.Position = pe + 24; bool pe64 = input.ReadUInt16() == 0x20b;
                input.BaseStream.Position = pe + 24 + (pe64 ? 112 : 96) + 14 * 8;
                if (input.ReadUInt32() != 0) throw new Exception("Electron is missing; recovery files were retained.");
            }
        }
        return Start(executable, args, Path.GetDirectoryName(install), root);
    }
    static List<Process> RuntimeProcesses(string install) {
        var processes = new List<Process>();
        // The host can outlive Electron. Native Node/Bun workers inside the same
        // installation also hold program files and must be quiescent.
        foreach (string name in new[] { Path.GetFileNameWithoutExtension(RuntimeName), "node", "bun" })
        foreach (var process in Process.GetProcessesByName(name)) {
            try { if (!process.HasExited && Inside(install, process.MainModule.FileName)) processes.Add(process); else process.Dispose(); }
            catch (InvalidOperationException) { process.Dispose(); }
            catch (System.ComponentModel.Win32Exception) { process.Dispose(); }
        }
        return processes;
    }
    static void RequireIdle(string install) {
        var processes = RuntimeProcesses(install);
        try { if (processes.Count != 0) throw new Exception("Another Worka process still uses the installation."); }
        finally { foreach (var process in processes) process.Dispose(); }
    }
    static void StopCandidate(string install, string root) {
        var processes = RuntimeProcesses(install);
        string leasePath = Path.Combine(root, "dsh\\workbench\\updates\\runtime.json");
        if (File.Exists(leasePath)) {
            var lease = Object(ReadJson(leasePath));
            try {
                var worker = Process.GetProcessById(checked((int)Number(lease, "pid")));
                if (!worker.HasExited && Inside(install, worker.MainModule.FileName)) {
                    if (processes.All(item => item.Id != worker.Id)) processes.Add(worker); else worker.Dispose();
                } else worker.Dispose();
            } catch (ArgumentException) { } catch (InvalidOperationException) { }
        }
        foreach (var process in processes) {
            try {
                var stop = new ProcessStartInfo(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.System), "taskkill.exe"), "/PID " + process.Id + " /T /F") { UseShellExecute = false, CreateNoWindow = true };
                using (var child = Process.Start(stop)) { if (!child.WaitForExit(15000)) throw new Exception("Candidate processes have not stopped."); }
                if (!process.WaitForExit(10000)) throw new Exception("Candidate process has not stopped.");
            } catch (InvalidOperationException) { } finally { process.Dispose(); }
        }
        RequireIdle(install);
    }
    static void WaitParent(long pid, string install) {
        try {
            using (var parent = Process.GetProcessById(checked((int)pid))) {
                if (!parent.HasExited && !Same(parent.MainModule.FileName, Path.Combine(install, RuntimeName))) throw new Exception("Update parent does not belong to this installation.");
                if (!parent.WaitForExit(30000)) throw new Exception("Worka did not exit for installation.");
            }
        } catch (ArgumentException) { }
        RequireIdle(install);
    }
    static Dictionary<string, string> Registration(string install, string receipt, bool verify) {
        if (Ini(receipt, "Worka", "Format") != "1" || !Same(Ini(receipt, "Worka", "Target"), install)) throw new Exception("Installation receipt is missing or inconsistent.");
        string key = Ini(receipt, "Worka", "InstallKey"), uninstall = Ini(receipt, "Worka", "UninstallKey"), filename = Ini(receipt, "Worka", "Uninstaller");
        if (!Regex.IsMatch(key, @"^Software\\\{?[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\}?$")
            || !String.Equals(uninstall, @"Software\Microsoft\Windows\CurrentVersion\Uninstall\" + key.Substring(9), StringComparison.OrdinalIgnoreCase)
            || filename != "Uninstall Worka.exe") throw new Exception("Unexpected installer registry identity.");
        if (verify) {
            using (var user = RegistryKey.OpenBaseKey(RegistryHive.CurrentUser, RegistryView.Registry64))
            using (var installed = user.OpenSubKey(key))
            using (var removed = user.OpenSubKey(uninstall)) {
                string location = installed == null ? "" : installed.GetValue("InstallLocation") as string;
                string command = removed == null ? "" : removed.GetValue("UninstallString") as string;
                string uninstaller = command != null && command.StartsWith("\"", StringComparison.Ordinal) ? command.Split('"').ElementAtOrDefault(1) : command;
                if (String.IsNullOrEmpty(location) || !Same(location, install) || String.IsNullOrEmpty(uninstaller) || !Same(uninstaller, Path.Combine(install, filename))) throw new Exception("The app is not the registered Windows installation.");
            }
        }
        return new Dictionary<string, string> { { "install", key }, { "uninstall", uninstall } };
    }
    static object RegistrySnapshot(Dictionary<string, string> keys) {
        var snapshot = new Dictionary<string, object>();
        using (var user = RegistryKey.OpenBaseKey(RegistryHive.CurrentUser, RegistryView.Registry64)) {
            foreach (var group in keys) {
                var values = new Dictionary<string, object>();
                using (var key = user.OpenSubKey(group.Value)) {
                    foreach (string name in group.Key == "install" ? InstallValues : UninstallValues) {
                        object value = key == null ? null : key.GetValue(name, null, RegistryValueOptions.DoNotExpandEnvironmentNames);
                        if (value == null) values[name] = null;
                        else {
                            RegistryValueKind kind = key.GetValueKind(name);
                            if (kind != RegistryValueKind.String && kind != RegistryValueKind.DWord) throw new Exception("Unexpected installer registry value type.");
                            values[name] = new Dictionary<string, object> { { "kind", kind.ToString() }, { "value", value } };
                        }
                    }
                }
                snapshot[group.Key] = values;
            }
        }
        return snapshot;
    }
    static void RestoreRegistry(Dictionary<string, string> keys, Dictionary<string, object> snapshot) {
        using (var user = RegistryKey.OpenBaseKey(RegistryHive.CurrentUser, RegistryView.Registry64)) {
            foreach (var group in keys) using (var key = user.CreateSubKey(group.Value)) {
                var values = Object(snapshot[group.Key]);
                foreach (string name in group.Key == "install" ? InstallValues : UninstallValues) {
                    object value; if (!values.TryGetValue(name, out value)) throw new Exception("Incomplete registry rollback.");
                    if (value == null) key.DeleteValue(name, false);
                    else {
                        var item = Object(value); string kind = Text(item, "kind");
                        if (kind == "String") key.SetValue(name, Text(item, "value"), RegistryValueKind.String);
                        else if (kind == "DWord") key.SetValue(name, checked((int)Number(item, "value")), RegistryValueKind.DWord);
                        else throw new Exception("Unexpected saved registry type.");
                    }
                }
                key.Flush();
            }
        }
    }
    static void RegisterVersion(Dictionary<string, string> keys, string version, long size) {
        using (var user = RegistryKey.OpenBaseKey(RegistryHive.CurrentUser, RegistryView.Registry64))
        using (var key = user.OpenSubKey(keys["uninstall"], true)) {
            if (key == null) throw new Exception("Windows uninstall registration disappeared.");
            key.SetValue("DisplayVersion", version, RegistryValueKind.String);
            key.SetValue("EstimatedSize", checked((int)((size + 1023) / 1024)), RegistryValueKind.DWord); key.Flush();
            if ((string)key.GetValue("DisplayVersion") != version) throw new Exception("Windows registration verification failed.");
        }
    }
    static int Delta(string install, string id, bool apply) {
        string transaction = Path.Combine(install + ".worka-delta", id), planPath = Path.Combine(transaction, "plan.json"), statePath = Path.Combine(transaction, "state.json");
        Plain(transaction); var state = Object(ReadJson(statePath));
        string root = Absolute(Text(state, "root")); Plain(root);
        SeparateData(install, root);
        string version = Text(state, "version"), edition = Text(state, "edition");
        if (Number(state, "format") != 1 || Text(state, "roundId") != id || !Same(Text(state, "installDir"), install)
            || !Regex.IsMatch(version, @"^\d+\.\d+\.\d+$") || edition != "internal" && edition != "external"
            || Same(root, install) || Inside(root, install) || Inside(install, root)) throw new Exception("Invalid Windows update ownership.");
        // A committed cleanup may already have removed the immutable plan. The
        // durable state and shared commit are sufficient to finish that cleanup.
        if (Committed(root, id, version, edition)) {
            if (CleanupAllowed(install, root, id)) CleanupDelta(transaction, root, id);
            StartRuntime(install, new string[0], root); return 0;
        }
        var plan = Object(ReadJson(planPath));
        if (Number(plan, "format") != 1 || Text(plan, "roundId") != id || !Same(Text(plan, "installDir"), install) || !Same(Text(plan, "root"), root)) throw new Exception("Invalid Windows update plan ownership.");
        var manifest = Object(plan["manifest"]); string baseline = Text(manifest, "baselineVersion");
        if (Number(manifest, "format") != 1 || Text(manifest, "platform") != "win32" || Text(manifest, "arch") != "x64" || Number(manifest, "backupFormat") != 2
            || !Regex.IsMatch(version, @"^\d+\.\d+\.\d+$") || !Regex.IsMatch(baseline, @"^\d+\.\d+\.\d+$") || edition != "internal" && edition != "external"
            || Text(manifest, "version") != version || Text(manifest, "edition") != edition) throw new Exception("Invalid Windows update identity.");
        var before = Inventory(manifest, "baselineFiles"); var after = Inventory(manifest, "files");
        var combined = new HashSet<string>(before.Keys.Concat(after.Keys), StringComparer.OrdinalIgnoreCase);
        foreach (string path in after.Keys) if (before.ContainsKey(path) && Text(before[path], "path") != path) throw new Exception("Case-only renames need a full installer.");
        foreach (string path in combined) {
            string parent = path;
            while (parent.Contains('/')) { parent = parent.Substring(0, parent.LastIndexOf('/')); if (combined.Contains(parent)) throw new Exception("Changing a file into a directory needs a full installer."); }
        }
        if (Text(before[LauncherName], "sha256") != Text(after[LauncherName], "sha256")) throw new Exception("The recovery launcher requires a full installer.");
        var operations = Array(manifest, "operations").ToList(); var paths = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var operation in operations) {
            string path = RelativePath(Text(operation, "path")), oldHash = NullableText(operation, "oldSha256"), nextHash = NullableText(operation, "sha256");
            if (!paths.Add(path) || Metadata.Contains(path) || String.Equals(path, LauncherName, StringComparison.OrdinalIgnoreCase)
                || oldHash != (before.ContainsKey(path) ? Text(before[path], "sha256") : null)
                || nextHash != (after.ContainsKey(path) ? Text(after[path], "sha256") : null)
                || oldHash == nextHash || Number(operation, "size") != (after.ContainsKey(path) ? Number(after[path], "size") : 0)) throw new Exception("Invalid Windows replacement operation.");
            Under(install, path); Under(transaction, "candidate/" + path); Under(transaction, "previous/" + path);
        }
        foreach (string path in before.Keys.Union(after.Keys, StringComparer.OrdinalIgnoreCase)) {
            string a = before.ContainsKey(path) ? Text(before[path], "sha256") : null, b = after.ContainsKey(path) ? Text(after[path], "sha256") : null;
            if ((a != b) != paths.Contains(path)) throw new Exception("Incomplete Windows replacement plan.");
        }
        string phase = Text(state, "state");
        if (phase == "rolled-back") { StartRuntime(install, new string[0], root); return 0; }
        Dictionary<string, string> keys = phase == "prepared" ? null : Registration(install, Path.Combine(transaction, "previous-receipt.ini"), false);
        if (phase != "prepared") {
            StopCandidate(install, root);
            if (phase != "installed") {
                RollbackDelta(install, transaction, root, id, version, edition, operations, keys);
                StartRuntime(install, new string[0], root); return 0;
            }
        } else {
            if (!apply) { StartRuntime(install, new string[0], root); return 0; }
            try {
                WaitParent(Number(plan, "parentPid"), install);
                keys = Registration(install, Path.Combine(install, ReceiptName), true);
                VerifyInventory(install, before);
                foreach (var operation in operations) if (NullableText(operation, "sha256") != null) VerifyFile(Path.Combine(transaction, "candidate"), operation);
                foreach (var operation in operations) if (NullableText(operation, "oldSha256") == null && (File.Exists(Under(install, Text(operation, "path"))) || Directory.Exists(Under(install, Text(operation, "path"))))) throw new Exception("New update path is occupied.");
                // JS staged the plan before shutdown; now persist its directory
                // entry with Windows WRITE_THROUGH before any destructive move.
                Durable(planPath, plan);
                Durable(Path.Combine(transaction, "registry.json"), RegistrySnapshot(keys));
                DurableBytes(Path.Combine(transaction, "previous-receipt.ini"), File.ReadAllBytes(Path.Combine(install, ReceiptName)));
                State(statePath, id, install, root, version, edition, "applying");
            } catch {
                // No program file changed. Restarting the previous shell also
                // restores prepareApp's profile changes through its existing journal.
                Mark(root, id, "failed"); StartRuntime(install, new string[0], root); return 2;
            }
            try {
                foreach (var operation in operations) {
                    string path = Text(operation, "path"), target = Under(install, path);
                    if (NullableText(operation, "oldSha256") != null) Move(target, Under(transaction, "previous/" + path));
                    if (NullableText(operation, "sha256") != null) Move(Under(transaction, "candidate/" + path), target);
                }
                Mark(root, id, "files-switched");
                // Only changed files need rereading: all unchanged bytes were verified
                // with the stopped processes under this exclusive installation gate.
                foreach (var operation in operations) if (NullableText(operation, "sha256") != null) VerifyFile(install, operation);
                RegisterVersion(keys, version, after.Values.Sum(item => Number(item, "size")));
                SetIni(Path.Combine(install, ReceiptName), "Worka", "Version", version);
                Mark(root, id, "registered"); State(statePath, id, install, root, version, edition, "installed");
            } catch {
                RollbackDelta(install, transaction, root, id, version, edition, operations, keys);
                StartRuntime(install, new string[0], root); return 2;
            }
        }
        try {
            if (phase == "installed") VerifyInventory(install, after);
            // Record first launch before Process.Start; interrupted first launch is
            // deliberately rolled back on the next invocation, never retried blindly.
            State(statePath, id, install, root, version, edition, "started");
            using (var candidate = StartRuntime(install, new string[0], root)) {
                Mark(root, id, "candidate-started");
                var timeout = Stopwatch.StartNew();
                while (!Committed(root, id, version, edition)) {
                    if (candidate.HasExited || timeout.ElapsedMilliseconds > 120000) throw new Exception("Candidate startup was not committed.");
                    Thread.Sleep(50);
                }
                if (!WaitForBusinessRelease(candidate, root, id)) return 0;
            }
        } catch {
            // A post-commit reporting error must never restore business data.
            if (!Committed(root, id, version, edition)) {
                StopCandidate(install, root); RollbackDelta(install, transaction, root, id, version, edition, operations, keys);
                StartRuntime(install, new string[0], root); return 2;
            }
        }
        CleanupDelta(transaction, root, id); return 0;
    }
    static bool Released(string root, string id) {
        var receipt = Object(ReadJson(Path.Combine(root, "update-rounds", id + ".commit.json")));
        object released; return receipt.TryGetValue("releasedAt", out released) && Convert.ToDouble(released) > 0;
    }
    static bool WaitForBusinessRelease(Process candidate, string root, string id) {
        var timeout = Stopwatch.StartNew();
        while (!Released(root, id)) {
            if (candidate.HasExited || timeout.ElapsedMilliseconds > 120000) return false;
            Thread.Sleep(50);
        }
        return true;
    }
    static bool CleanupAllowed(string install, string root, string id) {
        if (Released(root, id)) return true;
        var processes = RuntimeProcesses(install);
        try { return processes.Count == 0; } finally { foreach (var process in processes) process.Dispose(); }
    }
    static void RollbackDelta(string install, string transaction, string root, string id, string version, string edition, List<Dictionary<string, object>> operations, Dictionary<string, string> keys) {
        using (Decision(root, id)) RollbackDeltaLocked(install, transaction, root, id, version, edition, operations, keys);
    }
    static void RollbackDeltaLocked(string install, string transaction, string root, string id, string version, string edition, List<Dictionary<string, object>> operations, Dictionary<string, string> keys) {
        if (Committed(root, id, version, edition)) return;
        State(Path.Combine(transaction, "state.json"), id, install, root, version, edition, "rolling-back"); Mark(root, id, "rollback-started");
        foreach (var operation in operations.AsEnumerable().Reverse()) {
            string path = Text(operation, "path"), target = Under(install, path), previous = Under(transaction, "previous/" + path);
            string oldHash = NullableText(operation, "oldSha256"), nextHash = NullableText(operation, "sha256");
            if (File.Exists(previous)) {
                if (oldHash == null || Hash(previous) != oldHash) throw new Exception("Saved rollback file failed verification.");
                if (File.Exists(target)) {
                    if (nextHash == null || Hash(target) != nextHash) throw new Exception("Rollback target changed unexpectedly.");
                    File.Delete(target);
                }
                Move(previous, target);
            } else if (oldHash == null) {
                if (File.Exists(target)) { if (nextHash == null || Hash(target) != nextHash) throw new Exception("Added file changed during rollback."); File.Delete(target); }
            } else if (!File.Exists(target) || Hash(target) != oldHash) throw new Exception("The original file cannot be recovered.");
        }
        RestoreRegistry(keys, Object(ReadJson(Path.Combine(transaction, "registry.json"))));
        string saved = Path.Combine(transaction, "previous-receipt.ini"), receipt = Path.Combine(install, ReceiptName);
        Plain(saved); Plain(receipt); DurableBytes(receipt, File.ReadAllBytes(saved));
        State(Path.Combine(transaction, "state.json"), id, install, root, version, edition, "rolled-back"); Mark(root, id, "rollback-finished");
    }
    static void CleanupDelta(string transaction, string root, string id) {
        Mark(root, id, "cleanup-started");
        // Keep plan and commit evidence until file cleanup has finished. A future
        // launch resumes cleanup; it never mistakes a partial deletion for rollback.
        RemoveTree(Path.Combine(transaction, "previous")); RemoveTree(Path.Combine(transaction, "candidate"));
        foreach (string path in Directory.GetFileSystemEntries(transaction)) if (Path.GetFileName(path) != "state.json") RemoveTree(path);
        // Keep discoverability last. Even a crash after deleting plan.json can
        // reenter through state.json and the shared commit without rolling back.
        File.Delete(Path.Combine(transaction, "state.json")); Directory.Delete(transaction);
        Mark(root, id, "cleanup-finished");
    }
    static void RemoveTree(string path) {
        if (!Directory.Exists(path) && !File.Exists(path)) return;
        var attributes = File.GetAttributes(path);
        if ((attributes & FileAttributes.ReparsePoint) != 0) {
            if ((attributes & FileAttributes.Directory) != 0) Directory.Delete(path); else File.Delete(path); return;
        }
        if ((attributes & FileAttributes.Directory) == 0) { File.SetAttributes(path, attributes & ~FileAttributes.ReadOnly); File.Delete(path); return; }
        foreach (string child in Directory.GetFileSystemEntries(path)) RemoveTree(child);
        Directory.Delete(path);
    }
    static int Full(string install) {
        string transaction = install + ".worka-setup", owner = Path.Combine(transaction, "owner.ini"); Plain(transaction);
        string id = Ini(owner, "Worka", "RoundId"), root = Absolute(Ini(owner, "Worka", "DataRoot")), version = Ini(owner, "Worka", "Version"), edition = Ini(owner, "Worka", "Edition");
        Plain(root);
        SeparateData(install, root);
        if (!Round(id) || !Same(Ini(owner, "Worka", "Target"), install) || !Regex.IsMatch(version, @"^\d+\.\d+\.\d+$")
            || edition != "external" && edition != "internal" || Same(root, install) || Inside(root, install) || Inside(install, root)) throw new Exception("Invalid full update recovery owner.");
        if (Committed(root, id, version, edition)) {
            if (CleanupAllowed(install, root, id)) CleanupFull(install, transaction, root, id);
            StartRuntime(install, new string[0], root); return 0;
        }
        string marker = Path.Combine(transaction, "candidate-started.json");
        if (File.Exists(marker)) {
            StopCandidate(install, root); RestoreFull(install, transaction, owner, root, id);
            StartRuntime(install, new string[0], root); return 0;
        }
        if (Ini(owner, "Worka", "CandidateReady") != "1") {
            RestoreFull(install, transaction, owner, root, id); StartRuntime(install, new string[0], root); return 0;
        }
        RequireIdle(install);
        try {
            Registration(install, Path.Combine(install, ReceiptName), true);
            Durable(marker, new { format = 1, roundId = id });
            using (var candidate = StartRuntime(install, new string[0], root)) {
                Mark(root, id, "candidate-started"); var timeout = Stopwatch.StartNew();
                while (!Committed(root, id, version, edition)) {
                    if (candidate.HasExited || timeout.ElapsedMilliseconds > 120000) throw new Exception("Candidate startup was not committed."); Thread.Sleep(50);
                }
                if (!WaitForBusinessRelease(candidate, root, id)) return 0;
            }
        } catch {
            if (!Committed(root, id, version, edition)) { StopCandidate(install, root); RestoreFull(install, transaction, owner, root, id); StartRuntime(install, new string[0], root); return 2; }
        }
        CleanupFull(install, transaction, root, id); return 0;
    }
    static void RestoreFull(string install, string transaction, string owner, string root, string id) {
        using (Decision(root, id)) RestoreFullLocked(install, transaction, owner, root, id);
    }
    static void RestoreFullLocked(string install, string transaction, string owner, string root, string id) {
        // The candidate may have committed while an orphaned process was being
        // stopped. Once that receipt exists, neither directory nor data rollback
        // is permitted, including this first-launch recovery branch.
        if (Committed(root, id, Ini(owner, "Worka", "Version"), Ini(owner, "Worka", "Edition"))) return;
        if (Ini(owner, "Worka", "RegistrySaved") != "1") throw new Exception("Full installer registry snapshot is incomplete.");
        SetIni(owner, "Worka", "RollingBack", "1");
        Mark(root, id, "rollback-started");
        string previous = Path.Combine(transaction, "previous"), candidate = Path.Combine(transaction, "candidate"); Plain(previous); Plain(candidate);
        // Directory rename is journaled by the candidate marker. The independently
        // running recovery.exe is outside both directories and survives either move.
        if (Directory.Exists(install) && Ini(Path.Combine(install, ".worka-setup.ini"), "Worka", "Target") == install) Move(install, candidate);
        if (Directory.Exists(previous)) { if (Directory.Exists(install)) throw new Exception("Restore destination is occupied."); Move(previous, install); }
        if (!Directory.Exists(install)) throw new Exception("Previous installation is missing.");
        string key = Ini(owner, "Worka", "InstallKey"), uninstall = Ini(owner, "Worka", "UninstallKey");
        // Owner metadata is constrained to the same GUID namespace as a receipt.
        string receipt = Path.Combine(transaction, "registry-owner.ini");
        // Refill all fields after an interrupted write of this derived helper.
        SetIni(receipt, "Worka", "Format", "1"); SetIni(receipt, "Worka", "Target", install); SetIni(receipt, "Worka", "InstallKey", key);
        SetIni(receipt, "Worka", "UninstallKey", uninstall); SetIni(receipt, "Worka", "Uninstaller", "Uninstall Worka.exe");
        var keys = Registration(install, receipt, false); var snapshot = new Dictionary<string, object>();
        foreach (var group in keys) {
            var values = new Dictionary<string, object>();
            foreach (string name in group.Key == "install" ? InstallValues : UninstallValues) {
                string value;
                if (!TryIni(owner, group.Key, name, out value)) values[name] = null;
                else values[name] = new Dictionary<string, object> { { "kind", name == "NoModify" || name == "NoRepair" || name == "EstimatedSize" ? "DWord" : "String" },
                    { "value", name == "NoModify" || name == "NoRepair" || name == "EstimatedSize" ? (object)Int32.Parse(value) : value } };
            }
            snapshot[group.Key] = values;
        }
        RestoreRegistry(keys, snapshot); SetIni(owner, "Worka", "RolledBack", "1"); Mark(root, id, "rollback-finished");
        // Retire only the failed candidate. Keep metadata until it is fully gone.
        RemoveTree(candidate); File.Delete(Path.Combine(install, ".worka-setup.ini"));
        SetIni(owner, "Worka", "RoundId", "");
    }
    static void CleanupFull(string install, string transaction, string root, string id) {
        // Mirror the already durable shared commit before retiring any old tree.
        // NSIS also asks this helper for the shared receipt on its recovery path.
        SetIni(Path.Combine(transaction, "owner.ini"), "Worka", "Committed", "1");
        Mark(root, id, "cleanup-started");
        RemoveTree(Path.Combine(transaction, "previous")); RemoveTree(Path.Combine(transaction, "candidate"));
        string delta = Path.Combine(install + ".worka-delta", id), deltaState = Path.Combine(delta, "state.json");
        if (File.Exists(deltaState)) {
            var state = Object(ReadJson(deltaState));
            if (Text(state, "roundId") != id || !Same(Text(state, "installDir"), install) || !Same(Text(state, "root"), root)
                || Text(state, "state") != "prepared" && Text(state, "state") != "rolled-back") throw new Exception("Conflicting delta update is still active.");
            RemoveTree(delta);
        }
        // recovery.exe is still running. Keep only its inert file until the next
        // installer reclaims the transaction directory; it contains no user data.
        File.Delete(Path.Combine(install, ".worka-setup.ini"));
        SetIni(Path.Combine(transaction, "owner.ini"), "Worka", "RoundId", "");
        Mark(root, id, "cleanup-finished");
    }
}
