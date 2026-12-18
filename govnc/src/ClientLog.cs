using System;
using System.IO;
using System.Text;

namespace GoVnc
{
    /// <summary>Small append-only diagnostic log for the GoVNC viewer/operator side.</summary>
    internal static class ClientLog
    {
        private static readonly object Sync = new object();

        public static string LogPath
        {
            get
            {
                string path = Environment.GetEnvironmentVariable("GOVNC_CLIENT_LOG");
                if (string.IsNullOrEmpty(path))
                {
                    path = Path.Combine(Path.GetTempPath(), "OpenRMM-GoVNC.log");
                }
                return path;
            }
        }

        public static void Write(string message)
        {
            try
            {
                lock (Sync)
                {
                    string path = LogPath;
                    FileInfo info = new FileInfo(path);
                    if (info.Exists && info.Length > 512 * 1024)
                    {
                        string old = path + ".old";
                        try { File.Delete(old); } catch (Exception) { }
                        try { File.Move(path, old); } catch (Exception) { }
                    }
                    File.AppendAllText(path, DateTime.UtcNow.ToString("o") + " " + message + Environment.NewLine, Encoding.UTF8);
                }
            }
            catch (Exception)
            {
            }
        }
    }
}
