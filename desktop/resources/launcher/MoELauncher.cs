// MoE direct-launch wrapper.
// The real Electron binary is shipped as MoE-Core.exe and this wrapper is
// installed as MoE.exe. Double-clicking MoE.exe therefore always:
//  - clears ELECTRON_RUN_AS_NODE (inherited from Electron/DSH host processes so
//    the app is not forced to run as plain Node);
//  - stores TEMP/TMP/APPDATA/LOCALAPPDATA/userData inside <app>\data;
//  - tries the Chromium sandbox first; if the host cannot initialize it and the
//    core exits immediately with an error, retries once with --no-sandbox.
using System;
using System.Diagnostics;
using System.IO;
using System.Text;

class MoELauncher
{
    [STAThread]
    static int Main(string[] args)
    {
        string appDir = AppDomain.CurrentDomain.BaseDirectory;
        try
        {
            string core = Path.Combine(appDir, "MoE-Core.exe");
            if (!File.Exists(core))
            {
                WriteError(appDir, "missing core executable: " + core);
                return 1;
            }

            string dataDir = Path.Combine(appDir, "data");
            string temp = Path.Combine(dataDir, "temp");
            string roaming = Path.Combine(dataDir, "roaming");
            string local = Path.Combine(dataDir, "local");
            string userData = Path.Combine(dataDir, "userdata");
            // os.homedir() on Windows reads USERPROFILE: redirect it so all ~/.moe-agent
            // state (server.json, logs, sessions) stays inside this portable package.
            string home = Path.Combine(dataDir, "home");
            Directory.CreateDirectory(temp);
            Directory.CreateDirectory(roaming);
            Directory.CreateDirectory(local);
            Directory.CreateDirectory(userData);
            Directory.CreateDirectory(home);

            // Set variables on this process instead of ProcessStartInfo.EnvironmentVariables:
            // the latter throws when the inherited env has case-only duplicates
            // (e.g. HTTPS_PROXY and https_proxy). Children inherit our sanitized block.
            Environment.SetEnvironmentVariable("ELECTRON_RUN_AS_NODE", null);
            Environment.SetEnvironmentVariable("TEMP", temp);
            Environment.SetEnvironmentVariable("TMP", temp);
            Environment.SetEnvironmentVariable("APPDATA", roaming);
            Environment.SetEnvironmentVariable("LOCALAPPDATA", local);
            Environment.SetEnvironmentVariable("USERPROFILE", home);
            Environment.SetEnvironmentVariable("HOME", home);

            string extra = JoinArgs(args);
            bool forceNoSandbox =
                string.Equals(
                    Environment.GetEnvironmentVariable("MOE_FORCE_NO_SANDBOX"),
                    "1",
                    StringComparison.OrdinalIgnoreCase
                ) || Array.IndexOf(args, "--no-sandbox") >= 0;

            string common = "--user-data-dir=\"" + userData + "\"";
            if (extra.Length > 0) common += " " + extra;

            if (forceNoSandbox)
            {
                int code = LaunchAndWait(core, appDir, temp, roaming, local, "--no-sandbox " + common);
                return code == 0 ? 0 : 1;
            }

            // First try with the Chromium sandbox enabled (secure default).
            int first = LaunchAndWait(core, appDir, temp, roaming, local, common);
            if (first == 0) return 0;

            // Sandbox failed to initialize (typically exits with 0xC0000005 instantly):
            // retry once with --no-sandbox for compatibility.
            WriteLog(dataDir, "sandboxed launch failed (exit " + FormatExit(first) + "), retrying with --no-sandbox");
            int second = LaunchAndWait(core, appDir, temp, roaming, local, "--no-sandbox " + common);
            if (second == 0)
            {
                WriteLog(dataDir, "launched with --no-sandbox fallback");
                return 0;
            }
            WriteError(appDir, "core failed again with --no-sandbox (exit " + FormatExit(second) + ")");
            return 1;
        }
        catch (Exception ex)
        {
            WriteError(appDir, ex.ToString());
            return 1;
        }
    }

    // Returns 0 when the app is running (or exited cleanly), else the non-zero exit code.
    static int LaunchAndWait(
        string core,
        string appDir,
        string temp,
        string roaming,
        string local,
        string arguments
    )
    {
        ProcessStartInfo psi = new ProcessStartInfo();
        psi.FileName = core;
        psi.WorkingDirectory = appDir;
        psi.UseShellExecute = false;
        psi.CreateNoWindow = true;
        psi.WindowStyle = ProcessWindowStyle.Normal;
        psi.Arguments = arguments;

        // Environment is prepared in Main() and inherited by the child.
        Process p = Process.Start(psi);
        if (p == null) return 1;
        // Wait briefly: a sandbox crash exits almost immediately; a healthy app stays alive.
        if (p.WaitForExit(4000))
        {
            if (p.ExitCode == 0) return 0;
            return p.ExitCode;
        }
        return 0;
    }

    static string FormatExit(int code)
    {
        return "0x" + code.ToString("X8");
    }

    static string QuoteArg(string arg)
    {
        if (arg == null) return "\"\"";
        if (arg.Length > 0 && arg.IndexOfAny(new char[] { ' ', '\t', '"' }) < 0) return arg;
        return "\"" + arg.Replace("\"", "\\\"") + "\"";
    }

    static string JoinArgs(string[] args)
    {
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < args.Length; i++)
        {
            if (i > 0) sb.Append(' ');
            sb.Append(QuoteArg(args[i]));
        }
        return sb.ToString();
    }

    static void WriteLog(string dataDir, string message)
    {
        try
        {
            File.AppendAllText(
                Path.Combine(dataDir, "launcher.log"),
                DateTime.Now.ToString("o") + " " + message + Environment.NewLine,
                Encoding.UTF8
            );
        }
        catch
        {
            // best effort only
        }
    }

    static void WriteError(string appDir, string message)
    {
        try
        {
            // appDir is the directory containing the launcher; data dir may not exist yet.
            string dataDir = Path.Combine(appDir, "data");
            if (Directory.Exists(dataDir))
            {
                WriteLog(dataDir, "ERROR " + message);
            }
            else
            {
                File.AppendAllText(
                    Path.Combine(appDir, "launcher-error.log"),
                    DateTime.Now.ToString("o") + " " + message + Environment.NewLine,
                    Encoding.UTF8
                );
            }
        }
        catch
        {
            // best effort only
        }
    }
}
