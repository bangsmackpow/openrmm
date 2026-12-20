using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Net.Security;
using System.Net.WebSockets;
using System.Runtime.InteropServices;
using System.Security.Authentication;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Security.Principal;
using System.Text;
using System.Threading;
using System.Windows.Forms;
using GoVnc;

namespace GoVnc.Server
{
    /// <summary>
    /// Minimal on-demand RFB 3.8 server for OpenRMM remote sessions. It has no
    /// listening socket: it connects outbound to the OpenRMM RemoteSession relay
    /// over WebSocket, presents a plain BGRX framebuffer in Raw encoding, and
    /// injects mouse/keyboard input plus clipboard text. Intended to be launched
    /// only for an approved short-lived session and killed when the relay closes.
    /// Security type None is used inside the authenticated TLS WebSocket tunnel.
    /// </summary>
    internal static class Program
    {
        [DllImport("advapi32.dll", SetLastError = true)]
        private static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
        [DllImport("advapi32.dll", SetLastError = true)]
        private static extern bool GetTokenInformation(IntPtr token, int infoClass, IntPtr info, int length, out int needed);
        [DllImport("advapi32.dll")]
        private static extern byte GetSidSubAuthorityCount(IntPtr sid);
        [DllImport("advapi32.dll")]
        private static extern IntPtr GetSidSubAuthority(IntPtr sid, uint subAuthority);
        [DllImport("kernel32.dll")]
        private static extern IntPtr GetCurrentProcess();
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool CloseHandle(IntPtr handle);

        private static string IntegrityLabel()
        {
            IntPtr token = IntPtr.Zero;
            try
            {
                if (!OpenProcessToken(GetCurrentProcess(), 0x0008, out token))
                {
                    return "?err=" + Marshal.GetLastWin32Error();
                }
                IntPtr buffer = Marshal.AllocHGlobal(256);
                try
                {
                    int needed;
                    if (!GetTokenInformation(token, 25, buffer, 256, out needed))
                    {
                        return "?err=" + Marshal.GetLastWin32Error();
                    }
                    IntPtr sid = Marshal.ReadIntPtr(buffer);
                    byte count = GetSidSubAuthorityCount(sid);
                    if (count == 0) return "?";
                    int rid = Marshal.ReadInt32(GetSidSubAuthority(sid, (uint)(count - 1)));
                    switch (rid)
                    {
                        case 0x4000: return "System";
                        case 0x3000: return "High";
                        case 0x2000: return "Medium";
                        case 0x1000: return "Low";
                        default: return "0x" + rid.ToString("x");
                    }
                }
                finally
                {
                    Marshal.FreeHGlobal(buffer);
                }
            }
            catch (Exception ex)
            {
                return "err:" + ex.Message;
            }
            finally
            {
                if (token != IntPtr.Zero) CloseHandle(token);
            }
        }

        [STAThread]
        private static int Main(string[] args)
        {
            string logPath = Environment.GetEnvironmentVariable("GOVNC_LOG");
            if (string.IsNullOrEmpty(logPath))
            {
                logPath = Path.Combine(Path.GetTempPath(), "OpenRMM-goVNC.log");
            }
            Log.Path = logPath;
            try
            {
                string relayUrl = Environment.GetEnvironmentVariable("GOVNC_RELAY_URL");
                try
                {
                    WindowsIdentity identity = WindowsIdentity.GetCurrent();
                    Log.Write("GoVNC server starting: pid=" + Process.GetCurrentProcess().Id +
                              " user=" + identity.Name +
                              " admin=" + new WindowsPrincipal(identity).IsInRole(WindowsBuiltInRole.Administrator) +
                              " integrity=" + IntegrityLabel() +
                              " version=" + typeof(Program).Assembly.GetName().Version);
                }
                catch (Exception ex)
                {
                    Log.Write("identity diagnostics failed: " + ex.Message);
                }
                string relayAuth = Environment.GetEnvironmentVariable("GOVNC_RELAY_AUTH") ?? "";
                if (string.IsNullOrEmpty(relayUrl))
                {
                    Log.Write("GOVNC_RELAY_URL is required");
                    return 2;
                }
                int maxSeconds = 1800;
                int.TryParse(Environment.GetEnvironmentVariable("GOVNC_MAX_SECONDS") ?? "", out maxSeconds);
                if (maxSeconds <= 0 || maxSeconds > 3600) maxSeconds = 1800;

                NativeInput.Initialize();

                // Capture preflight runs on a dedicated worker thread before any
                // WebSocket/UI work, and before the relay session is opened. If the
                // endpoint has no capturable desktop the agent receives a concrete
                // failure instead of a viewer that connects to a dead session.
                ScreenCapture capture = new ScreenCapture();
                ScreenCapture.InitialCapture initial;
                try
                {
                    initial = capture.Initialize();
                }
                catch (Exception ex)
                {
                    Log.Write("fatal: " + ex.Message);
                    return 1;
                }
                Log.Write("capture preflight ok: " + initial.Bounds.Width + "x" + initial.Bounds.Height +
                          " at " + initial.Bounds.Left + "," + initial.Bounds.Top + " | " + initial.Diagnostics);

                // Generate a fresh TLS certificate before connecting to the relay
                // so the gateway relay only sees ciphertext inside this session's
                // outer WebSocket TLS. The fingerprint is handed to the agent for
                // the portal's viewer pin (VeNCrypt X509None = TLS only).
                X509Certificate2 tlsCertificate;
                string tlsFingerprint;
                try
                {
                    tlsCertificate = CreateEphemeralTlsCertificate(out tlsFingerprint);
                }
                catch (Exception ex)
                {
                    Log.Write("fatal: could not create session TLS certificate: " + ex.Message);
                    return 1;
                }
                Log.Write("tls-fingerprint=" + tlsFingerprint);
                string fingerprintFile = Environment.GetEnvironmentVariable("GOVNC_TLS_FINGERPRINT_FILE");
                if (!string.IsNullOrEmpty(fingerprintFile))
                {
                    try
                    {
                        string dir = Path.GetDirectoryName(fingerprintFile);
                        if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
                        string tempFile = fingerprintFile + ".tmp";
                        File.WriteAllText(tempFile, tlsFingerprint);
                        if (File.Exists(fingerprintFile)) File.Delete(fingerprintFile);
                        File.Move(tempFile, fingerprintFile);
                    }
                    catch (Exception ex)
                    {
                        Log.Write("fatal: could not write TLS fingerprint file: " + ex.Message);
                        return 1;
                    }
                }

                WebSocketStream stream = WebSocketStream.Connect(relayUrl, relayAuth, 15000);
                Log.Write("connected to relay");
                try
                {
                    RfbServer server = new RfbServer(stream, maxSeconds, capture, initial.Bounds, initial.Frame, tlsCertificate);
                    server.Run();
                }
                finally
                {
                    try { stream.Dispose(); } catch (Exception) { }
                    try { tlsCertificate.Dispose(); } catch (Exception) { }
                    capture.Dispose();
                }
                Log.Write("session ended");
                return 0;
            }
            catch (Exception ex)
            {
                Log.Write("fatal: " + ex.Message + " | " + DesktopSwitcher.Describe());
                Log.Write("fatal-stack: " + ex);
                return 1;
            }
        }

        private static X509Certificate2 CreateEphemeralTlsCertificate(out string fingerprint)
        {
            using (RSA rsa = RSA.Create(2048))
            {
                CertificateRequest request = new CertificateRequest(
                    "CN=OpenRMM Remote Session", rsa, HashAlgorithmName.SHA256, RSASignaturePadding.Pkcs1);
                request.CertificateExtensions.Add(new X509BasicConstraintsExtension(false, false, 0, false));
                request.CertificateExtensions.Add(new X509KeyUsageExtension(
                    X509KeyUsageFlags.DigitalSignature | X509KeyUsageFlags.KeyEncipherment, false));
                request.CertificateExtensions.Add(new X509EnhancedKeyUsageExtension(
                    new OidCollection { new Oid("1.3.6.1.5.5.7.3.1") }, false));
                using (X509Certificate2 generated = request.CreateSelfSigned(
                    DateTimeOffset.UtcNow.AddMinutes(-5), DateTimeOffset.UtcNow.AddHours(12)))
                {
                    string password = Guid.NewGuid().ToString("N");
                    byte[] pfx = generated.Export(X509ContentType.Pfx, password);
                    X509Certificate2 loaded = new X509Certificate2(pfx, password, X509KeyStorageFlags.Exportable);
                    using (SHA256 sha = SHA256.Create())
                    {
                        byte[] hash = sha.ComputeHash(loaded.RawData);
                        StringBuilder builder = new StringBuilder(hash.Length * 2);
                        for (int i = 0; i < hash.Length; i++) builder.Append(hash[i].ToString("x2"));
                        fingerprint = builder.ToString();
                    }
                    return loaded;
                }
            }
        }
    }

    internal sealed class ScreenCaptureException : Exception
    {
        public ScreenCaptureException(string message) : base(message) { }
        public ScreenCaptureException(string message, Exception inner) : base(message, inner) { }
    }

    /// <summary>
    /// Owns a dedicated MTA capture thread with no windows or COM state so
    /// SetThreadDesktop can follow the active input desktop (Default/Winlogon)
    /// reliably. Capture uses direct GDI BitBlt with CAPTUREBLT, falling back to
    /// Graphics.CopyFromScreen when needed.
    /// </summary>
    internal sealed class ScreenCapture : IDisposable
    {
        public sealed class InitialCapture
        {
            public Rectangle Bounds;
            public byte[] Frame;
            public string Diagnostics;
        }

