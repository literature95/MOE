// MOE Agent direct-launch wrapper.
// The real Electron binary is shipped as MOE-Agent-Core.exe and this wrapper is
// installed as MOE Agent.exe. Double-clicking MOE Agent.exe therefore always:
//  - clears ELECTRON_RUN_AS_NODE (inherited from Electron/DSH host processes so
//    the app is not forced to run as plain Node);
//  - stores TEMP/TMP/APPDATA/LOCALAPPDATA/userData inside <app>\data;
//  - starts Chromium with --no-sandbox (needed on hosts where the sandbox fails).
using System;
using System.Diagnostics;
using System.IO;
using System.Text;

class MoeLauncher
{
    [STAThread]
    static int Main(string[] args)
    {
        string appDir = AppDomain.CurrentDomain.BaseDirectory;
        try
        {
            string core = Path.Combine(appDir, "MOE-Agent-Core.exe");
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
            Directory.CreateDirectory(temp);
            Directory.CreateDirectory(roaming);
            Directory.CreateDirectory(local);
            Directory.CreateDirectory(userData);

            ProcessStartInfo psi = new ProcessStartInfo();
            psi.FileName = core;
            psi.WorkingDirectory = appDir;
            psi.UseShellExecute = false;
            psi.CreateNoWindow = true;
            psi.WindowStyle = ProcessWindowStyle.Normal;

            StringBuilder sb = new StringBuilder();
            sb.Append("--no-sandbox --user-data-dir=\"");
            sb.Append(userData);
            sb.Append("\"");
            foreach (string a in args)
            {
                sb.Append(' ');
                sb.Append(QuoteArg(a));
            }
            psi.Arguments = sb.ToString();

            psi.EnvironmentVariables.Remove("ELECTRON_RUN_AS_NODE");
            psi.EnvironmentVariables["TEMP"] = temp;
            psi.EnvironmentVariables["TMP"] = temp;
            psi.EnvironmentVariables["APPDATA"] = roaming;
            psi.EnvironmentVariables["LOCALAPPDATA"] = local;

            Process.Start(psi);
            return 0;
        }
        catch (Exception ex)
        {
            WriteError(appDir, ex.ToString());
            return 1;
        }
    }

    static string QuoteArg(string arg)
    {
        if (arg == null) return "\"\"";
        if (arg.Length > 0 && arg.IndexOfAny(new char[] { ' ', '\t', '"' }) < 0) return arg;
        return "\"" + arg.Replace("\"", "\\\"") + "\"";
    }

    static void WriteError(string appDir, string message)
    {
        try
        {
            File.AppendAllText(
                Path.Combine(appDir, "launcher-error.log"),
                DateTime.Now.ToString("o") + " " + message + Environment.NewLine,
                Encoding.UTF8
            );
        }
        catch
        {
            // best effort only
        }
    }
}
