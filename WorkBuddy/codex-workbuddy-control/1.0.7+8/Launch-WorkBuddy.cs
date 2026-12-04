using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Web.Script.Serialization;
using System.Windows.Forms;

internal static class LaunchWorkBuddy
{
    [DllImport("user32.dll")]
    private static extern bool SetForegroundWindow(IntPtr window);

    [DllImport("user32.dll")]
    private static extern bool IsIconic(IntPtr window);

    [DllImport("user32.dll")]
    private static extern bool ShowWindowAsync(IntPtr window, int command);

    private sealed class LaunchState
    {
        public bool? managed { get; set; }
        public int processId { get; set; }
    }

    [STAThread]
    private static int Main(string[] args)
    {
        try
        {
            if (args.Length != 2 || !Path.IsPathRooted(args[0]) ||
                !Path.GetFileName(args[0]).Equals("WorkBuddy.exe", StringComparison.OrdinalIgnoreCase))
            {
                throw new ArgumentException("Reinstall the WorkBuddy Control shortcut.");
            }

            string executable = args[0];
            string node = args[1];
            if (!File.Exists(node))
            {
                throw new FileNotFoundException("The registered Node.js runtime has moved. Run Install.ps1 -ManageShortcuts again.");
            }

            string cli = Path.Combine(AppDomain.CurrentDomain.BaseDirectory,
                "plugins", "codex-workbuddy-control", "skills", "control-workbuddy", "workbuddy-cli.mjs");
            var info = new ProcessStartInfo(node, Quote(cli) + " shortcut " + Quote(executable))
            {
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardOutput = true
            };
            using (Process runner = Process.Start(info))
            {
                string reply = runner.StandardOutput.ReadToEnd();
                runner.WaitForExit();
                if (runner.ExitCode != 0)
                    throw new InvalidOperationException("WorkBuddy Control could not start the local bridge.");

                var state = new JavaScriptSerializer().Deserialize<LaunchState>(reply);
                if (state != null && state.managed == true && state.processId > 0)
                {
                    using (Process existing = Process.GetProcessById(state.processId))
                        TryFocus(existing);
                    return 0;
                }
                if (state == null || state.managed != false)
                    throw new InvalidOperationException("WorkBuddy Control received an invalid startup status.");
            }

            foreach (string name in new[] { "WorkBuddy", "WorkBuddy-app" })
            {
                foreach (Process running in Process.GetProcessesByName(name))
                {
                    using (running)
                    {
                        if (running.MainWindowHandle != IntPtr.Zero &&
                            IsInstalledRuntime(running.MainModule.FileName, executable) && TryFocus(running))
                            return 0;
                    }
                }
            }
            MessageBox.Show("Open WorkBuddy from the tray. After your tasks finish and drafts are saved, exit normally and start it from this shortcut.",
                "WorkBuddy Control", MessageBoxButtons.OK, MessageBoxIcon.Information);
            return 0;
        }
        catch (Exception error)
        {
            MessageBox.Show(error.Message, "WorkBuddy Control", MessageBoxButtons.OK, MessageBoxIcon.Warning);
            return 1;
        }
    }

    private static bool IsInstalledRuntime(string runtime, string launcher)
    {
        if (String.Equals(runtime, launcher, StringComparison.OrdinalIgnoreCase))
            return true;
        if (!String.Equals(Path.GetFileName(runtime), "WorkBuddy-app.exe", StringComparison.OrdinalIgnoreCase))
            return false;
        string versions = Path.Combine(Path.GetDirectoryName(launcher), "versions");
        return String.Equals(Path.GetDirectoryName(Path.GetDirectoryName(runtime)), versions,
            StringComparison.OrdinalIgnoreCase);
    }

    private static bool TryFocus(Process process)
    {
        if (!process.ProcessName.Equals("WorkBuddy", StringComparison.OrdinalIgnoreCase) &&
            !process.ProcessName.Equals("WorkBuddy-app", StringComparison.OrdinalIgnoreCase))
            return false;
        IntPtr window = process.MainWindowHandle;
        if (window == IntPtr.Zero)
            return false;
        if (IsIconic(window))
            ShowWindowAsync(window, 9);
        return SetForegroundWindow(window);
    }

    private static string Quote(string path)
    {
        if (path.IndexOf('"') >= 0 || path.EndsWith("\\", StringComparison.Ordinal))
            throw new ArgumentException("A launcher path is invalid.");
        return "\"" + path + "\"";
    }
}