        private const int SM_XVIRTUALSCREEN = 76;
        private const int SM_YVIRTUALSCREEN = 77;
        private const int SM_CXVIRTUALSCREEN = 78;
        private const int SM_CYVIRTUALSCREEN = 79;
        private const uint SRCCOPY = 0x00CC0020;
        private const uint CAPTUREBLT = 0x40000000;

        [DllImport("user32.dll")]
        private static extern IntPtr GetDC(IntPtr hwnd);
        [DllImport("user32.dll")]
        private static extern int ReleaseDC(IntPtr hwnd, IntPtr hdc);
        [DllImport("gdi32.dll", SetLastError = true)]
        private static extern bool BitBlt(IntPtr hdcDest, int xDest, int yDest, int width, int height,
                                          IntPtr hdcSrc, int xSrc, int ySrc, uint rop);
        [DllImport("user32.dll")]
        private static extern int GetSystemMetrics(int index);

        private sealed class WorkItem
        {
            public Func<object> Func;
            public object Result;
            public Exception Error;
            public ManualResetEvent Done = new ManualResetEvent(false);
        }

        private readonly Thread thread;
        private readonly ConcurrentQueue<WorkItem> queue = new ConcurrentQueue<WorkItem>();
        private readonly AutoResetEvent wake = new AutoResetEvent(false);
        private volatile bool stopping;

        // Worker-thread-only state.
        private Rectangle bounds;
        private Bitmap bitmap;
        private Graphics graphics;
        private int width;
        private int height;
        private int left;
        private int top;
        private DateTime lastFailureLog;
        private DateTime lastCursorPoll;
        private volatile CursorSnapshot currentCursor;

        public CursorSnapshot CurrentCursor
        {
            get { return currentCursor; }
        }

        public ScreenCapture()
        {
            thread = new Thread(WorkerLoop);
            thread.IsBackground = true;
            thread.Name = "GoVNCCapture";
            thread.SetApartmentState(ApartmentState.MTA);
            thread.Start();
        }

        public InitialCapture Initialize()
        {
            return Invoke(delegate
            {
                DesktopSwitcher.EnsureActiveDesktop(true);
                int x = GetSystemMetrics(SM_XVIRTUALSCREEN);
                int y = GetSystemMetrics(SM_YVIRTUALSCREEN);
                int w = GetSystemMetrics(SM_CXVIRTUALSCREEN);
                int h = GetSystemMetrics(SM_CYVIRTUALSCREEN);
                if (w <= 0 || h <= 0 || w > 8192 || h > 8192)
                {
                    throw new ScreenCaptureException("Unsupported virtual screen metrics " + w + "x" + h +
                                                     " at " + x + "," + y + " (open input desktop=" +
                                                     DesktopSwitcher.DescribeInputDesktop() + ")");
                }
                left = x;
                top = y;
                width = w;
                height = h;
                bounds = new Rectangle(x, y, w, h);
                bitmap = new Bitmap(w, h, PixelFormat.Format32bppRgb);
                graphics = Graphics.FromImage(bitmap);
                byte[] frame = new byte[w * h * 4];
                CaptureWorker(frame, true);
                InitialCapture result = new InitialCapture();
                result.Bounds = bounds;
                result.Frame = frame;
                result.Diagnostics = DesktopSwitcher.Describe();
                return result;
            });
        }

        public void CaptureFrame(byte[] destination)
        {
            Invoke<object>(delegate
            {
                if (bitmap == null) throw new ScreenCaptureException("Capture worker is not initialized.");
                if (destination == null || destination.Length < width * height * 4)
                {
                    throw new ScreenCaptureException("Capture destination buffer is too small.");
                }
                try
                {
                    CaptureWorker(destination, false);
                    return null;
                }
                catch (Exception ex)
                {
                    if (lastFailureLog == DateTime.MinValue || (DateTime.UtcNow - lastFailureLog).TotalSeconds > 2)
                    {
                        lastFailureLog = DateTime.UtcNow;
                        Log.Write("capture failed: " + ex.Message + " | " + DesktopSwitcher.Describe());
                    }
                    throw new ScreenCaptureException(ex.Message, ex);
                }
            });
        }

        private void CaptureWorker(byte[] destination, bool forceCursor)
        {
            DesktopSwitcher.EnsureActiveDesktop();
            string gdiError = null;
            bool captured = false;
            IntPtr screenDc = GetDC(IntPtr.Zero);
            if (screenDc == IntPtr.Zero)
            {
                gdiError = "GetDC(NULL) failed: Win32 " + Marshal.GetLastWin32Error();
            }
            else
            {
                try
                {
                    IntPtr destDc = graphics.GetHdc();
                    try
                    {
                        if (BitBlt(destDc, 0, 0, width, height, screenDc, left, top, SRCCOPY | CAPTUREBLT))
                        {
                            captured = true;
                        }
                        else
                        {
                            gdiError = "BitBlt failed: Win32 " + Marshal.GetLastWin32Error();
                        }
                    }
                    finally
                    {
                        graphics.ReleaseHdc(destDc);
                    }
                }
                catch (Exception ex)
                {
                    gdiError = "BitBlt threw " + ex.GetType().Name + ": " + ex.Message;
                }
                finally
                {
                    ReleaseDC(IntPtr.Zero, screenDc);
                }
            }

            if (!captured)
            {
                try
                {
                    graphics.CopyFromScreen(left, top, 0, 0, new Size(width, height), CopyPixelOperation.SourceCopy);
                }
                catch (Exception ex)
                {
                    throw new ScreenCaptureException(
                        (gdiError ?? "GDI capture failed") + "; CopyFromScreen failed: " +
                        ex.GetType().Name + ": " + ex.Message + " | " + DesktopSwitcher.Describe());
                }
            }

            BitmapData data = bitmap.LockBits(new Rectangle(0, 0, width, height), ImageLockMode.ReadOnly, PixelFormat.Format32bppRgb);
            try
            {
                int rowBytes = width * 4;
                if (data.Stride == rowBytes)
                {
                    Marshal.Copy(data.Scan0, destination, 0, rowBytes * height);
                }
                else
                {
                    for (int row = 0; row < height; row++)
                    {
                        IntPtr rowPtr = new IntPtr(data.Scan0.ToInt64() + (long)row * data.Stride);
                        Marshal.Copy(rowPtr, destination, row * rowBytes, rowBytes);
                    }
                }
            }
            finally
            {
                bitmap.UnlockBits(data);
            }
            UpdateCursor(forceCursor);
        }

        private void UpdateCursor(bool force)
        {
            DateTime now = DateTime.UtcNow;
            if (!force && (now - lastCursorPoll).TotalMilliseconds < 80) return;
            lastCursorPoll = now;
            try
            {
                int previousKey = currentCursor != null ? currentCursor.Key : int.MinValue;
                int key;
                CursorSnapshot snapshot;
                if (CursorCapture.TryCapture(previousKey, out key, out snapshot))
                {
                    currentCursor = snapshot;
                }
            }
            catch (Exception ex)
            {
                if (lastFailureLog == DateTime.MinValue || (DateTime.UtcNow - lastFailureLog).TotalSeconds > 5)
                {
                    lastFailureLog = DateTime.UtcNow;
                    Log.Write("cursor capture failed: " + ex.Message);
                }
            }
        }

        private T Invoke<T>(Func<T> func)
        {
            if (Thread.CurrentThread == thread) return func();
            WorkItem item = new WorkItem();
            item.Func = delegate { return (object)func(); };
            queue.Enqueue(item);
            wake.Set();
            item.Done.WaitOne();
            try
            {
                if (item.Error != null)
                {
                    if (item.Error is ScreenCaptureException) throw item.Error;
                    throw new ScreenCaptureException(item.Error.Message, item.Error);
                }
                return (T)item.Result;
            }
            finally
            {
                item.Done.Close();
            }
        }

        private void WorkerLoop()
        {
            while (!stopping)
            {
                wake.WaitOne(500);
                WorkItem item;
                while (queue.TryDequeue(out item))
                {
                    try
                    {
                        item.Result = item.Func();
                    }
                    catch (Exception ex)
                    {
                        item.Error = ex;
                    }
                    finally
                    {
                        item.Done.Set();
                    }
                }
            }
        }

        public void Dispose()
        {
            if (Thread.CurrentThread != thread && !stopping)
            {
                try
                {
                    Invoke<object>(delegate
                    {
                        if (graphics != null) { graphics.Dispose(); graphics = null; }
                        if (bitmap != null) { bitmap.Dispose(); bitmap = null; }
                        return null;
                    });
                }
                catch (Exception) { }
            }
            stopping = true;
            wake.Set();
            if (Thread.CurrentThread != thread)
            {
                try { thread.Join(2000); } catch (Exception) { }
            }
        }
    }

    internal static class Log
    {
        public static string Path = "";
        private static readonly object Sync = new object();
        public static void Write(string message)
        {
            try
            {
                lock (Sync)
                {
                    if (string.IsNullOrEmpty(Path)) return;
                    File.AppendAllText(Path, DateTime.UtcNow.ToString("o") + " " + message + Environment.NewLine);
                }
            }
            catch (Exception) { }
        }
    }

    internal sealed class RfbServer
    {
        private const int TileSize = 64;
        private const int EncodingRaw = 0;
        private const int EncodingZrle = 16;
        private const int EncodingCursor = -239;
        private const int EncodingClipboardUtf8 = -31001;
        private const int MaxClipboardBytes = 1024 * 1024;
        private Stream stream;
        private readonly X509Certificate2 tlsCertificate;
        private readonly ScreenCapture capture;
        private readonly int maxSeconds;
        private readonly DateTime expiresAt;
        private readonly object requestLock = new object();
        private readonly ConcurrentQueue<string> clientClipboard = new ConcurrentQueue<string>();
        private readonly object writeLock = new object();
        private readonly AutoResetEvent requestEvent = new AutoResetEvent(false);
        private readonly Stopwatch statsClock = Stopwatch.StartNew();

