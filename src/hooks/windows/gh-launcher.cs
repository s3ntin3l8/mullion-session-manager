// Mullion's `gh` entry point on Windows (issue #4680): compiled on the host to
// hooks/bin/gh.exe (src/services/windows-gh-launcher.ts), which PowerShell,
// cmd.exe and a direct process start all run, unlike the extensionless `gh`
// script beside it. No rules here: it hands its arguments to that script
// through Git Bash. They travel in environment variables, not on the command
// line, so MSYS never re-parses, globs or rewrites them.
//
// C# 5: the compiler is the .NET Framework one that ships with Windows.
using System;
using System.Diagnostics;
using System.IO;

static class GhLauncher
{
    static int Main(string[] args)
    {
        string bash = Environment.GetEnvironmentVariable("MULLION_GH_BASH");
        if (string.IsNullOrEmpty(bash) || !File.Exists(bash))
        {
            Console.Error.WriteLine("mullion: no Git Bash for the gh wrapper (MULLION_GH_BASH is not set to a bash.exe)");
            return 127;
        }
        string bin = AppDomain.CurrentDomain.BaseDirectory;
        string entry = Path.GetFullPath(Path.Combine(bin, "..", "windows", "gh-entry.sh")).Replace('\\', '/');

        try
        {
            Environment.SetEnvironmentVariable("MULLION_GH_ARGC", args.Length.ToString());
            for (int i = 0; i < args.Length; i++)
            {
                // The "x" keeps an empty argument: an empty value removes a variable.
                Environment.SetEnvironmentVariable("MULLION_GH_ARG_" + i, "x" + args[i]);
            }
            // A non-interactive bash would source BASH_ENV; the script's `sh` never did.
            Environment.SetEnvironmentVariable("MULLION_GH_BASH_ENV", Environment.GetEnvironmentVariable("BASH_ENV"));
            Environment.SetEnvironmentVariable("BASH_ENV", null);

            ProcessStartInfo start = new ProcessStartInfo(bash, "--noprofile --norc \"" + entry + "\"");
            start.UseShellExecute = false;
            try
            {
                // Ctrl+C reaches the child too; wait for it and pass on its status.
                Console.CancelKeyPress += delegate(object sender, ConsoleCancelEventArgs e) { e.Cancel = true; };
            }
            catch (IOException)
            {
                // No console.
            }
            using (Process child = Process.Start(start))
            {
                child.WaitForExit();
                return child.ExitCode;
            }
        }
        catch (Exception e)
        {
            Console.Error.WriteLine("mullion: cannot run the gh wrapper: " + e.Message +
                " (for a very long text, pass it with --body-file)");
            return 126;
        }
    }
}
