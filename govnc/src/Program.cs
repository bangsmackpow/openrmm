using System;
using System.Collections.Generic;
using System.IO;
using System.Net;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Win32;

namespace GoVnc
{
    internal static class Program
    {
        /// <summary>Registers the per-user govnc:// URL handler so portal buttons can launch GoVNC.</summary>
        internal static void RegisterProtocolHandler(string executablePath)
        {
            try
            {
                using (RegistryKey key = Registry.CurrentUser.CreateSubKey(@"Software\Classes\govnc"))
                {
                    key.SetValue("", "URL:GoVNC Remote Session");
                    key.SetValue("URL Protocol", "");
                    using (RegistryKey command = key.CreateSubKey(@"shell\open\command"))
                    {
                        command.SetValue("", "\"" + executablePath + "\" \"%1\"");
                    }
                }
            }
            catch (Exception)
            {
                // Registration is a convenience; fail silently if policy blocks it.
            }
        }

        /// <summary>
        /// Copies this viewer to a stable per-user location and returns the path
        /// the govnc:// handler should point at. Keeping the handler anchored to
        /// %LOCALAPPDATA%\OpenRMM\GoVNC.exe means downloading and running a newer
        /// viewer always updates the same path instead of leaving Windows pointing
        /// at an older copy in Downloads. If the copy cannot be replaced (for
        /// example the installed copy is still running), the current executable is
        /// used instead so the handler at least points at the version just run.
        /// </summary>
        internal static string InstallStableCopy()
        {
            string current = Application.ExecutablePath;
            try
            {
                if (!string.IsNullOrEmpty(Environment.GetEnvironmentVariable("GOVNC_NO_INSTALL"))) return current;
                string dir = Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                    "OpenRMM");
                string target = Path.Combine(dir, "GoVNC.exe");
                if (string.Equals(Path.GetFullPath(current), Path.GetFullPath(target), StringComparison.OrdinalIgnoreCase))
                {
                    return target;
                }
                Directory.CreateDirectory(dir);
                bool needsCopy = true;
                try
                {
                    if (File.Exists(target))
                    {
                        byte[] existing = File.ReadAllBytes(target);
                        byte[] running = File.ReadAllBytes(current);
                        if (existing.Length == running.Length)
                        {
                            needsCopy = false;
                            for (int i = 0; i < existing.Length; i++)
                            {
                                if (existing[i] != running[i]) { needsCopy = true; break; }
                            }
                        }
                    }
                }
                catch (Exception) { }
                if (needsCopy)
                {
                    File.Copy(current, target, true);
                }
                return target;
            }
            catch (Exception)
            {
                return current;
            }
        }

        /// <summary>Installs the stable copy and points the govnc:// handler at it.</summary>
        internal static void InstallAndRegisterProtocolHandler()
        {
            string target = InstallStableCopy();
            RegisterProtocolHandler(target);
        }

        private static string[] ExpandSessionUri(string[] args)
        {
            if (args == null || args.Length == 0) return args;
            string first = args[0] ?? "";
            if (!first.StartsWith("govnc://", StringComparison.OrdinalIgnoreCase)) return args;
            try
            {
                Uri uri = new Uri(first);
                Dictionary<string, string> query = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
                // Current links put relay/ticket material in the fragment so it is
                // never sent in an HTTP request; keep parsing legacy query links too.
                string raw = (uri.Fragment.TrimStart('#') + "&" + uri.Query.TrimStart('?')).Trim('&');
                foreach (string pair in raw.Split('&'))
                {
                    if (pair.Length == 0) continue;
                    int eq = pair.IndexOf('=');
                    string name = eq >= 0 ? pair.Substring(0, eq) : pair;
                    string value = eq >= 0 ? pair.Substring(eq + 1) : "";
                    query[WebUtility.UrlDecode(name)] = WebUtility.UrlDecode(value);
                }
                string relay;
                if (query.TryGetValue("relay", out relay) && !string.IsNullOrEmpty(relay))
                {
                    return new string[] { "--relay", relay, "--no-reconnect", "--name-from-relay" };
                }
            }
            catch (Exception) { }
            return new string[0];
        }
        internal static string VersionString
        {
            get
            {
                Version version = typeof(Program).Assembly.GetName().Version;
                return version != null ? version.ToString() : "1.1.0.0";
            }
        }

        /// <summary>
        /// Writes to a redirected stdout, or attaches to the parent console when
        /// launched from cmd/PowerShell. Returns false when no console is available
        /// (for example when started from Explorer), so callers can show a dialog.
        /// </summary>
        private static bool TryWriteToConsole(string text)
        {
            try
            {
                if (!Console.IsOutputRedirected)
                {
                    if (!NativeMethods.AttachConsole(NativeMethods.ATTACH_PARENT_PROCESS)) return false;
                }
                Console.WriteLine(text);
                Console.Out.Flush();
                return true;
            }
            catch (Exception)
            {
                return false;
            }
        }

        [STAThread]
        private static int Main(string[] args)
        {
            args = ExpandSessionUri(args);
            if (args.Length > 0 && string.Equals(args[0], "--register-protocol", StringComparison.OrdinalIgnoreCase))
            {
                InstallAndRegisterProtocolHandler();
                return 0;
            }
            // Best-effort per-user registration makes portal "Remote access" buttons
            // able to launch GoVNC directly. Skip when running the protocol handler
            // itself to avoid needless registry writes on every session.
            bool isRelayLaunch = false;
            for (int i = 0; i < args.Length; i++)
            {
                if (args[i] == "--relay") { isRelayLaunch = true; break; }
            }
            if (!isRelayLaunch)
            {
                InstallAndRegisterProtocolHandler();
            }
            CliOptions options = CliOptions.Parse(args);

            if (options.ShowVersion)
            {
                string text = "GoVNC " + VersionString;
                if (!TryWriteToConsole(text))
                {
                    MessageBox.Show(text, "GoVNC", MessageBoxButtons.OK, MessageBoxIcon.Information);
                }
                return 0;
            }

            if (options.ShowHelp)
            {
                if (!TryWriteToConsole(CliOptions.Usage))
                {
                    MessageBox.Show(CliOptions.Usage, "GoVNC", MessageBoxButtons.OK, MessageBoxIcon.Information);
                }
                return 0;
            }

            if (options.ParseError != null)
            {
                string text = options.ParseError + "\r\n\r\n" + CliOptions.Usage;
                if (!TryWriteToConsole(text))
                {
                    MessageBox.Show(text, "GoVNC", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                }
                return 2;
            }

            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            Application.SetUnhandledExceptionMode(UnhandledExceptionMode.CatchException);
            Application.ThreadException += delegate(object sender, ThreadExceptionEventArgs e)
            {
                MessageBox.Show("Unexpected error:\r\n" + e.Exception.Message, "GoVNC", MessageBoxButtons.OK, MessageBoxIcon.Error);
            };

            using (MainForm form = new MainForm(options))
            {
                Application.Run(form);
            }
            return 0;
        }
    }
}