        private int width;
        private int height;
        private int left;
        private int top;
        private int protocolMinor = 8;
        private byte[] lastFrame;
        private byte[] captureBuffer;
        private volatile int selectedEncoding = EncodingRaw;
        private bool utf8AckSent;
        private ZlibDeflateStreamEncoder zrleStream;
        private readonly ZrleEncoder zrleEncoder = new ZrleEncoder();
        private readonly MemoryStream frameOutput = new MemoryStream(128 * 1024);
        private readonly List<Rectangle> changedTiles = new List<Rectangle>(512);
        private volatile bool clientSupportsCursor;
        private volatile bool clientSupportsUtf8Clipboard;
        private volatile bool encodingsParsed;
        private int lastCursorSentKey = int.MinValue;
        private long bytesWritten;
        private long bytesIn;
        private long updateCount;
        private bool requestPending;
        private bool requestFull;
        private int requestX;
        private int requestY;
        private int requestWidth;
        private int requestHeight;
        private volatile bool stop;
        private DateTime lastCaptureLog;
        private DateTime lastClipboardLog;

        public RfbServer(Stream stream, int maxSeconds, ScreenCapture capture, Rectangle bounds, byte[] initialFrame, X509Certificate2 tlsCertificate)
        {
            this.stream = stream;
            this.tlsCertificate = tlsCertificate;
            this.capture = capture;
            this.maxSeconds = maxSeconds;
            this.expiresAt = DateTime.UtcNow.AddSeconds(maxSeconds);
            left = bounds.Left;
            top = bounds.Top;
            width = bounds.Width;
            height = bounds.Height;
            lastFrame = initialFrame;
            captureBuffer = new byte[width * height * 4];
        }

        public void Run()
        {
            // Capture preflight already ran on the dedicated worker thread before
            // the relay connected, so the first frame is ready for the handshake.
            // --- RFB 3.8 handshake (on main thread) ---
            Write(Encoding.ASCII.GetBytes("RFB 003.008\n"));
            byte[] version = ReadExact(12);
            string versionText = Encoding.ASCII.GetString(version);
            if (!versionText.StartsWith("RFB 003.", StringComparison.Ordinal))
            {
                throw new InvalidOperationException("Unsupported RFB version: " + versionText.Trim());
            }
            int minor = 8;
            int.TryParse(versionText.Substring(8, 3), out minor);
            protocolMinor = minor;

            if (minor >= 8 && tlsCertificate != null)
            {
                // Offer ONLY VeNCrypt (19) with X509None (260). The inner TLS
                // handshake gives the viewer end-to-end encryption and certificate
                // pinning; the authenticated WebSocket relay only sees ciphertext.
                Write(new byte[] { 1, 19 });
                byte[] chosen = ReadExact(1);
                if (chosen[0] != 19) throw new InvalidOperationException("Client did not select security type VeNCrypt.");
                // VeNCrypt 0.2 version negotiation.
                Write(new byte[] { 0, 2 });
                byte[] clientVersion = ReadExact(2);
                if (clientVersion[0] != 0 || clientVersion[1] < 2)
                    throw new InvalidOperationException("Client rejected VeNCrypt 0.2.");
                Write(new byte[] { 0 }); // version accepted
                Write(new byte[] { 1 }); // one subtype
                byte[] subtype = new byte[4];
                WriteU32(subtype, 0, 260); // X509None: TLS only, no VNC password
                Write(subtype);
                byte[] selectedSubtype = ReadExact(4);
                uint selected = ((uint)selectedSubtype[0] << 24) | ((uint)selectedSubtype[1] << 16) |
                                ((uint)selectedSubtype[2] << 8) | selectedSubtype[3];
                if (selected != 260) throw new InvalidOperationException("Client selected unsupported VeNCrypt subtype " + selected + ".");
                Write(new byte[] { 1 }); // TLS upgrade accepted
                SslStream ssl = new SslStream(stream, false);
                ssl.AuthenticateAsServer(tlsCertificate, false, SslProtocols.Tls12, false);
                stream = ssl;
                // RFB 3.8 SecurityResult = OK after the TLS handshake.
                Write(new byte[] { 0, 0, 0, 0 });
            }
            else if (minor >= 7)
            {
                throw new InvalidOperationException("RFB 3.7 clients are not supported; GoVNC requires RFB 3.8 with VeNCrypt TLS.");
            }
            else
            {
                throw new InvalidOperationException("Unsupported RFB version: " + versionText.Trim());
            }

            ReadExact(1); // ClientInit shared flag

            // ServerInit: 20-byte framebuffer header (w, h, 16-byte pixel format) + name
            byte[] init = new byte[20];
            WriteU16(init, 0, (ushort)width);
            WriteU16(init, 2, (ushort)height);
            init[4] = 32; // bits per pixel
            init[5] = 24; // depth
            init[6] = 0;  // big endian
            init[7] = 1;  // true colour
            WriteU16(init, 8, 255);  // red max
            WriteU16(init, 10, 255); // green max
            WriteU16(init, 12, 255); // blue max
            init[14] = 16; // red shift
            init[15] = 8;  // green shift
            init[16] = 0;  // blue shift
            // bytes 17-19 padding
            Write(init);
            string name = "OpenRMM Remote (" + Environment.MachineName + ")";
            byte[] nameBytes = Encoding.ASCII.GetBytes(name);
            byte[] length = new byte[4];
            WriteU32(length, 0, (uint)nameBytes.Length);
            Write(length);
            Write(nameBytes);

            try
            {
                Thread reader = new Thread(ReadLoop);
                reader.IsBackground = true;
                reader.Name = "RfbServerReader";
                reader.Start();

                if (minor >= 7)
                {
                    // Clipboard lives on its own STA thread pinned to the Default
                    // desktop. The capture thread switches desktops (Default /
                    // Winlogon), and SetThreadDesktop fails on a thread that has
                    // already created windows (Clipboard/WinForms does that).
                    Thread clipboard = new Thread(ClipboardLoop);
                    clipboard.IsBackground = true;
                    clipboard.Name = "RfbServerClipboard";
                    clipboard.SetApartmentState(ApartmentState.STA);
                    clipboard.Start();
                }

                UpdateLoop();
            }
            finally
            {
                stop = true;
            }
        }

        private void UpdateLoop()
        {
            try
            {
                while (!stop)
                {
                    if (DateTime.UtcNow >= expiresAt)
                    {
                        Log.Write("session reached max duration");
                        break;
                    }
                    MaybeSendCursor();

                    bool pending, full;
                    int rx, ry, rw, rh;
                    lock (requestLock)
                    {
                        pending = requestPending;
                        full = requestFull;
                        rx = requestX;
                        ry = requestY;
                        rw = requestWidth;
                        rh = requestHeight;
                    }
                    if (!pending)
                    {
                        requestEvent.WaitOne(25);
                        continue;
                    }
                    if (!TryCaptureScreen())
                    {
                        Thread.Sleep(30);
                        continue;
                    }
                    bool sent = false;
                    if (full)
                    {
                        List<Rectangle> fullRects = new List<Rectangle>(1);
                        fullRects.Add(new Rectangle(0, 0, width, height));
                        SendFramebufferUpdate(captureBuffer, fullRects);
                        Buffer.BlockCopy(captureBuffer, 0, lastFrame, 0, lastFrame.Length);
                        lock (requestLock) { requestPending = false; requestFull = false; }
                        sent = true;
                    }
                    else
                    {
                        List<Rectangle> tiles = FindChangedTiles(captureBuffer, rx, ry, rw, rh, changedTiles);
                        if (tiles.Count > 0)
                        {
                            SendFramebufferUpdate(captureBuffer, tiles);
                            for (int i = 0; i < tiles.Count; i++) CopyRectToLastFrame(captureBuffer, tiles[i]);
                            lock (requestLock) { requestPending = false; }
                            sent = true;
                        }
                    }
                    if (sent) updateCount++;
                    Thread.Sleep(sent ? 8 : 20);
                }
            }
            finally
            {
                stop = true;
                try { stream.Dispose(); } catch (Exception) { }
                Log.Write("session stats: duration=" + statsClock.Elapsed.TotalSeconds.ToString("F1") +
                          "s updates=" + updateCount + " bytesOut=" + Interlocked.Read(ref bytesWritten) +
                          " bytesIn=" + Interlocked.Read(ref bytesIn) + " encoding=" + EncodingName(selectedEncoding) +
                          " clipboardUtf8=" + clientSupportsUtf8Clipboard);
            }
        }

        private static string EncodingName(int encoding)
        {
            return encoding == EncodingZrle ? "ZRLE" : "Raw";
        }

        private void MaybeSendCursor()
        {
            if (!clientSupportsCursor) return;
            CursorSnapshot cursor = capture.CurrentCursor;
            if (cursor == null || cursor.Key == lastCursorSentKey) return;
            lock (writeLock)
            {
                if (cursor.Key == lastCursorSentKey) return;
                lastCursorSentKey = cursor.Key;
                using (MemoryStream output = new MemoryStream())
                {
                    byte[] updateHeader = new byte[4];
                    WriteU16(updateHeader, 2, 1);
                    output.Write(updateHeader, 0, 4);
                    byte[] rectHeader = new byte[12];
                    WriteU16(rectHeader, 0, (ushort)cursor.HotspotX);
                    WriteU16(rectHeader, 2, (ushort)cursor.HotspotY);
                    WriteU16(rectHeader, 4, (ushort)cursor.Width);
                    WriteU16(rectHeader, 6, (ushort)cursor.Height);
                    WriteU32(rectHeader, 8, unchecked((uint)EncodingCursor));
                    output.Write(rectHeader, 0, 12);
                    if (cursor.Width > 0 && cursor.Height > 0 && cursor.Pixels != null && cursor.Mask != null)
                    {
                        output.Write(cursor.Pixels, 0, cursor.Pixels.Length);
                        output.Write(cursor.Mask, 0, cursor.Mask.Length);
                    }
                    Write(output.ToArray());
                }
            }
        }

        private void ClipboardLoop()
        {
            DesktopSwitcher.AttachThreadToDefault();
            string lastClipboard = null;
            uint lastSequence = 0;
            try
            {
                if (!DesktopSwitcher.IsInputDesktopSecure())
                {
                    lastClipboard = Clipboard.GetText();
                    lastSequence = GetClipboardSequenceNumber();
                }
            }
            catch (Exception) { }
            while (!stop)
            {
                try
                {
                    // Clipboard is disabled while the Winlogon/UAC secure desktop
                    // is active so lock-screen credentials can never enter sync.
                    if (DesktopSwitcher.IsInputDesktopSecure())
                    {
                        string ignored;
                        while (clientClipboard.TryDequeue(out ignored)) { }
                        lastClipboard = null;
                        lastSequence = 0;
                    }
                    else
                    {
                        if (protocolMinor >= 7 && !encodingsParsed)
                        {
                            Thread.Sleep(50);
                            continue;
                        }
                        string incoming;
                        while (clientClipboard.TryPeek(out incoming))
                        {
                            if (string.IsNullOrEmpty(incoming))
                            {
                                string ignored;
                                clientClipboard.TryDequeue(out ignored);
                                continue;
                            }
                            try
                            {
                                Clipboard.SetDataObject(incoming, true, 3, 30);
                                lastClipboard = incoming;
                                lastSequence = GetClipboardSequenceNumber();
                                string removed;
                                clientClipboard.TryDequeue(out removed);
                            }
                            catch (Exception ex)
                            {
                                // Another process (e.g. a clipboard reader) may hold the
                                // clipboard briefly; keep the queued text and retry.
                                LogClipboardError("clipboard set failed: " + ex.Message);
                                break;
                            }
                        }
                        uint sequence = GetClipboardSequenceNumber();
                        if (sequence != lastSequence)
                        {
                            // Read before advancing lastSequence so clipboard
                            // contention with another process keeps this change
                            // pending for the next pass instead of dropping it.
                            string current = Clipboard.ContainsText() ? Clipboard.GetText() : null;
                            lastSequence = sequence;
                            if (!string.IsNullOrEmpty(current) && current != lastClipboard)
                            {
                                if (SendClipboardText(current))
                                {
                                    lastClipboard = current;
                                }
                            }
                            else if (string.IsNullOrEmpty(current))
                            {
                                lastClipboard = null;
                            }
                        }
                    }
                }
                catch (Exception ex)
                {
                    LogClipboardError("clipboard sync failed: " + ex.Message);
                }
                Thread.Sleep(100);
            }
        }

        private void LogClipboardError(string message)
        {
            if (lastClipboardLog == DateTime.MinValue || (DateTime.UtcNow - lastClipboardLog).TotalSeconds > 5)
            {
                lastClipboardLog = DateTime.UtcNow;
                Log.Write(message);
            }
        }

        private bool SendClipboardText(string text)
        {
            bool utf8 = clientSupportsUtf8Clipboard;
            Encoding encoding = utf8 ? Encoding.UTF8 : Encoding.GetEncoding("ISO-8859-1");
            byte[] bytes = encoding.GetBytes(text);
            if (bytes.Length > MaxClipboardBytes)
            {
                text = TrimTextToByteLimit(text, encoding, MaxClipboardBytes);
                bytes = encoding.GetBytes(text);
            }
            if (bytes.Length == 0) return false;
            byte[] header = new byte[8];
            header[0] = 3; // ServerCutText
            WriteU32(header, 4, (uint)bytes.Length);
            lock (writeLock)
            {
                Write(header);
                Write(bytes);
            }
            return true;
        }

        private static string TrimTextToByteLimit(string text, Encoding encoding, int maxBytes)
        {
            int length = text.Length;
            while (length > 0)
            {
                string candidate = text.Substring(0, length);
                int byteCount = encoding.GetByteCount(candidate);
                if (byteCount <= maxBytes) return candidate;
                int excess = byteCount - maxBytes;
                int step = Math.Max(1, (excess + 3) / 4);
                if (step > length) step = length;
                length -= step;
            }
            return "";
        }

        private void SendUtf8ClipboardAck()
        {
            byte[] ack = new byte[16];
            ack[0] = 0; // FramebufferUpdate
            WriteU16(ack, 2, 1); // one pseudo-rectangle
            WriteU32(ack, 12, unchecked((uint)EncodingClipboardUtf8));
            Write(ack);
        }

        private void ReadLoop()
        {
            try
            {
                while (!stop)
                {
                    int type = ReadByte();
                    if (type < 0) break;
                    switch (type)
                    {
                        case 0: // SetPixelFormat
                            ReadExact(19);
                            break;
                        case 2: // SetEncodings
                            {
                                ReadExact(1);
                                byte[] countBytes = ReadExact(2);
                                int count = (countBytes[0] << 8) | countBytes[1];
                                if (count < 0 || count > 4096) throw new IOException("Client sent too many encodings.");
                                byte[] encodingBytes = count > 0 ? ReadExact(count * 4) : new byte[0];
                                bool zrle = false;
                                bool cursor = false;
                                bool utf8 = false;
                                for (int i = 0; i < count; i++)
                                {
                                    int encoding = (encodingBytes[i * 4] << 24) | (encodingBytes[i * 4 + 1] << 16) |
                                                   (encodingBytes[i * 4 + 2] << 8) | encodingBytes[i * 4 + 3];
                                    if (encoding == EncodingZrle) zrle = true;
                                    else if (encoding == EncodingCursor) cursor = true;
                                    else if (encoding == EncodingClipboardUtf8) utf8 = true;
                                }
                                bool sendAck = false;
                                lock (requestLock)
                                {
                                    selectedEncoding = zrle ? EncodingZrle : EncodingRaw;
                                    clientSupportsCursor = cursor;
                                    if (utf8)
                                    {
                                        clientSupportsUtf8Clipboard = true;
                                        if (!utf8AckSent)
                                        {
                                            utf8AckSent = true;
                                            sendAck = true;
                                        }
                                    }
                                }
                                if (sendAck)
                                {
                                    lock (writeLock)
                                    {
                                        SendUtf8ClipboardAck();
                                    }
                                }
                                lock (requestLock)
                                {
                                    encodingsParsed = true;
                                }
                            }
                            break;
                        case 3: // FramebufferUpdateRequest
                            {
                                byte[] body = ReadExact(9);
                                int incremental = body[0];
                                int x = (body[1] << 8) | body[2];
                                int y = (body[3] << 8) | body[4];
                                int w = (body[5] << 8) | body[6];
                                int h = (body[7] << 8) | body[8];
                                lock (requestLock)
                                {
                                    requestPending = true;
                                    if (incremental == 0) requestFull = true;
                                    requestX = x;
                                    requestY = y;
                                    requestWidth = w;
                                    requestHeight = h;
                                    encodingsParsed = true;
                                }
                                requestEvent.Set();
                            }
                            break;
                        case 4: // KeyEvent
                            {
                                byte[] body = ReadExact(7);
                                bool down = body[0] != 0;
                                uint keysym = ((uint)body[3] << 24) | ((uint)body[4] << 16) | ((uint)body[5] << 8) | body[6];
                                NativeInput.KeyEvent(down, keysym);
                            }
                            break;
                        case 5: // PointerEvent
                            {
                                byte[] body = ReadExact(5);
                                byte mask = body[0];
                                int x = (body[1] << 8) | body[2];
                                int y = (body[3] << 8) | body[4];
                                NativeInput.PointerEvent(mask, x, y);
                            }
                            break;
                        case 6: // ClientCutText
                            {
                                ReadExact(3);
                                byte[] lenBytes = ReadExact(4);
                                uint len = ((uint)lenBytes[0] << 24) | ((uint)lenBytes[1] << 16) | ((uint)lenBytes[2] << 8) | lenBytes[3];
                                if (len > MaxClipboardBytes) throw new IOException("Client clipboard text is too large.");
                                if (len > 0)
                                {
                                    byte[] textBytes = ReadExact((int)len);
                                    string text = clientSupportsUtf8Clipboard
                                        ? Encoding.UTF8.GetString(textBytes)
                                        : Encoding.GetEncoding("ISO-8859-1").GetString(textBytes);
                                    if (text.Length > 0) clientClipboard.Enqueue(text);
                                }
                            }
                            break;
                        default:
                            throw new IOException("Unsupported RFB client message type " + type);
                    }
                }
            }
            catch (Exception ex)
            {
                if (!stop) Log.Write("reader ended: " + ex.Message);
            }
            finally
            {
                stop = true;
                try { stream.Dispose(); } catch (Exception) { }
            }
        }

        private bool TryCaptureScreen()
        {
            try
            {
                capture.CaptureFrame(captureBuffer);
                return true;
            }
            catch (Exception ex)
            {
                if (lastCaptureLog == DateTime.MinValue || (DateTime.UtcNow - lastCaptureLog).TotalSeconds > 2)
                {
                    lastCaptureLog = DateTime.UtcNow;
                    Log.Write("capture failed: " + ex.Message);
                }
                return false;
            }
        }

        private void SendFramebufferUpdate(byte[] current, List<Rectangle> rects)
        {
            int encoding = selectedEncoding;
            frameOutput.SetLength(0);
            frameOutput.Position = 0;
            byte[] updateHeader = new byte[4];
            updateHeader[0] = 0; // FramebufferUpdate
            WriteU16(updateHeader, 2, (ushort)rects.Count);
            frameOutput.Write(updateHeader, 0, 4);
            for (int i = 0; i < rects.Count; i++)
            {
                Rectangle rect = rects[i];
                byte[] rectHeader = new byte[12];
                WriteU16(rectHeader, 0, (ushort)rect.X);
                WriteU16(rectHeader, 2, (ushort)rect.Y);
                WriteU16(rectHeader, 4, (ushort)rect.Width);
                WriteU16(rectHeader, 6, (ushort)rect.Height);
                WriteU32(rectHeader, 8, unchecked((uint)encoding));
                frameOutput.Write(rectHeader, 0, 12);
                if (encoding == EncodingZrle)
                {
                    WriteZrleRect(frameOutput, current, rect);
                }
                else
                {
                    WriteRawRect(frameOutput, current, rect);
                }
            }
            byte[] payload = frameOutput.GetBuffer();
            int length = (int)frameOutput.Length;
            lock (writeLock)
            {
                Write(payload, length);
            }
        }

        private void WriteZrleRect(MemoryStream output, byte[] current, Rectangle rect)
        {
            int rawLength = zrleEncoder.EncodeRectangle(current, width, rect);
            if (zrleStream == null) zrleStream = new ZlibDeflateStreamEncoder();
            long lengthPosition = output.Position;
            output.WriteByte(0);
            output.WriteByte(0);
            output.WriteByte(0);
            output.WriteByte(0);
            int compressedLength = zrleStream.CompressRectangle(zrleEncoder.RawBuffer, 0, rawLength, output);
            byte[] buffer = output.GetBuffer();
            WriteU32(buffer, (int)lengthPosition, (uint)compressedLength);
        }

        private void WriteRawRect(MemoryStream output, byte[] current, Rectangle rect)
        {
            int stride = width * 4;
            for (int row = 0; row < rect.Height; row++)
            {
                int offset = (rect.Y + row) * stride + rect.X * 4;
                output.Write(current, offset, rect.Width * 4);
            }
        }

        private unsafe List<Rectangle> FindChangedTiles(byte[] current, int rx, int ry, int rw, int rh, List<Rectangle> tiles)
        {
            if (rw <= 0 || rh <= 0) { rx = 0; ry = 0; rw = width; rh = height; }
            int x1 = Math.Max(0, Math.Min(width, rx));
            int y1 = Math.Max(0, Math.Min(height, ry));
            int x2 = Math.Max(x1, Math.Min(width, rx + rw));
            int y2 = Math.Max(y1, Math.Min(height, ry + rh));
            tiles.Clear();
            int stride = width * 4;
            fixed (byte* currentPtr = current)
            fixed (byte* lastPtr = lastFrame)
            {
                for (int ty = y1; ty < y2; ty += TileSize)
                {
                    for (int tx = x1; tx < x2; tx += TileSize)
                    {
                        int tw = Math.Min(TileSize, x2 - tx);
                        int th = Math.Min(TileSize, y2 - ty);
                        int rowBytes = tw * 4;
                        bool changed = false;
                        for (int row = 0; row < th && !changed; row++)
                        {
                            int offset = (ty + row) * stride + tx * 4;
                            byte* a = currentPtr + offset;
                            byte* b = lastPtr + offset;
                            int remaining = rowBytes;
                            while (remaining >= 8)
                            {
                                if (*(ulong*)a != *(ulong*)b)
                                {
                                    changed = true;
                                    break;
                                }
                                a += 8;
                                b += 8;
                                remaining -= 8;
                            }
                            while (!changed && remaining > 0)
                            {
                                if (*a != *b)
                                {
                                    changed = true;
                                    break;
                                }
                                a++;
                                b++;
                                remaining--;
                            }
                        }
                        if (changed)
                        {
                            tiles.Add(new Rectangle(tx, ty, tw, th));
                        }
                    }
                }
            }
            return tiles;
        }

        private void CopyRectToLastFrame(byte[] current, Rectangle rect)
        {
            if (rect.X <= 0 && rect.Y <= 0 && rect.Width >= width && rect.Height >= height)
            {
                Buffer.BlockCopy(current, 0, lastFrame, 0, current.Length);
                return;
            }
            int stride = width * 4;
            int start = rect.X * 4;
            int bytes = rect.Width * 4;
            for (int row = 0; row < rect.Height; row++)
            {
                int offset = (rect.Y + row) * stride + start;
                Buffer.BlockCopy(current, offset, lastFrame, offset, bytes);
            }
        }

        private int ReadByte()
        {
            int value = stream.ReadByte();
            if (value >= 0) Interlocked.Increment(ref bytesIn);
            return value;
        }

        private byte[] ReadExact(int count)
        {
            byte[] buffer = new byte[count];
            int offset = 0;
            while (offset < count)
            {
                int read = stream.Read(buffer, offset, count - offset);
                if (read <= 0) throw new IOException("Relay stream closed.");
                offset += read;
            }
            Interlocked.Add(ref bytesIn, count);
            return buffer;
        }

        private void Write(byte[] data)
        {
            Write(data, data.Length);
        }

        private void Write(byte[] data, int count)
        {
            Interlocked.Add(ref bytesWritten, count);
            stream.Write(data, 0, count);
            stream.Flush();
        }

        [DllImport("user32.dll")]
        private static extern uint GetClipboardSequenceNumber();

        private static void WriteU16(byte[] buffer, int offset, ushort value)
        {
            buffer[offset] = (byte)(value >> 8);
            buffer[offset + 1] = (byte)(value & 0xff);
        }

        private static void WriteU32(byte[] buffer, int offset, uint value)
        {
            buffer[offset] = (byte)(value >> 24);
            buffer[offset + 1] = (byte)((value >> 16) & 0xff);
            buffer[offset + 2] = (byte)((value >> 8) & 0xff);
            buffer[offset + 3] = (byte)(value & 0xff);
        }
    }

    /// <summary>
    /// Follows the session's current input desktop (Default or Winlogon/UAC).
    /// GoVNCServer is launched in the active session with a SYSTEM token so it
    /// can capture and inject input on the lock screen as well as the user desktop.
    /// </summary>
    internal static class DesktopSwitcher
    {
        private const uint DESKTOP_ALL = 0x01FF;
        private const uint DESKTOP_MAXIMUM_ALLOWED = 0x02000000;
        private const int UOI_NAME = 2;

        [ThreadStatic]
        private static string currentDesktopName;
        [ThreadStatic]
        private static DateTime lastCheck;
        [ThreadStatic]
        private static DateTime lastFailureLog;

        // Latest input desktop observed by the capture/input threads. The
        // clipboard thread reads this to stay quiet on the secure desktop.
        private static volatile string activeDesktopName = "Default";

        [DllImport("user32.dll", SetLastError = true)]
        private static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint desiredAccess);
        [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        private static extern IntPtr OpenDesktop(string lpszDesktop, uint dwFlags, bool fInherit, uint dwDesiredAccess);
        [DllImport("user32.dll", SetLastError = true)]
        private static extern bool SetThreadDesktop(IntPtr desktop);
        [DllImport("user32.dll", SetLastError = true)]
        private static extern bool CloseDesktop(IntPtr desktop);
        [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        private static extern bool GetUserObjectInformation(IntPtr hObj, int nIndex, StringBuilder pvInfo, int nLength, out int lpnLengthNeeded);
        [DllImport("user32.dll")]
        private static extern IntPtr GetThreadDesktop(uint threadId);
        [DllImport("user32.dll")]
        private static extern IntPtr GetProcessWindowStation();
        [DllImport("kernel32.dll")]
        private static extern uint GetCurrentThreadId();
        [DllImport("kernel32.dll")]
        private static extern uint GetCurrentProcessId();
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool ProcessIdToSessionId(uint processId, out uint sessionId);
        [DllImport("kernel32.dll")]
        private static extern uint WTSGetActiveConsoleSessionId();

        private static volatile string lastOpenInputError = "";
        private static volatile string lastSetDesktopError = "";

        [DllImport("user32.dll")]
        private static extern IntPtr GetForegroundWindow();
        [DllImport("user32.dll")]
        private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern IntPtr OpenProcess(uint access, bool inheritHandle, uint processId);
        [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        private static extern bool QueryFullProcessImageName(IntPtr process, uint flags, StringBuilder exeName, ref uint size);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool CloseHandle(IntPtr handle);
        [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        private static extern int GetClassName(IntPtr hWnd, StringBuilder className, int maxCount);

        private static DateTime lastLockCheck;
        private static bool lastLockState;

        public static string DescribeForeground()
        {
            try
            {
                IntPtr foreground = GetForegroundWindow();
                if (foreground == IntPtr.Zero) return "none";
                uint processId;
                GetWindowThreadProcessId(foreground, out processId);
                string processName = "?";
                if (processId != 0)
                {
                    IntPtr process = OpenProcess(0x1000, false, processId);
                    if (process != IntPtr.Zero)
                    {
                        try
                        {
                            StringBuilder builder = new StringBuilder(512);
                            uint length = (uint)builder.Capacity;
                            if (QueryFullProcessImageName(process, 0, builder, ref length))
                            {
                                string path = builder.ToString();
                                int slash = path.LastIndexOf('\\');
                                processName = slash >= 0 ? path.Substring(slash + 1) : path;
                            }
                        }
                        finally
                        {
                            CloseHandle(process);
                        }
                    }
                }
                StringBuilder cls = new StringBuilder(256);
                GetClassName(foreground, cls, cls.Capacity);
                return processName + "[" + cls + "]";
            }
            catch (Exception ex)
            {
                return "error:" + ex.Message;
            }
        }

        // The Windows 11 lock screen is LockApp.exe on the user's Default
        // desktop (the input desktop still reports Default), while the classic
        // sign-in/UAC secure desktop changes the input desktop to Winlogon.
        // Treat both as locked so clipboard sync stays disabled.
        private static bool IsLockAppForeground()
        {
            try
            {
                IntPtr foreground = GetForegroundWindow();
                if (foreground == IntPtr.Zero) return false;
                uint processId;
                GetWindowThreadProcessId(foreground, out processId);
                if (processId == 0) return false;
                uint access = 0x1000; // PROCESS_QUERY_LIMITED_INFORMATION
                IntPtr process = OpenProcess(access, false, processId);
                if (process == IntPtr.Zero) return false;
                try
                {
                    StringBuilder builder = new StringBuilder(512);
                    uint length = (uint)builder.Capacity;
                    if (!QueryFullProcessImageName(process, 0, builder, ref length))
                    {
                        return false;
                    }
                    string path = builder.ToString();
                    return path.EndsWith("\\LockApp.exe", StringComparison.OrdinalIgnoreCase) ||
                           path.EndsWith("\\LogonUI.exe", StringComparison.OrdinalIgnoreCase);
                }
                finally
                {
                    CloseHandle(process);
                }
            }
            catch (Exception)
            {
                return false;
            }
        }

        private static bool ProbeInputDesktopIsSecure()
        {
            IntPtr desktop = OpenInputDesktop(0, false, DESKTOP_MAXIMUM_ALLOWED);
            if (desktop == IntPtr.Zero)
            {
                // Cannot inspect the active input desktop: fail closed so the
                // clipboard stays disabled on unknown/secure desktops.
                return true;
            }
            try
            {
                int readErr;
                string name = ReadDesktopName(desktop, out readErr);
                return name.Length == 0 || !string.Equals(name, "Default", StringComparison.OrdinalIgnoreCase);
            }
            finally
            {
                CloseDesktop(desktop);
            }
        }

        public static bool IsInputDesktopSecure()
        {
            string name = activeDesktopName ?? "Default";
            if (!string.Equals(name, "Default", StringComparison.OrdinalIgnoreCase)) return true;
            DateTime now = DateTime.UtcNow;
            if (lastLockCheck == DateTime.MinValue || (now - lastLockCheck).TotalMilliseconds >= 500)
            {
                lastLockCheck = now;
                lastLockState = ProbeInputDesktopIsSecure() || IsLockAppForeground();
            }
            return lastLockState;
        }

        // Pin the clipboard thread to the normal user desktop so WinForms
        // clipboard windows never block SetThreadDesktop on other threads.
        public static void AttachThreadToDefault()
        {
            try
            {
                IntPtr desktop = OpenDesktop("Default", 0, false, DESKTOP_MAXIMUM_ALLOWED);
                if (desktop == IntPtr.Zero)
                {
                    Log.Write("open Default desktop failed: " + Marshal.GetLastWin32Error());
                    return;
                }
                try
                {
                    if (SetThreadDesktop(desktop))
                    {
                        currentDesktopName = "Default";
                    }
                    else
                    {
                        Log.Write("attach thread to Default desktop failed: " + Marshal.GetLastWin32Error());
                    }
                }
                finally
                {
                    CloseDesktop(desktop);
                }
            }
            catch (Exception ex)
            {
                Log.Write("attach Default desktop failed: " + ex.Message);
            }
        }

        public static void EnsureActiveDesktop(bool force = false)
        {
            try
            {
                DateTime now = DateTime.UtcNow;
                if (!force && (now - lastCheck).TotalMilliseconds < 250) return;
                lastCheck = now;
                IntPtr desktop = OpenInputDesktop(0, false, DESKTOP_MAXIMUM_ALLOWED);
                if (desktop == IntPtr.Zero)
                {
                    int openErr = Marshal.GetLastWin32Error();
                    lastOpenInputError = "OpenInputDesktop=" + openErr;
                    if (force || lastFailureLog == DateTime.MinValue || (now - lastFailureLog).TotalSeconds > 2)
                    {
                        lastFailureLog = now;
                        Log.Write("OpenInputDesktop failed: " + openErr);
                    }
                    return;
                }
                try
                {
                    StringBuilder builder = new StringBuilder(256);
                    int needed;
                    string name = "";
                    if (GetUserObjectInformation(desktop, UOI_NAME, builder, builder.Capacity * 2, out needed))
                    {
                        name = builder.ToString();
                    }
                    if (name.Length > 0)
                    {
                        activeDesktopName = name;
                        string current = currentDesktopName ?? "Default";
                        if (!string.Equals(name, current, StringComparison.OrdinalIgnoreCase))
                        {
                            if (SetThreadDesktop(desktop))
                            {
                                currentDesktopName = name;
                                lastSetDesktopError = "";
                                lastOpenInputError = "";
                                Log.Write("input desktop: " + name);
                            }
                            else
                            {
                                int switchErr = Marshal.GetLastWin32Error();
                                lastSetDesktopError = "SetThreadDesktop(" + name + ")=" + switchErr;
                                if (force || lastFailureLog == DateTime.MinValue || (now - lastFailureLog).TotalSeconds > 2)
                                {
                                    lastFailureLog = now;
                                    Log.Write("SetThreadDesktop(" + name + ") failed: " + switchErr);
                                }
                            }
                        }
                    }
                }
                finally
                {
                    CloseDesktop(desktop);
                }
            }
            catch (Exception ex)
            {
                Log.Write("desktop switch failed: " + ex.Message);
            }
        }

        private static string ReadDesktopName(IntPtr desktop, out int error)
        {
            error = 0;
            if (desktop == IntPtr.Zero)
            {
                error = Marshal.GetLastWin32Error();
                return "";
            }
            try
            {
                StringBuilder builder = new StringBuilder(256);
                int needed;
                if (GetUserObjectInformation(desktop, UOI_NAME, builder, builder.Capacity * 2, out needed))
                {
                    return builder.ToString();
                }
                error = Marshal.GetLastWin32Error();
                return "";
            }
            catch
            {
                return "";
            }
        }

        public static string DescribeInputDesktop()
        {
            IntPtr desktop = OpenInputDesktop(0, false, DESKTOP_MAXIMUM_ALLOWED);
            if (desktop == IntPtr.Zero)
            {
                return "OpenInputDesktop(err=" + Marshal.GetLastWin32Error() + ")";
            }
            try
            {
                int readErr;
                string name = ReadDesktopName(desktop, out readErr);
                return (name.Length > 0 ? name : "?") + (readErr != 0 ? "(readErr=" + readErr + ")" : "");
            }
            finally
            {
                CloseDesktop(desktop);
            }
        }

        public static string Describe()
        {
            try
            {
                uint sessionId = 0;
                ProcessIdToSessionId(GetCurrentProcessId(), out sessionId);
                uint activeConsole = WTSGetActiveConsoleSessionId();
                int threadErr;
                string threadDesktop = ReadDesktopName(GetThreadDesktop(GetCurrentThreadId()), out threadErr);
                if (threadDesktop.Length == 0) threadDesktop = "?" + (threadErr != 0 ? "(err=" + threadErr + ")" : "");
                int winstaErr;
                string winsta = ReadDesktopName(GetProcessWindowStation(), out winstaErr);
                if (winsta.Length == 0) winsta = "?" + (winstaErr != 0 ? "(err=" + winstaErr + ")" : "");
                string input = DescribeInputDesktop();
                return "session=" + sessionId + " activeConsole=" + activeConsole + " winsta=" + winsta +
                       " threadDesktop=" + threadDesktop + " inputDesktop=" + input +
                       (lastSetDesktopError.Length > 0 ? " " + lastSetDesktopError : "") +
                       (lastOpenInputError.Length > 0 ? " " + lastOpenInputError : "");
            }
            catch (Exception ex)
            {
                return "diagnostics failed: " + ex.Message;
            }
        }
    }

    internal static class NativeInput
    {
        private const int SM_XVIRTUALSCREEN = 76;
        private const int SM_YVIRTUALSCREEN = 77;
        private const int SM_CXVIRTUALSCREEN = 78;
        private const int SM_CYVIRTUALSCREEN = 79;

        private const uint MOUSEEVENTF_MOVE = 0x0001;
        private const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
        private const uint MOUSEEVENTF_LEFTUP = 0x0004;
        private const uint MOUSEEVENTF_RIGHTDOWN = 0x0008;
        private const uint MOUSEEVENTF_RIGHTUP = 0x0010;
        private const uint MOUSEEVENTF_MIDDLEDOWN = 0x0020;
        private const uint MOUSEEVENTF_MIDDLEUP = 0x0040;
        private const uint MOUSEEVENTF_WHEEL = 0x0800;
        private const uint MOUSEEVENTF_ABSOLUTE = 0x8000;
        private const uint MOUSEEVENTF_VIRTUALDESK = 0x4000;

        private const uint KEYEVENTF_EXTENDEDKEY = 0x0001;
        private const uint KEYEVENTF_KEYUP = 0x0002;
        private const uint KEYEVENTF_UNICODE = 0x0004;

        private const uint INPUT_MOUSE = 0;
        private const uint INPUT_KEYBOARD = 1;
        private const uint EVENT_MODIFY_STATE = 0x0002;
        private const string DefaultSasEventName = "Global\\OpenRMM-GoVNC-SAS";

        [StructLayout(LayoutKind.Sequential)]
        private struct MOUSEINPUT
        {
            public int dx;
            public int dy;
            public uint mouseData;
            public uint dwFlags;
            public uint time;
            public IntPtr dwExtraInfo;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct KEYBDINPUT
        {
            public ushort wVk;
            public ushort wScan;
            public uint dwFlags;
            public uint time;
            public IntPtr dwExtraInfo;
        }

        [StructLayout(LayoutKind.Explicit)]
        private struct INPUTUNION
        {
            [FieldOffset(0)] public MOUSEINPUT mi;
            [FieldOffset(0)] public KEYBDINPUT ki;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct INPUT
        {
            public uint type;
            public INPUTUNION U;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct CURSORPOINT
        {
            public int X;
            public int Y;
        }

        private sealed class InputEvent
        {
            public bool IsKey;
            public bool Down;
            public uint Keysym;
            public byte Mask;
            public int X;
            public int Y;
        }

        private static readonly ConcurrentQueue<InputEvent> InputQueue = new ConcurrentQueue<InputEvent>();
        private static readonly AutoResetEvent InputWake = new AutoResetEvent(false);
        private static readonly object InitLock = new object();
        private static readonly HashSet<byte> PressedModifiers = new HashSet<byte>();
        private static Thread inputThread;
        private static volatile bool initialized;
        private static byte lastPointerMask;
        private static bool sasDeleteHeld;
        private static DateTime lastInputErrorLog;
        private static DateTime lastInputTrace;
        private static int tracedInputEvents;
        private static bool lastSendFailed;
        private static int lastSendError;
        private static bool lastSasRequested;
        private static int lastSendCalls;
        private static string lastKeyAction = "";

        [DllImport("user32.dll")]
        private static extern bool SetProcessDPIAware();
        [DllImport("user32.dll")]
        private static extern int GetSystemMetrics(int index);
        [DllImport("user32.dll")]
        private static extern bool GetCursorPos(out CURSORPOINT point);
        [DllImport("user32.dll", SetLastError = true)]
        private static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);
        [DllImport("user32.dll")]
        private static extern uint MapVirtualKey(uint code, uint mapType);
        [DllImport("user32.dll")]
        private static extern short VkKeyScanEx(char ch, IntPtr keyboardLayout);
        [DllImport("user32.dll")]
        private static extern IntPtr GetKeyboardLayout(uint threadId);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern IntPtr OpenEvent(uint desiredAccess, bool inheritHandle, string name);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool SetEvent(IntPtr handle);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool CloseHandle(IntPtr handle);
        [DllImport("sas.dll", SetLastError = true)]
        private static extern void SendSAS([MarshalAs(UnmanagedType.Bool)] bool asUser);

        public static void Initialize()
        {
            lock (InitLock)
            {
                if (initialized) return;
                initialized = true;
                try { SetProcessDPIAware(); } catch (Exception) { }
                inputThread = new Thread(InputLoop);
                inputThread.IsBackground = true;
                inputThread.Name = "GoVNCInput";
                inputThread.SetApartmentState(ApartmentState.MTA);
                inputThread.Start();
            }
        }

        public static void PointerEvent(byte mask, int x, int y)
        {
            InputEvent ev = new InputEvent();
            ev.Mask = mask;
            ev.X = x;
            ev.Y = y;
            Enqueue(ev);
        }

        public static void KeyEvent(bool down, uint keysym)
        {
            InputEvent ev = new InputEvent();
            ev.IsKey = true;
            ev.Down = down;
            ev.Keysym = keysym;
            Enqueue(ev);
        }

        private static void Enqueue(InputEvent ev)
        {
            if (!initialized)
            {
                lock (InitLock)
                {
                    if (!initialized)
                    {
                        initialized = true;
                        try { SetProcessDPIAware(); } catch (Exception) { }
                        inputThread = new Thread(InputLoop);
                        inputThread.IsBackground = true;
                        inputThread.Name = "GoVNCInput";
                        inputThread.SetApartmentState(ApartmentState.MTA);
                        inputThread.Start();
                    }
                }
            }
            InputQueue.Enqueue(ev);
            InputWake.Set();
        }

        private static void InputLoop()
        {
            while (true)
            {
                InputWake.WaitOne(500);
                InputEvent ev;
                while (InputQueue.TryDequeue(out ev))
                {
                    try
                    {
                        lastSendFailed = false;
                        lastSendError = 0;
                        lastSasRequested = false;
                        lastSendCalls = 0;
                        lastKeyAction = "";
                        bool forceDesktop = ev.IsKey || (ev.Mask & 0x07) != 0;
                        DesktopSwitcher.EnsureActiveDesktop(forceDesktop);
                        if (ev.IsKey) ProcessKey(ev.Down, ev.Keysym);
                        else ProcessPointer(ev.Mask, ev.X, ev.Y);
                        TraceInputEvent(ev);
                    }
                    catch (Exception ex)
                    {
                        LogInputError("input event failed: " + ex.Message);
                    }
                }
            }
        }

        private static void LogInputError(string message)
        {
            DateTime now = DateTime.UtcNow;
            if (lastInputErrorLog != DateTime.MinValue && (now - lastInputErrorLog).TotalSeconds < 5) return;
            lastInputErrorLog = now;
            Log.Write(message);
        }

        // Diagnostic trace for lock/logon-screen troubleshooting. Printable
        // keysyms are never logged (they could be password characters); only
        // special keys, pointer coordinates, desktop state, and injection status.
        private static void TraceInputEvent(InputEvent ev)
        {
            try
            {
                DateTime now = DateTime.UtcNow;
                int count = Interlocked.Increment(ref tracedInputEvents);
                bool important = ev.IsKey || (ev.Mask & 0x1F) != 0;
                if (!important && count > 10 && (now - lastInputTrace).TotalMilliseconds < 300) return;
                lastInputTrace = now;
                string kind;
                if (ev.IsKey)
                {
                    string key;
                    if (ev.Keysym >= 0xff00 || ev.Keysym == 0)
                    {
                        key = "0x" + ev.Keysym.ToString("x");
                    }
                    else if (ev.Keysym >= 0x01000000)
                    {
                        key = "unicode";
                    }
                    else
                    {
                        key = "printable";
                    }
                    kind = "key " + (ev.Down ? "down" : "up") + " keysym=" + key;
                }
                else
                {
                    CURSORPOINT cursor;
                    string cursorText = GetCursorPos(out cursor) ? cursor.X + "," + cursor.Y : "?";
                    kind = "pointer mask=" + ev.Mask + " x=" + ev.X + " y=" + ev.Y + " cursor=" + cursorText;
                }
                string send = lastSendFailed ? "failed(" + lastSendError + ")" : "ok";
                string extra = lastSasRequested ? " sas=requested" : "";
                if (ev.IsKey)
                {
                    IntPtr layout = GetKeyboardLayout(0);
                    extra += " action=" + (lastKeyAction.Length > 0 ? lastKeyAction : "none") +
                             " sent=" + lastSendCalls +
                             " layout=0x" + layout.ToInt64().ToString("x");
                }
                Log.Write("input: " + kind + " send=" + send + extra +
                          " | " + DesktopSwitcher.Describe() + " | fg=" + DesktopSwitcher.DescribeForeground());
            }
            catch (Exception) { }
        }

        private static void ProcessPointer(byte mask, int x, int y)
        {
            int width = Math.Max(1, GetSystemMetrics(SM_CXVIRTUALSCREEN));
            int height = Math.Max(1, GetSystemMetrics(SM_CYVIRTUALSCREEN));
            int dx = (int)Math.Round((double)(Math.Max(0, Math.Min(width - 1, x)) * 65535) / Math.Max(1, width - 1));
            int dy = (int)Math.Round((double)(Math.Max(0, Math.Min(height - 1, y)) * 65535) / Math.Max(1, height - 1));
            SendMouse(MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK, dx, dy, 0);

            EmitButton((lastPointerMask & 0x01) != 0, (mask & 0x01) != 0, MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP);
            EmitButton((lastPointerMask & 0x02) != 0, (mask & 0x02) != 0, MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP);
            EmitButton((lastPointerMask & 0x04) != 0, (mask & 0x04) != 0, MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP);

            if ((mask & 0x08) != 0 && (lastPointerMask & 0x08) == 0)
            {
                SendMouse(MOUSEEVENTF_WHEEL, 0, 0, 120);
            }
            if ((mask & 0x10) != 0 && (lastPointerMask & 0x10) == 0)
            {
                SendMouse(MOUSEEVENTF_WHEEL, 0, 0, -120);
            }
            lastPointerMask = mask;
        }

        private static void EmitButton(bool wasDown, bool isDown, uint downFlag, uint upFlag)
        {
            if (!wasDown && isDown) SendMouse(downFlag, 0, 0, 0);
            else if (wasDown && !isDown) SendMouse(upFlag, 0, 0, 0);
        }

        private static void ProcessKey(bool down, uint keysym)
        {
            int vk;
            bool extended;
            bool needShift = false;
            bool isModifier = keysym == 0xffe1 || keysym == 0xffe2 || keysym == 0xffe3 || keysym == 0xffe4 ||
                              keysym == 0xffe9 || keysym == 0xffea || keysym == 0xffeb || keysym == 0xffec;
            if (TryMapSpecial(keysym, out vk, out extended))
            {
                if (keysym == 0xffff) // Delete
                {
                    bool ctrlDown = PressedModifiers.Contains(0x11) || PressedModifiers.Contains(0xa3);
                    bool altDown = PressedModifiers.Contains(0x12) || PressedModifiers.Contains(0xa5);
                    if (down && ctrlDown && altDown)
                    {
                        ReleaseSasModifiers();
                        sasDeleteHeld = true;
                        lastSasRequested = true;
                        lastKeyAction = "sas";
                        RequestSas();
                        return;
                    }
                    if (sasDeleteHeld)
                    {
                        if (!down) sasDeleteHeld = false;
                        return;
                    }
                }
                bool send = true;
                if (isModifier)
                {
                    if (down)
                    {
                        if (!PressedModifiers.Add((byte)vk)) send = false;
                    }
                    else
                    {
                        send = PressedModifiers.Remove((byte)vk);
                    }
                }
                if (send)
                {
                    lastKeyAction = "special";
                    SendKey((byte)vk, extended, down);
                }
                return;
            }
            if (keysym >= 0x01000000 && keysym <= 0x0110FFFF)
            {
                int codepoint = (int)(keysym - 0x01000000);
                if (codepoint > 0x10FFFF || (codepoint >= 0xD800 && codepoint <= 0xDFFF)) return;
                string text = Char.ConvertFromUtf32(codepoint);
                lastKeyAction = "unicode";
                for (int i = 0; i < text.Length; i++) SendUnicode(text[i], down);
                return;
            }
            if (keysym >= 0x80 && keysym <= 0xff)
            {
                // Non-ASCII Latin-1 keysyms are sent as Unicode so typing
                // works even when the endpoint keyboard layout differs.
                lastKeyAction = "unicode";
                SendUnicode((char)keysym, down);
                return;
            }
            if (keysym >= 0x20 && keysym <= 0x7e)
            {
                char ch = (char)keysym;
                bool shortcutModifier = PressedModifiers.Contains(0x11) || PressedModifiers.Contains(0xa3) ||
                                        PressedModifiers.Contains(0x12) || PressedModifiers.Contains(0xa5) ||
                                        PressedModifiers.Contains(0x5b) || PressedModifiers.Contains(0x5c);
                if (!shortcutModifier)
                {
                    // Plain typing uses Unicode injection: it does not depend on
                    // the keyboard layout or VkKeyScanEx working on the secure
                    // desktop, and produces the exact keysym character.
                    lastKeyAction = "unicode";
                    SendUnicode(ch, down);
                    return;
                }
                IntPtr layout = GetKeyboardLayout(0);
                short scan = VkKeyScanEx(ch, layout);
                if (scan == -1)
                {
                    lastKeyAction = "unicode-fallback";
                    SendUnicode(ch, down);
                    return;
                }
                lastKeyAction = "vk";
                byte mapVk = (byte)(scan & 0xff);
                byte modifiers = (byte)((scan >> 8) & 0xff);
                if ((modifiers & 1) != 0) needShift = true;
                bool control = (modifiers & 2) != 0;
                bool alt = (modifiers & 4) != 0;
                if (down)
                {
                    if (needShift && !PressedModifiers.Contains(0x10)) SendKey(0x10, false, true);
                    if (control && !PressedModifiers.Contains(0x11)) SendKey(0x11, false, true);
                    if (alt && !PressedModifiers.Contains(0x12)) SendKey(0x12, false, true);
                    SendKey(mapVk, false, true);
                }
                else
                {
                    SendKey(mapVk, false, false);
                    if (needShift && !PressedModifiers.Contains(0x10)) SendKey(0x10, false, false);
                    if (control && !PressedModifiers.Contains(0x11)) SendKey(0x11, false, false);
                    if (alt && !PressedModifiers.Contains(0x12)) SendKey(0x12, false, false);
                }
            }
        }

        private static void ReleaseSasModifiers()
        {
            byte[] modifiers = new byte[] { 0x11, 0x12, 0xa3, 0xa5 };
            for (int i = 0; i < modifiers.Length; i++)
            {
                byte vk = modifiers[i];
                if (PressedModifiers.Remove(vk))
                {
                    bool extended = vk == 0xa3 || vk == 0xa5;
                    SendKey(vk, extended, false);
                }
            }
        }

        private static void RequestSas()
        {
            string eventName = Environment.GetEnvironmentVariable("GOVNC_SAS_EVENT");
            if (string.IsNullOrEmpty(eventName)) eventName = DefaultSasEventName;
            bool signaled = false;
            try
            {
                IntPtr handle = OpenEvent(EVENT_MODIFY_STATE, false, eventName);
                if (handle != IntPtr.Zero)
                {
                    try
                    {
                        signaled = SetEvent(handle);
                        if (!signaled)
                        {
                            Log.Write("SAS bridge SetEvent failed: Win32 " + Marshal.GetLastWin32Error());
                        }
                    }
                    finally { CloseHandle(handle); }
                }
                else
                {
                    Log.Write("SAS bridge unavailable: OpenEvent(" + eventName + ") Win32 " + Marshal.GetLastWin32Error());
                }
            }
            catch (Exception ex)
            {
                Log.Write("SAS bridge open failed: " + ex.GetType().Name + ": " + ex.Message);
            }
            if (signaled)
            {
                Log.Write("SAS requested via agent service bridge");
                return;
            }
            try
            {
                SendSAS(false);
                Log.Write("agent SAS event unavailable; called SendSAS directly as fallback");
            }
            catch (Exception ex)
            {
                Log.Write("SAS request failed: " + ex.Message);
            }
        }

        private static void SendMouse(uint flags, int dx, int dy, int data)
        {
            INPUT input = new INPUT();
            input.type = INPUT_MOUSE;
            input.U.mi.dx = dx;
            input.U.mi.dy = dy;
            input.U.mi.mouseData = unchecked((uint)data);
            input.U.mi.dwFlags = flags;
            SendInputs(input);
        }

        private static void SendKey(byte vk, bool extended, bool down)
        {
            INPUT input = new INPUT();
            input.type = INPUT_KEYBOARD;
            input.U.ki.wVk = vk;
            input.U.ki.wScan = (ushort)MapVirtualKey(vk, 0);
            input.U.ki.dwFlags = (down ? 0u : KEYEVENTF_KEYUP) | (extended ? KEYEVENTF_EXTENDEDKEY : 0u);
            SendInputs(input);
        }

        private static void SendUnicode(char ch, bool down)
        {
            INPUT input = new INPUT();
            input.type = INPUT_KEYBOARD;
            input.U.ki.wVk = 0;
            input.U.ki.wScan = ch;
            input.U.ki.dwFlags = KEYEVENTF_UNICODE | (down ? 0u : KEYEVENTF_KEYUP);
            SendInputs(input);
        }

        private static void SendInputs(INPUT input)
        {
            lastSendCalls++;
            INPUT[] inputs = new INPUT[] { input };
            uint sent = SendInput(1, inputs, Marshal.SizeOf(typeof(INPUT)));
            if (sent == 0)
            {
                int error = Marshal.GetLastWin32Error();
                lastSendFailed = true;
                lastSendError = error;
                LogInputError("SendInput failed: Win32 " + error + " | " + DesktopSwitcher.Describe() +
                              " | fg=" + DesktopSwitcher.DescribeForeground());
            }
        }

        private static bool TryMapSpecial(uint keysym, out int vk, out bool extended)
        {
            extended = false;
            switch (keysym)
            {
                case 0xff08: vk = 0x08; return true; // BackSpace
                case 0xff09: vk = 0x09; return true; // Tab
                case 0xff0d: vk = 0x0d; return true; // Return
                case 0xff1b: vk = 0x1b; return true; // Escape
                case 0xffff: vk = 0x2e; extended = true; return true; // Delete
                case 0xff63: vk = 0x2d; extended = true; return true; // Insert
                case 0xff50: vk = 0x24; extended = true; return true; // Home
                case 0xff57: vk = 0x23; extended = true; return true; // End
                case 0xff55: vk = 0x21; extended = true; return true; // Page_Up
                case 0xff56: vk = 0x22; extended = true; return true; // Page_Down
                case 0xff51: vk = 0x25; extended = true; return true; // Left
                case 0xff52: vk = 0x26; extended = true; return true; // Up
                case 0xff53: vk = 0x27; extended = true; return true; // Right
                case 0xff54: vk = 0x28; extended = true; return true; // Down
                case 0xffe1: vk = 0x10; return true; // Shift_L
                case 0xffe2: vk = 0xa1; return true; // Shift_R
                case 0xffe3: vk = 0x11; return true; // Control_L
                case 0xffe4: vk = 0xa3; extended = true; return true; // Control_R
                case 0xffe5: vk = 0x14; return true; // Caps_Lock
                case 0xffe7: vk = 0x5b; extended = true; return true; // Meta_L
                case 0xffe9: vk = 0x12; return true; // Alt_L
                case 0xffea: vk = 0xa5; extended = true; return true; // Alt_R
                case 0xffeb: vk = 0x5b; extended = true; return true; // Super_L
                case 0xffec: vk = 0x5c; extended = true; return true; // Super_R
                case 0xff7f: vk = 0x90; return true; // Num_Lock
                case 0xff61: vk = 0x2c; extended = true; return true; // Print
                case 0xff14: vk = 0x91; return true; // Scroll_Lock
                case 0xff13: vk = 0x13; return true; // Pause
            }
            if (keysym >= 0xffbe && keysym <= 0xffc9)
            {
                vk = 0x70 + (int)(keysym - 0xffbe); // F1..F12
                return true;
            }
            vk = 0;
            return false;
        }
    }
}
