using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Net.Security;
using System.Net.Sockets;
using System.Security.Authentication;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Text;
using System.Threading;

namespace GoVnc
{
    public sealed class RfbClientOptions
    {
        public string Host = "";
        public int Port = 5900;

        /// <summary>When set, tunnel RFB bytes through this wss:// remote-session relay URL.</summary>
        public string RelayUrl = "";

        /// <summary>True when Password should be used even if it is empty.</summary>
        public bool HasPassword;
        public string Password = "";

        /// <summary>Username for VeNCrypt TLSPlain/X509Plain (username + password) servers.</summary>
        public string Username = "";
        public bool HasUsername;

        /// <summary>Ask the server to keep other clients connected.</summary>
        public bool Shared = true;

        public int ConnectTimeoutMs = 10000;
        public int HandshakeTimeoutMs = 15000;

        /// <summary>
        /// Called on the network thread when a VNC password is needed.
        /// The argument is true when a previous password was rejected. Return
        /// null to cancel. The UI implementation marshals this to the UI thread.
        /// </summary>
        public Func<bool, string> PasswordPrompt;

        /// <summary>
        /// Called when a VeNCrypt Plain-style inner authentication needs a username
        /// and password. The argument is true on a retry after a rejected attempt.
        /// Return null to cancel. Runs on the network thread.
        /// </summary>
        public Func<bool, VeNCryptCredentials> PlainCredentialsPrompt;

        /// <summary>
        /// Called when a server's TLS certificate is not trusted by the system and
        /// no pinned fingerprint was supplied. Return true to trust it for this
        /// connection. Runs on the network thread.
        /// </summary>
        public Func<TlsCertificateInfo, bool> CertificatePrompt;

        /// <summary>Optional pinned SHA-256 certificate fingerprint (hex, colons/spaces ignored).</summary>
        public string TrustedTlsFingerprint;

        /// <summary>Set internally after an unsupported VeNCrypt offer so the worker can retry classic auth.</summary>
        public bool DisableVeNCrypt;
    }

    public sealed class VeNCryptCredentials
    {
        public string Username = "";
        public string Password = "";
    }

    public sealed class TlsCertificateInfo
    {
        public string Host = "";
        public int Port;
        public string Subject = "";
        public string Issuer = "";
        public string FingerprintSha256 = "";
        public string NotBefore = "";
        public string NotAfter = "";
        public bool SystemTrusted;
        public string PolicyErrors = "";

        public string FormattedFingerprint
        {
            get
            {
                string hex = FingerprintSha256 ?? "";
                StringBuilder builder = new StringBuilder(hex.Length + hex.Length / 2);
                for (int i = 0; i < hex.Length; i += 2)
                {
                    if (i > 0) builder.Append(':');
                    builder.Append(hex, i, Math.Min(2, hex.Length - i));
                }
                return builder.ToString();
            }
        }
    }

    public enum VncAuthMethod
    {
        None,
        VncPassword,
        PlainCredentials
    }

    /// <summary>Decoded cursor sent with the Cursor pseudo-encoding (-239).</summary>
    public sealed class CursorImage
    {
        public int Width;
        public int Height;
        public int HotspotX;
        public int HotspotY;
        /// <summary>Width*Height BGRA pixels, alpha 0 or 255. Null for an empty (hidden) cursor.</summary>
        public byte[] Bgra;
    }

    public class VncException : Exception
    {
        public VncException(string message) : base(message) { }
        public VncException(string message, Exception inner) : base(message, inner) { }
    }

    public sealed class VncConnectException : VncException
    {
        public VncConnectException(string message) : base(message) { }
        public VncConnectException(string message, Exception inner) : base(message, inner) { }
        public VncConnectException(string message, bool transient) : base(message) { Transient = transient; }
        public VncConnectException(string message, Exception inner, bool transient) : base(message, inner) { Transient = transient; }

        /// <summary>
        /// True for connection-level failures where an automatic reconnect makes
        /// sense (refused/unreachable/timed out, server closed/reset, TLS transport
        /// errors). False for auth, certificate, configuration and protocol errors.
        /// </summary>
        public bool Transient { get; private set; }
    }

    public sealed class VncAuthenticationException : VncException
    {
        public VncAuthenticationException(string message) : this(message, VncAuthMethod.VncPassword) { }
        public VncAuthenticationException(string message, VncAuthMethod method) : base(message) { Method = method; }
        public VncAuthMethod Method { get; private set; }
    }

    /// <summary>
    /// The server offered only VeNCrypt variants/subtypes we cannot use (for
    /// example anonymous TLS or SASL) and may also support classic RFB security.
    /// </summary>
    public sealed class VeNCryptUnavailableException : VncException
    {
        public VeNCryptUnavailableException(string message, bool fallbackAvailable) : base(message)
        {
            FallbackAvailable = fallbackAvailable;
        }
        public bool FallbackAvailable { get; private set; }
    }

    public sealed class VncProtocolException : VncException
    {
        public VncProtocolException(string message) : base(message) { }
    }

    /// <summary>
    /// RFB 3.3 / 3.7 / 3.8 client. Supports security types None and VNC
    /// Authentication plus VeNCrypt 0.2 over TLS 1.2 (X509Vnc, X509Plain and
    /// X509None); the ZRLE, Hextile, CopyRect, RRE and Raw encodings; and the
    /// DesktopSize (-223) and Cursor (-239) pseudo-encodings.
    /// The class is UI-agnostic: events are raised on the network thread.
    /// </summary>
    public sealed class RfbClient : IDisposable
    {
        private const int EncodingRaw = 0;
        private const int EncodingCopyRect = 1;
        private const int EncodingRre = 2;
        private const int EncodingHextile = 5;
        private const int EncodingZrle = 16;
        private const int EncodingDesktopSize = -223;
        private const int EncodingLastRect = -224;
        private const int EncodingCursor = -239;
        // GoVNC/OpenRMM extension: server confirms UTF-8 cut text with a zero-size
        // rectangle carrying this pseudo-encoding, then both sides use UTF-8.
        private const int EncodingClipboardUtf8 = -31001;

        /// <summary>Largest clipboard text GoVNC will send to a server (bytes).</summary>
        public const int MaxClipboardBytes = 1024 * 1024;

        private static readonly int[] AdvertisedEncodings = new int[]
        {
            EncodingZrle, EncodingHextile, EncodingCopyRect, EncodingRre, EncodingRaw,
            EncodingDesktopSize, EncodingCursor, EncodingClipboardUtf8
        };

        private readonly RfbClientOptions options;
        private readonly object stateLock = new object();
        private readonly object writeLock = new object();
        private readonly object fbLock = new object();

        private const int SecurityTypeNone = 1;
        private const int SecurityTypeVncAuth = 2;
        private const int SecurityTypeVeNCrypt = 19;

        private const uint VeNCryptSubtypeX509None = 260;
        private const uint VeNCryptSubtypeX509Vnc = 261;
        private const uint VeNCryptSubtypeX509Plain = 262;

        private TcpClient tcp;
        private Stream rawStream;
        private Stream stream;
        private SslStream sslStream;
        private RfbReader reader;
        private int protocolMinor;
        private volatile bool encrypted;
        private string tlsFingerprint = "";
        private string securityDescription = "";

        private byte[] framebuffer;
        private int fbWidth;
        private int fbHeight;
        private byte[] rawScratch;
        private byte[] copyScratch;
        private ZlibStreamDecoder zrleDecoder;

        private volatile bool closing;
        private volatile bool connected;
        private volatile bool utf8ClipboardSupported;

        private string desktopName = "";
        private string lastEncoding = "";
        private long frameUpdates;
        private readonly Stopwatch clock = new Stopwatch();

        public RfbClient(RfbClientOptions options)
        {
            if (options == null) throw new ArgumentNullException("options");
            if (string.IsNullOrEmpty(options.Host)) throw new ArgumentException("A host name is required.", "options");
            if (options.Port < 1 || options.Port > 65535) throw new ArgumentOutOfRangeException("options", "Port must be between 1 and 65535.");
            this.options = options;
        }

        public event Action<RfbClient> FrameUpdated;
        public event Action<RfbClient, CursorImage> CursorUpdated;
        public event Action<RfbClient, string> ClipboardReceived;
        public event Action<RfbClient> Bell;

        public string Host { get { return options.Host; } }
        public int Port { get { return options.Port; } }
        public bool IsConnected { get { return connected && !closing; } }
        public bool IsClosing { get { return closing; } }
        public bool IsEncrypted { get { return encrypted; } }

        /// <summary>Application-level bytes read from the server so far (for telemetry).</summary>
        public long BytesRead
        {
            get
            {
                RfbReader r = reader;
                return r != null ? r.BytesRead : 0;
            }
        }

        /// <summary>Number of framebuffer updates containing pixel changes (for telemetry).</summary>
        public long FrameUpdates { get { return Interlocked.Read(ref frameUpdates); } }

        public string TlsFingerprint
        {
            get { lock (stateLock) return tlsFingerprint; }
        }

        public string SecurityDescription
        {
            get { lock (stateLock) return securityDescription; }
        }

        public int Width { get { lock (fbLock) return fbWidth; } }
        public int Height { get { lock (fbLock) return fbHeight; } }

        public string DesktopName
        {
            get { lock (stateLock) return desktopName; }
        }

        public string LastEncoding
        {
            get { lock (stateLock) return lastEncoding; }
        }

        public TimeSpan Uptime
        {
            get { return clock.Elapsed; }
        }

        // ------------------------------------------------------------------
        // Connection setup and handshake
        // ------------------------------------------------------------------

        /// <summary>
        /// Connects, performs the RFB handshake and initialization, negotiates
        /// a 32-bit BGRA pixel format, and sends the first update request.
        /// Call ReadLoop afterwards on the same thread.
        /// </summary>
        public void Connect()
        {
            if (closing) throw new VncConnectException("Connection cancelled.");
            utf8ClipboardSupported = false;

            TcpClient client = null;
            Stream networkStream;
            if (!string.IsNullOrEmpty(options.RelayUrl))
            {
                try
                {
                    networkStream = ConnectRelayWithRetry();
                }
                catch (VncConnectException)
                {
                    throw;
                }
                catch (Exception ex)
                {
                    if (closing) throw new VncConnectException("Connection cancelled.", ex);
                    throw new VncConnectException(ex.Message, ex, true);
                }
                lock (stateLock)
                {
                    if (closing) throw new VncConnectException("Connection cancelled.");
                    rawStream = networkStream;
                    stream = networkStream;
                }
                reader = new RfbReader(networkStream);
                try
                {
                    CompleteConnect(networkStream);
                }
                catch
                {
                    Close();
                    throw;
                }
                return;
            }

            client = new TcpClient();
            lock (stateLock)
            {
                if (closing) throw new VncConnectException("Connection cancelled.");
                tcp = client;
            }

            try
            {
                client.NoDelay = true;
                IAsyncResult async = client.BeginConnect(options.Host, options.Port, null, null);
                bool completed;
                try
                {
                    completed = async.AsyncWaitHandle.WaitOne(options.ConnectTimeoutMs);
                }
                catch (ObjectDisposedException)
                {
                    completed = false;
                }
                if (!completed)
                {
                    throw new VncConnectException("Timed out connecting to " + options.Host + ":" + options.Port + ".", true);
                }

                try
                {
                    client.EndConnect(async);
                }
                catch (SocketException ex)
                {
                    if (closing) throw new VncConnectException("Connection cancelled.", ex);
                    throw new VncConnectException(DescribeSocketError(ex, options.Host, options.Port), ex, true);
                }
                catch (ObjectDisposedException ex)
                {
                    throw new VncConnectException("Connection cancelled.", ex);
                }

                if (closing) throw new VncConnectException("Connection cancelled.");

                NetworkStream tcpStream = client.GetStream();
                tcpStream.ReadTimeout = options.HandshakeTimeoutMs;
                tcpStream.WriteTimeout = options.HandshakeTimeoutMs;
                networkStream = tcpStream;
                lock (stateLock)
                {
                    if (closing) throw new VncConnectException("Connection cancelled.");
                    rawStream = networkStream;
                    stream = networkStream;
                }
                reader = new RfbReader(networkStream);

                CompleteConnect(networkStream);
            }
            catch
            {
                Close();
                throw;
            }
        }

        private Stream ConnectRelayWithRetry()
        {
            const int maxAttempts = 4;
            string relayUrl = WebSocketStream.StripFragment(options.RelayUrl);
            string relayTicket = WebSocketStream.GetFragmentParam(options.RelayUrl, "ticket");
            string fragmentFingerprint = WebSocketStream.GetFragmentParam(options.RelayUrl, "fingerprint");
            if (!string.IsNullOrEmpty(fragmentFingerprint) && string.IsNullOrEmpty(options.TrustedTlsFingerprint))
            {
                options.TrustedTlsFingerprint = fragmentFingerprint;
            }
            for (int attempt = 1; ; attempt++)
            {
                try
                {
                    if (attempt > 1) ClientLog.Write("relay connect attempt " + attempt + " of " + maxAttempts);
                    return WebSocketStream.Connect(relayUrl, relayTicket, options.ConnectTimeoutMs);
                }
                catch (RelayConnectionException ex)
                {
                    ClientLog.Write("relay connect failed (attempt " + attempt + "): " + ex.Message + " [transient=" + ex.Transient + "]");
                    if (!ex.Transient || attempt >= maxAttempts || closing)
                    {
                        throw new VncConnectException(ex.Message, ex, ex.Transient);
                    }
                    int delayMs = 700 * attempt;
                    if (!SleepInterruptible(delayMs))
                    {
                        throw new VncConnectException("Connection cancelled.", ex);
                    }
                }
                catch (Exception ex)
                {
                    ClientLog.Write("relay connect failed (attempt " + attempt + "): " + ex.Message);
                    if (attempt >= maxAttempts || closing)
                    {
                        throw new VncConnectException("Could not connect to the OpenRMM remote relay: " + ex.Message, ex, true);
                    }
                    if (!SleepInterruptible(700 * attempt))
                    {
                        throw new VncConnectException("Connection cancelled.", ex);
                    }
                }
            }
        }

        private bool SleepInterruptible(int milliseconds)
        {
            int waited = 0;
            while (waited < milliseconds)
            {
                if (closing) return false;
                int step = Math.Min(100, milliseconds - waited);
                Thread.Sleep(step);
                waited += step;
            }
            return !closing;
        }

        private void CompleteConnect(Stream networkStream)
        {
            DoHandshake();

            // ClientInit: shared desktop flag
            WriteExact(new byte[] { (byte)(options.Shared ? 1 : 0) });

            // ServerInit
            int width = reader.ReadU16();
            int height = reader.ReadU16();
            ValidateDimensions(width, height);
            reader.Skip(16); // server's native pixel format; we override it below
            uint nameLength = reader.ReadU32();
            if (nameLength > 1048576) throw new VncProtocolException("Server sent an oversized desktop name.");
            string name = DecodeLatin1(reader.ReadBytes((int)nameLength));
            lock (stateLock) desktopName = name;

            lock (fbLock)
            {
                framebuffer = new byte[width * height * 4];
                fbWidth = width;
                fbHeight = height;
            }

            connected = true;
            clock.Start();

            SendSetPixelFormat();
            SendSetEncodings();
            RequestUpdate(false, 0, 0, width, height);
        }

        private void DoHandshake()
        {
            byte[] greeting = reader.ReadBytes(12);
            string version = Encoding.ASCII.GetString(greeting);
            if (version.Length != 12 || !version.StartsWith("RFB ", StringComparison.Ordinal) ||
                version[7] != '.' || version[11] != '\n')
            {
                throw new VncProtocolException("The server did not send a valid RFB greeting. Is this really a VNC server?");
            }

            int major;
            int minor;
            if (!Int32.TryParse(version.Substring(4, 3), NumberStyles.None, CultureInfo.InvariantCulture, out major) ||
                !Int32.TryParse(version.Substring(8, 3), NumberStyles.None, CultureInfo.InvariantCulture, out minor) ||
                major != 3)
            {
                throw new VncProtocolException("Unsupported RFB protocol version: " + version.Trim() + ".");
            }

            // Only 3.7 and 3.8 have the newer security handshake. Every other 3.x
            // version (including Apple's 3.889) is treated as 3.3 per RFC 6143.
            protocolMinor = minor == 8 ? 8 : (minor == 7 ? 7 : 3);
            WriteAscii("RFB 003.00" + protocolMinor.ToString(CultureInfo.InvariantCulture) + "\n");

            if (protocolMinor == 3)
            {
                DoSecurity33();
            }
            else
            {
                DoSecurity37Or38();
            }
        }

        private void DoSecurity33()
        {
            uint securityType = reader.ReadU32();
            if (securityType == 0)
            {
                throw new VncConnectException("Server refused connection: " + ReadReasonString());
            }
            if (securityType == SecurityTypeNone)
            {
                SetSecurityDescription("None");
                return; // No SecurityResult in 3.3 for the None type.
            }
            if (securityType == SecurityTypeVncAuth)
            {
                SetSecurityDescription("VNC authentication");
                DoVncAuthentication();
                ReadSecurityResult(false, VncAuthMethod.VncPassword);
                return;
            }
            if (securityType == SecurityTypeVeNCrypt)
            {
                DoVeNCrypt(false);
                return;
            }
            throw new VncConnectException("Server requires unsupported security type " + securityType +
                                          ". GoVNC supports None, VNC Authentication and VeNCrypt (X509/TLS).");
        }

        private void DoSecurity37Or38()
        {
            int count = reader.ReadU8();
            if (count == 0)
            {
                throw new VncConnectException("Server refused connection: " + ReadReasonString());
            }

            byte[] types = reader.ReadBytes(count);
            bool hasNone = false;
            bool hasVncAuth = false;
            bool hasVeNCrypt = false;
            StringBuilder offered = new StringBuilder();
            for (int i = 0; i < types.Length; i++)
            {
                if (types[i] == SecurityTypeNone) hasNone = true;
                if (types[i] == SecurityTypeVncAuth) hasVncAuth = true;
                if (types[i] == SecurityTypeVeNCrypt) hasVeNCrypt = true;
                if (i > 0) offered.Append(", ");
                offered.Append(types[i].ToString(CultureInfo.InvariantCulture));
            }

            bool classicAvailable = hasNone || hasVncAuth;

            // Prefer VeNCrypt (TLS) whenever the server offers it. If its offer turns
            // out to contain no usable subtype, the worker can retry with classic RFB
            // security when the server also offered None/VNC Authentication.
            if (hasVeNCrypt && !options.DisableVeNCrypt)
            {
                WriteExact(new byte[] { (byte)SecurityTypeVeNCrypt });
                DoVeNCrypt(classicAvailable);
                return;
            }

            int chosen;
            if (options.HasPassword && hasVncAuth)
            {
                chosen = SecurityTypeVncAuth;
            }
            else if (hasNone)
            {
                chosen = SecurityTypeNone;
            }
            else if (hasVncAuth)
            {
                chosen = SecurityTypeVncAuth;
            }
            else
            {
                throw new VncConnectException("Server offered only unsupported security types (" + offered +
                                              "). GoVNC supports None (1), VNC Authentication (2) and VeNCrypt (19) " +
                                              "with X509Vnc/X509Plain/X509None. RealVNC accounts, SASL and anonymous TLS are not supported.");
            }

            WriteExact(new byte[] { (byte)chosen });

            if (chosen == SecurityTypeNone)
            {
                SetSecurityDescription("None");
                // 3.8 sends SecurityResult even for None; 3.7 goes straight to initialization.
                if (protocolMinor == 8) ReadSecurityResult(true, VncAuthMethod.None);
                return;
            }

            SetSecurityDescription("VNC authentication");
            DoVncAuthentication();
            ReadSecurityResult(protocolMinor == 8, VncAuthMethod.VncPassword);
        }

        private void SetSecurityDescription(string description)
        {
            lock (stateLock) securityDescription = description;
        }

        // ---- VeNCrypt 0.2 (security type 19) -------------------------------------------------

        private void DoVeNCrypt(bool fallbackAvailable)
        {
            int major = reader.ReadU8();
            int minor = reader.ReadU8();
            if (major != 0 || minor < 2)
            {
                // Reply with 0.0 ("no common version") as required by the VeNCrypt spec.
                WriteExact(new byte[] { 0, 0 });
                throw new VeNCryptUnavailableException(
                    "Server offered unsupported VeNCrypt version " + major + "." + minor + ". GoVNC supports VeNCrypt 0.2.",
                    fallbackAvailable);
            }

            WriteExact(new byte[] { 0, 2 });
            int versionAck = reader.ReadU8();
            if (versionAck != 0)
            {
                throw new VeNCryptUnavailableException("Server rejected the VeNCrypt 0.2 version negotiation.", fallbackAvailable);
            }

            int subtypeCount = reader.ReadU8();
            if (subtypeCount == 0)
            {
                throw new VeNCryptUnavailableException("Server offered no VeNCrypt sub-types.", fallbackAvailable);
            }

            uint[] offered = new uint[subtypeCount];
            for (int i = 0; i < subtypeCount; i++) offered[i] = reader.ReadU32();

            // X509Vnc (TLS + classic VNC password) fits the normal password flow.
            // If a username was supplied we assume the server expects X509Plain
            // (TLS + username/password) and prefer that instead.
            uint[] preference = options.HasUsername
                ? new uint[] { VeNCryptSubtypeX509Plain, VeNCryptSubtypeX509Vnc, VeNCryptSubtypeX509None }
                : new uint[] { VeNCryptSubtypeX509Vnc, VeNCryptSubtypeX509Plain, VeNCryptSubtypeX509None };

            uint chosen = 0;
            for (int p = 0; p < preference.Length && chosen == 0; p++)
            {
                for (int i = 0; i < offered.Length; i++)
                {
                    if (offered[i] == preference[p])
                    {
                        chosen = preference[p];
                        break;
                    }
                }
            }

            if (chosen == 0)
            {
                StringBuilder list = new StringBuilder();
                for (int i = 0; i < offered.Length; i++)
                {
                    if (i > 0) list.Append(", ");
                    list.Append(offered[i].ToString(CultureInfo.InvariantCulture));
                }
                throw new VeNCryptUnavailableException(
                    "Server offered only unsupported VeNCrypt sub-types (" + list + "). GoVNC supports X509Vnc (261, TLS + VNC password), " +
                    "X509Plain (262, TLS + username/password) and X509None (260, TLS only). Anonymous TLS (TLSVnc/TLSPlain/TLSNone) and SASL are not supported.",
                    fallbackAvailable);
            }

            byte[] choice = new byte[4];
            WriteU32(choice, 0, chosen);
            WriteExact(choice);

            // For all TLS/X509 subtypes the server confirms with a single byte: 1 = go, anything else = failure.
            int tlsAck = reader.ReadU8();
            if (tlsAck != 1)
            {
                throw new VncConnectException("Server could not initialize the TLS session (VeNCrypt acknowledgement " + tlsAck + ").");
            }

            UpgradeToTls();

            if (chosen == VeNCryptSubtypeX509None)
            {
                SetSecurityDescription("VeNCrypt X509None (TLS)");
                ReadSecurityResult(protocolMinor == 8, VncAuthMethod.None);
            }
            else if (chosen == VeNCryptSubtypeX509Vnc)
            {
                SetSecurityDescription("VeNCrypt X509Vnc (TLS)");
                DoVncAuthentication();
                ReadSecurityResult(protocolMinor == 8, VncAuthMethod.VncPassword);
            }
            else
            {
                SetSecurityDescription("VeNCrypt X509Plain (TLS)");
                DoPlainAuthentication();
                ReadSecurityResult(protocolMinor == 8, VncAuthMethod.PlainCredentials);
            }
        }

        private void DoPlainAuthentication()
        {
            string username = options.Username ?? "";
            string password = options.Password ?? "";

            if (!(options.HasUsername && options.HasPassword))
            {
                if (options.PlainCredentialsPrompt == null)
                {
                    throw new VncConnectException("This server requires a username and password (VeNCrypt TLS Plain), but none were supplied. " +
                                                  "Use --username and --password, set GOVNC_USERNAME/GOVNC_PASSWORD, or enable the prompt.");
                }
                VeNCryptCredentials credentials = options.PlainCredentialsPrompt(false);
                if (credentials == null) throw new OperationCanceledException("Connection cancelled.");
                username = credentials.Username ?? "";
                password = credentials.Password ?? "";
                // Remember the credentials on the options so a worker retry can reuse
                // them until the worker replaces them with freshly prompted values.
                options.Username = username;
                options.Password = password;
                options.HasUsername = true;
                options.HasPassword = true;
            }

            byte[] usernameBytes = Encoding.UTF8.GetBytes(username);
            byte[] passwordBytes = Encoding.UTF8.GetBytes(password);
            if (usernameBytes.Length > 4096 || passwordBytes.Length > 4096)
            {
                throw new VncConnectException("The username or password is too long for VeNCrypt Plain authentication.");
            }

            byte[] message = new byte[8 + usernameBytes.Length + passwordBytes.Length];
            WriteU32(message, 0, (uint)usernameBytes.Length);
            WriteU32(message, 4, (uint)passwordBytes.Length);
            Buffer.BlockCopy(usernameBytes, 0, message, 8, usernameBytes.Length);
            Buffer.BlockCopy(passwordBytes, 0, message, 8 + usernameBytes.Length, passwordBytes.Length);
            WriteExact(message);
        }

        private void UpgradeToTls()
        {
            Stream raw = rawStream;
            if (raw == null) throw new VncConnectException("TLS upgrade failed: the network stream is not available.");

            byte[] capturedCertificateData = null;
            SslPolicyErrors capturedErrors = SslPolicyErrors.RemoteCertificateNotAvailable;

            // Return true here so the handshake completes and the certificate can be
            // inspected; no credentials are sent until it has been accepted below.
            // Copy the raw certificate data inside the callback: the X509Certificate
            // instance handed to the callback is not valid after the handshake returns.
            RemoteCertificateValidationCallback validation = delegate(object sender, X509Certificate certificate,
                                                                     X509Chain chain, SslPolicyErrors errors)
            {
                if (certificate != null)
                {
                    try { capturedCertificateData = certificate.GetRawCertData(); }
                    catch (Exception) { capturedCertificateData = null; }
                }
                capturedErrors = errors;
                return true;
            };

            SslStream ssl = new SslStream(raw, false, validation);
            try
            {
                ssl.AuthenticateAsClient(options.Host, null, SslProtocols.Tls12, false);
            }
            catch (Exception ex)
            {
                try { ssl.Dispose(); } catch (Exception) { }
                bool timeout = ex is IOException && ex.InnerException is SocketException &&
                               ((SocketException)ex.InnerException).SocketErrorCode == SocketError.TimedOut;
                // Certificate trust is checked after the handshake, so failures here are
                // transport/protocol level and are treated as retryable for reconnects.
                if (timeout) throw new VncConnectException("TLS handshake timed out.", ex, true);
                throw new VncConnectException("TLS handshake failed: " + ex.Message, ex, true);
            }

            if (capturedCertificateData == null || capturedCertificateData.Length == 0)
            {
                try { ssl.Dispose(); } catch (Exception) { }
                throw new VncConnectException("The server did not present a TLS certificate.");
            }

            X509Certificate2 certificate2 = new X509Certificate2(capturedCertificateData);
            string hash = ComputeSha256Hex(certificate2.RawData);
            bool systemTrusted = capturedErrors == SslPolicyErrors.None;
            bool accepted = systemTrusted;

            bool hasPin = !string.IsNullOrEmpty(options.TrustedTlsFingerprint);
            string pinned = NormalizeFingerprint(options.TrustedTlsFingerprint);
            if (hasPin)
            {
                if (pinned.Length != 64)
                {
                    try { ssl.Dispose(); } catch (Exception) { }
                    throw new VncConnectException("The --tls-fingerprint value is not a SHA-256 fingerprint (64 hex digits expected).");
                }
                if (!string.Equals(pinned, hash, StringComparison.OrdinalIgnoreCase))
                {
                    try { ssl.Dispose(); } catch (Exception) { }
                    throw new VncConnectException("TLS certificate fingerprint mismatch. Expected " + FormatFingerprint(pinned) +
                                                  " but the server presented " + FormatFingerprint(hash) + ".");
                }
                accepted = true;
            }
            else if (!accepted)
            {
                TlsCertificateInfo info = BuildTlsCertificateInfo(certificate2, hash, capturedErrors);
                bool userTrusted = false;
                if (options.CertificatePrompt != null)
                {
                    try { userTrusted = options.CertificatePrompt(info); }
                    catch (Exception) { userTrusted = false; }
                }
                if (!userTrusted)
                {
                    try { ssl.Dispose(); } catch (Exception) { }
                    if (options.CertificatePrompt == null)
                    {
                        throw new VncConnectException("TLS certificate is not trusted (" + info.PolicyErrors +
                                                      "). SHA-256 fingerprint: " + info.FormattedFingerprint +
                                                      ". Supply --tls-fingerprint to trust it, or run interactively to confirm it.");
                    }
                    throw new VncConnectException("TLS certificate was not trusted.");
                }
            }

            lock (stateLock)
            {
                if (closing)
                {
                    try { ssl.Dispose(); } catch (Exception) { }
                    throw new VncConnectException("Connection cancelled.");
                }
                sslStream = ssl;
                stream = ssl;
                tlsFingerprint = hash;
            }
            reader = new RfbReader(ssl);
            encrypted = true;
        }

        private TlsCertificateInfo BuildTlsCertificateInfo(X509Certificate2 certificate, string hash, SslPolicyErrors errors)
        {
            TlsCertificateInfo info = new TlsCertificateInfo();
            info.Host = options.Host;
            info.Port = options.Port;
            info.Subject = certificate.Subject;
            info.Issuer = certificate.Issuer;
            info.FingerprintSha256 = hash;
            info.NotBefore = certificate.NotBefore.ToString("yyyy-MM-dd HH:mm", CultureInfo.InvariantCulture);
            info.NotAfter = certificate.NotAfter.ToString("yyyy-MM-dd HH:mm", CultureInfo.InvariantCulture);
            info.SystemTrusted = errors == SslPolicyErrors.None;
            info.PolicyErrors = DescribePolicyErrors(errors);
            return info;
        }

        private static string ComputeSha256Hex(byte[] data)
        {
            using (SHA256 sha = SHA256.Create())
            {
                byte[] hash = sha.ComputeHash(data);
                StringBuilder builder = new StringBuilder(hash.Length * 2);
                for (int i = 0; i < hash.Length; i++) builder.Append(hash[i].ToString("X2", CultureInfo.InvariantCulture));
                return builder.ToString();
            }
        }

        private static string NormalizeFingerprint(string fingerprint)
        {
            if (string.IsNullOrEmpty(fingerprint)) return "";
            StringBuilder builder = new StringBuilder(fingerprint.Length);
            for (int i = 0; i < fingerprint.Length; i++)
            {
                char c = fingerprint[i];
                if (c == ':' || c == '-' || char.IsWhiteSpace(c)) continue;
                builder.Append(char.ToUpperInvariant(c));
            }
            return builder.ToString();
        }

        private static string FormatFingerprint(string hex)
        {
            if (string.IsNullOrEmpty(hex)) return "";
            StringBuilder builder = new StringBuilder(hex.Length + hex.Length / 2);
            for (int i = 0; i < hex.Length; i += 2)
            {
                if (i > 0) builder.Append(':');
                builder.Append(hex, i, Math.Min(2, hex.Length - i));
            }
            return builder.ToString();
        }

        private static string DescribePolicyErrors(SslPolicyErrors errors)
        {
            if (errors == SslPolicyErrors.None) return "None";
            List<string> parts = new List<string>();
            if ((errors & SslPolicyErrors.RemoteCertificateNotAvailable) != 0) parts.Add("no certificate presented");
            if ((errors & SslPolicyErrors.RemoteCertificateNameMismatch) != 0) parts.Add("hostname does not match the certificate");
            if ((errors & SslPolicyErrors.RemoteCertificateChainErrors) != 0) parts.Add("certificate chain is not trusted (self-signed or unknown CA)");
            if (parts.Count == 0) return errors.ToString();
            return string.Join("; ", parts.ToArray());
        }

        private void DoVncAuthentication()
        {
            string password;
            if (options.HasPassword)
            {
                password = options.Password ?? "";
            }
            else if (options.PasswordPrompt != null)
            {
                password = options.PasswordPrompt(false);
                if (password == null) throw new OperationCanceledException("Connection cancelled.");
                // Keep the prompted password in memory on the session options so an
                // automatic reconnect (or TLS auth retry) can reuse it silently.
                options.Password = password;
                options.HasPassword = true;
            }
            else
            {
                throw new VncConnectException("This server requires a VNC password, but none was supplied. " +
                                              "Use --password or set the GOVNC_PASSWORD environment variable.");
            }

            byte[] challenge = reader.ReadBytes(16);
            byte[] response = VncAuth.CreateResponse(password, challenge);
            WriteExact(response);
        }

        private void ReadSecurityResult(bool readReason, VncAuthMethod method)
        {
            uint result = reader.ReadU32();
            if (result == 0) return;

            string reason = "";
            if (readReason)
            {
                try
                {
                    reason = ReadReasonString();
                }
                catch (Exception)
                {
                    reason = "";
                }
            }

            if (!string.IsNullOrEmpty(reason))
            {
                throw new VncAuthenticationException("Authentication failed: " + reason, method);
            }
            if (method == VncAuthMethod.PlainCredentials)
            {
                throw new VncAuthenticationException("Authentication failed: incorrect username or password.", method);
            }
            if (method == VncAuthMethod.None)
            {
                throw new VncAuthenticationException("Authentication failed: the server rejected the connection.", method);
            }
            throw new VncAuthenticationException("Authentication failed: incorrect VNC password.", method);
        }

        private string ReadReasonString()
        {
            uint length = reader.ReadU32();
            if (length > 65536) throw new VncProtocolException("Server sent an oversized failure reason.");
            return DecodeLatin1(reader.ReadBytes((int)length));
        }

        private static string DecodeLatin1(byte[] data)
        {
            return Encoding.GetEncoding(28591).GetString(data);
        }

        private void SendSetPixelFormat()
        {
            // 32 bits per pixel, depth 24, little endian, true colour,
            // red/green/blue max 255 with shifts 16/8/0. On the wire this is
            // four bytes per pixel: B, G, R, unused.
            byte[] message = new byte[20];
            message[0] = 0;
            int p = 4;
            message[p++] = 32;   // bits per pixel
            message[p++] = 24;   // depth
            message[p++] = 0;    // little endian
            message[p++] = 1;    // true colour
            message[p++] = 0; message[p++] = 255; // red max
            message[p++] = 0; message[p++] = 255; // green max
            message[p++] = 0; message[p++] = 255; // blue max
            message[p++] = 16;   // red shift
            message[p++] = 8;    // green shift
            message[p++] = 0;    // blue shift
            WriteExact(message);
        }

        private void SendSetEncodings()
        {
            int count = AdvertisedEncodings.Length;
            byte[] message = new byte[4 + count * 4];
            message[0] = 2;
            message[1] = 0;
            message[2] = (byte)(count >> 8);
            message[3] = (byte)count;
            for (int i = 0; i < count; i++)
            {
                WriteU32(message, 4 + i * 4, unchecked((uint)AdvertisedEncodings[i]));
            }
            WriteExact(message);
        }

        private void RequestUpdate(bool incremental, int x, int y, int width, int height)
        {
            byte[] message = new byte[10];
            message[0] = 3;
            message[1] = (byte)(incremental ? 1 : 0);
            message[2] = (byte)(x >> 8); message[3] = (byte)x;
            message[4] = (byte)(y >> 8); message[5] = (byte)y;
            message[6] = (byte)(width >> 8); message[7] = (byte)width;
            message[8] = (byte)(height >> 8); message[9] = (byte)height;
            WriteExact(message);
        }

        // ------------------------------------------------------------------
        // Server message loop
        // ------------------------------------------------------------------

        /// <summary>
        /// Processes server messages until the connection closes or fails.
        /// Runs on the caller's (background) thread.
        /// </summary>
        public void ReadLoop()
        {
            if (reader == null) throw new InvalidOperationException("Connect must be called before ReadLoop.");

            bool firstUpdate = true;
            try
            {
                while (!closing)
                {
                    int messageType = reader.ReadU8();
                    switch (messageType)
                    {
                        case 0:
                            {
                                bool resized;
                                bool pixelsChanged;
                                HandleFramebufferUpdate(out resized, out pixelsChanged);
                                if (firstUpdate)
                                {
                                    firstUpdate = false;
                                    TrySetReadTimeout(0); // idle incremental waits are expected
                                }
                                if (pixelsChanged)
                                {
                                    Interlocked.Increment(ref frameUpdates);
                                    RaiseFrameUpdated();
                                }

                                if (!closing)
                                {
                                    int w = Width;
                                    int h = Height;
                                    if (resized) RequestUpdate(false, 0, 0, w, h);
                                    else RequestUpdate(true, 0, 0, w, h);
                                }
                            }
                            break;
                        case 1:
                            HandleColorMapEntries();
                            break;
                        case 2:
                            RaiseBell();
                            break;
                        case 3:
                            HandleServerCutText();
                            break;
                        default:
                            throw new VncProtocolException("Unexpected server message type " + messageType + ".");
                    }
                }
            }
            catch (Exception ex)
            {
                if (closing) throw;
                if (ex is VncException) throw;
                throw new VncConnectException(DescribeReadError(ex), ex, true);
            }
        }

        private void HandleFramebufferUpdate(out bool resized, out bool pixelsChanged)
        {
            reader.ReadU8(); // padding
            int rectangleCount = reader.ReadU16();
            resized = false;
            pixelsChanged = false;
            CursorImage cursor = null;

            for (int i = 0; i < rectangleCount; i++)
            {
                int x = reader.ReadU16();
                int y = reader.ReadU16();
                int w = reader.ReadU16();
                int h = reader.ReadU16();
                int encoding = reader.ReadS32();

                switch (encoding)
                {
                    case EncodingRaw:
                        HandleRaw(x, y, w, h);
                        pixelsChanged = true;
                        SetLastEncoding("Raw");
                        break;
                    case EncodingCopyRect:
                        HandleCopyRect(x, y, w, h);
                        pixelsChanged = true;
                        SetLastEncoding("CopyRect");
                        break;
                    case EncodingRre:
                        HandleRre(x, y, w, h);
                        pixelsChanged = true;
                        SetLastEncoding("RRE");
                        break;
                    case EncodingHextile:
                        HandleHextile(x, y, w, h);
                        pixelsChanged = true;
                        SetLastEncoding("Hextile");
                        break;
                    case EncodingZrle:
                        HandleZrle(x, y, w, h);
                        pixelsChanged = true;
                        SetLastEncoding("ZRLE");
                        break;
                    case EncodingDesktopSize:
                        lock (fbLock)
                        {
                            ResizeFramebufferLocked(w, h);
                        }
                        resized = true;
                        pixelsChanged = true;
                        break;
                    case EncodingCursor:
                        cursor = ReadCursor(x, y, w, h);
                        break;
                    case EncodingClipboardUtf8:
                        utf8ClipboardSupported = true;
                        break;
                    case EncodingLastRect:
                        // Not advertised, but if a server sends it, it marks the end of the update.
                        i = rectangleCount;
                        break;
                    default:
                        throw new VncProtocolException("Server sent unsupported framebuffer encoding " + encoding + ".");
                }
            }

            if (cursor != null) RaiseCursorUpdated(cursor);
        }

        private void HandleRaw(int x, int y, int w, int h)
        {
            lock (fbLock) ValidateRectLocked(x, y, w, h);
            long byteCount = (long)w * h * 4;
            if (byteCount > Int32.MaxValue) throw new VncProtocolException("Framebuffer rectangle is too large.");
            if (byteCount == 0) return;

            int total = (int)byteCount;
            if (rawScratch == null || rawScratch.Length < total) rawScratch = new byte[total];
            reader.ReadExact(rawScratch, 0, total);

            lock (fbLock)
            {
                int rowBytes = w * 4;
                for (int row = 0; row < h; row++)
                {
                    Buffer.BlockCopy(rawScratch, row * rowBytes, framebuffer, ((y + row) * fbWidth + x) * 4, rowBytes);
                }
            }
        }

        private void HandleCopyRect(int x, int y, int w, int h)
        {
            int sourceX = reader.ReadU16();
            int sourceY = reader.ReadU16();
            if (w == 0 || h == 0) return;

            lock (fbLock)
            {
                ValidateRectLocked(x, y, w, h);
                ValidateRectLocked(sourceX, sourceY, w, h);

                int rowBytes = w * 4;
                int total = rowBytes * h;
                if (copyScratch == null || copyScratch.Length < total) copyScratch = new byte[total];

                // Copy through a scratch buffer so overlapping source/destination rectangles work.
                for (int row = 0; row < h; row++)
                {
                    Buffer.BlockCopy(framebuffer, ((sourceY + row) * fbWidth + sourceX) * 4, copyScratch, row * rowBytes, rowBytes);
                }
                for (int row = 0; row < h; row++)
                {
                    Buffer.BlockCopy(copyScratch, row * rowBytes, framebuffer, ((y + row) * fbWidth + x) * 4, rowBytes);
                }
            }
        }

        private void HandleRre(int x, int y, int w, int h)
        {
            uint subrectangleCount = reader.ReadU32();
            byte[] background = reader.ReadBytes(4);
            if (subrectangleCount > 10000000)
            {
                throw new VncProtocolException("Server sent an unreasonable RRE subrectangle count.");
            }

            lock (fbLock)
            {
                ValidateRectLocked(x, y, w, h);
                FillRectLocked(x, y, w, h, background[0], background[1], background[2]);

                for (uint i = 0; i < subrectangleCount; i++)
                {
                    byte[] pixel = reader.ReadBytes(4);
                    int sx = reader.ReadU16();
                    int sy = reader.ReadU16();
                    int sw = reader.ReadU16();
                    int sh = reader.ReadU16();
                    FillSubRectLocked(x, y, w, h, x + sx, y + sy, sw, sh, pixel[0], pixel[1], pixel[2]);
                }
            }
        }

        private void HandleZrle(int x, int y, int w, int h)
        {
            uint compressedLength = reader.ReadU32();
            if (compressedLength > 64 * 1024 * 1024)
            {
                throw new VncProtocolException("Invalid ZRLE compressed rectangle length (" + compressedLength + ").");
            }
            if (w == 0 || h == 0)
            {
                // Zero-area rectangle: the length field is still on the wire; ignore its payload.
                if (compressedLength > 0) reader.Skip((int)compressedLength);
                return;
            }
            if (compressedLength == 0)
            {
                throw new VncProtocolException("Invalid ZRLE compressed rectangle length (0).");
            }
            byte[] compressed = reader.ReadBytes((int)compressedLength);

            if (zrleDecoder == null) zrleDecoder = new ZlibStreamDecoder();

            lock (fbLock)
            {
                ValidateRectLocked(x, y, w, h);
                zrleDecoder.Feed(compressed, 0, compressed.Length);
                ZrleDecoder.DecodeRectangle(framebuffer, fbWidth, fbHeight, x, y, w, h, zrleDecoder);
            }
        }

        private void HandleHextile(int x, int y, int w, int h)
        {
            if (w == 0 || h == 0) return;

            lock (fbLock)
            {
                ValidateRectLocked(x, y, w, h);

                byte bgB = 0, bgG = 0, bgR = 0;
                byte fgB = 0, fgG = 0, fgR = 0;
                bool bgValid = false;
                bool fgValid = false;

                for (int tileY = y; tileY < y + h; tileY += 16)
                {
                    int tileH = Math.Min(16, y + h - tileY);
                    for (int tileX = x; tileX < x + w; tileX += 16)
                    {
                        int tileW = Math.Min(16, x + w - tileX);
                        int mask = reader.ReadU8();

                        if ((mask & 1) != 0)
                        {
                            // Raw tile: pixel rows follow directly.
                            for (int row = 0; row < tileH; row++)
                            {
                                reader.ReadExact(framebuffer, ((tileY + row) * fbWidth + tileX) * 4, tileW * 4);
                            }
                            bgValid = false;
                            fgValid = false;
                            continue;
                        }

                        if ((mask & 2) != 0)
                        {
                            byte[] px = reader.ReadBytes(4);
                            bgB = px[0]; bgG = px[1]; bgR = px[2];
                            bgValid = true;
                        }
                        else if (!bgValid)
                        {
                            throw new VncProtocolException("Invalid Hextile tile: no background colour specified.");
                        }

                        if ((mask & 4) != 0)
                        {
                            byte[] px = reader.ReadBytes(4);
                            fgB = px[0]; fgG = px[1]; fgR = px[2];
                            fgValid = true;
                        }

                        bool anySubrects = (mask & 8) != 0;
                        bool colored = (mask & 16) != 0;

                        FillRectLocked(tileX, tileY, tileW, tileH, bgB, bgG, bgR);

                        if (anySubrects)
                        {
                            int count = reader.ReadU8();
                            for (int s = 0; s < count; s++)
                            {
                                byte sb, sg, sr;
                                if (colored)
                                {
                                    byte[] px = reader.ReadBytes(4);
                                    sb = px[0]; sg = px[1]; sr = px[2];
                                }
                                else
                                {
                                    if (!fgValid) throw new VncProtocolException("Invalid Hextile tile: no foreground colour specified.");
                                    sb = fgB; sg = fgG; sr = fgR;
                                }

                                int xy = reader.ReadU8();
                                int wh = reader.ReadU8();
                                int sx = xy >> 4;
                                int sy = xy & 15;
                                int sw = (wh >> 4) + 1;
                                int sh = (wh & 15) + 1;
                                if (sx < tileW && sy < tileH)
                                {
                                    FillSubRectLocked(tileX, tileY, tileW, tileH, tileX + sx, tileY + sy,
                                                      Math.Min(sw, tileW - sx), Math.Min(sh, tileH - sy), sb, sg, sr);
                                }
                            }
                        }

                        // A coloured tile never leaves a foreground value that may be carried to the next tile.
                        if (colored) fgValid = false;
                    }
                }
            }
        }

        private CursorImage ReadCursor(int hotspotX, int hotspotY, int width, int height)
        {
            long pixelBytes = (long)width * height * 4;
            long maskBytes = (long)((width + 7) / 8) * height;
            if (pixelBytes + maskBytes > 4194304)
            {
                throw new VncProtocolException("Server sent an oversized cursor image.");
            }

            byte[] pixels = pixelBytes > 0 ? reader.ReadBytes((int)pixelBytes) : new byte[0];
            byte[] mask = maskBytes > 0 ? reader.ReadBytes((int)maskBytes) : new byte[0];

            // Cursor pseudo-rectangles are consumed but ignored if unusually large.
            if (width > 256 || height > 256) return null;
            if (width == 0 || height == 0)
            {
                return new CursorImage { Width = 0, Height = 0, HotspotX = hotspotX, HotspotY = hotspotY, Bgra = null };
            }

            byte[] bgra = new byte[width * height * 4];
            int maskRowBytes = (width + 7) / 8;
            for (int y = 0; y < height; y++)
            {
                for (int x = 0; x < width; x++)
                {
                    int pixelIndex = (y * width + x) * 4;
                    bool opaque = (mask[y * maskRowBytes + (x >> 3)] & (0x80 >> (x & 7))) != 0;
                    bgra[pixelIndex] = pixels[pixelIndex];
                    bgra[pixelIndex + 1] = pixels[pixelIndex + 1];
                    bgra[pixelIndex + 2] = pixels[pixelIndex + 2];
                    bgra[pixelIndex + 3] = opaque ? (byte)255 : (byte)0;
                }
            }

            return new CursorImage { Width = width, Height = height, HotspotX = hotspotX, HotspotY = hotspotY, Bgra = bgra };
        }

        private void HandleColorMapEntries()
        {
            reader.ReadU8(); // padding
            reader.ReadU16(); // first colour
            int count = reader.ReadU16();
            reader.Skip(count * 6); // we always request true colour, so the map is not needed
        }

        private void HandleServerCutText()
        {
            reader.Skip(3); // padding
            uint length = reader.ReadU32();
            if (length > 16 * 1024 * 1024) throw new VncProtocolException("Server sent an oversized clipboard text.");
            byte[] data = reader.ReadBytes((int)length);
            string text = utf8ClipboardSupported
                ? Encoding.UTF8.GetString(data)
                : DecodeLatin1(data);
            RaiseClipboardReceived(text);
        }

        // ------------------------------------------------------------------
        // Framebuffer helpers (fbLock must be held)
        // ------------------------------------------------------------------

        private static void ValidateDimensions(int width, int height)
        {
            if (width < 1 || height < 1 || width > 16384 || height > 16384 || (long)width * height > 80000000L)
            {
                throw new VncProtocolException("Server reported an unsupported framebuffer size (" + width + " x " + height + ").");
            }
        }

        private void ValidateRectLocked(int x, int y, int w, int h)
        {
            if (x < 0 || y < 0 || w < 0 || h < 0 || x + w > fbWidth || y + h > fbHeight)
            {
                throw new VncProtocolException("Server sent a rectangle outside the framebuffer.");
            }
        }

        private void ResizeFramebufferLocked(int width, int height)
        {
            ValidateDimensions(width, height);
            byte[] resized = new byte[width * height * 4];
            int copyWidth = Math.Min(fbWidth, width);
            int copyHeight = Math.Min(fbHeight, height);
            for (int row = 0; row < copyHeight; row++)
            {
                Buffer.BlockCopy(framebuffer, row * fbWidth * 4, resized, row * width * 4, copyWidth * 4);
            }
            framebuffer = resized;
            fbWidth = width;
            fbHeight = height;
        }

        private void FillRectLocked(int x, int y, int w, int h, byte b, byte g, byte r)
        {
            if (w <= 0 || h <= 0) return;
            int x0 = Math.Max(0, x);
            int y0 = Math.Max(0, y);
            int x1 = Math.Min(fbWidth, x + w);
            int y1 = Math.Min(fbHeight, y + h);
            if (x1 <= x0 || y1 <= y0) return;

            int pixelWidth = x1 - x0;
            int rowBytes = pixelWidth * 4;
            int firstRowOffset = (y0 * fbWidth + x0) * 4;
            for (int i = 0; i < pixelWidth; i++)
            {
                int offset = firstRowOffset + i * 4;
                framebuffer[offset] = b;
                framebuffer[offset + 1] = g;
                framebuffer[offset + 2] = r;
                framebuffer[offset + 3] = 0;
            }
            for (int row = y0 + 1; row < y1; row++)
            {
                Buffer.BlockCopy(framebuffer, firstRowOffset, framebuffer, (row * fbWidth + x0) * 4, rowBytes);
            }
        }

        private void FillSubRectLocked(int clipX, int clipY, int clipW, int clipH,
                                       int x, int y, int w, int h, byte b, byte g, byte r)
        {
            int x0 = Math.Max(clipX, x);
            int y0 = Math.Max(clipY, y);
            int x1 = Math.Min(clipX + clipW, x + w);
            int y1 = Math.Min(clipY + clipH, y + h);
            if (x1 <= x0 || y1 <= y0) return;
            FillRectLocked(x0, y0, x1 - x0, y1 - y0, b, g, r);
        }

        // ------------------------------------------------------------------
        // Input
        // ------------------------------------------------------------------

        public bool SendKeyEvent(uint keysym, bool down)
        {
            if (!IsConnected) return false;
            byte[] message = new byte[8];
            message[0] = 4;
            message[1] = (byte)(down ? 1 : 0);
            WriteU32(message, 4, keysym);
            return TrySend(message);
        }

        /// <summary>Presses the keys in order and releases them in reverse order.</summary>
        public bool SendKeyCombo(params uint[] keysyms)
        {
            if (!IsConnected || keysyms == null || keysyms.Length == 0) return false;
            for (int i = 0; i < keysyms.Length; i++)
            {
                if (!SendKeyEvent(keysyms[i], true)) return false;
            }
            for (int i = keysyms.Length - 1; i >= 0; i--)
            {
                if (!SendKeyEvent(keysyms[i], false)) return false;
            }
            return true;
        }

        /// <summary>
        /// Sends ClientCutText (message type 6) to update the server-side clipboard.
        /// Newer GoVNC servers negotiate UTF-8 via EncodingClipboardUtf8; older
        /// RFB servers fall back to ISO-8859-1. Callers normalize line endings to
        /// '\n' and keep the encoded text within MaxClipboardBytes.
        /// Returns false when not connected, when the text is too large, or on a send error.
        /// </summary>
        public bool SendClientCutText(string text)
        {
            if (!IsConnected) return false;
            if (text == null) text = "";
            Encoding encoding = utf8ClipboardSupported ? Encoding.UTF8 : Encoding.GetEncoding(28591);
            byte[] data = encoding.GetBytes(text);
            if (data.Length > MaxClipboardBytes) return false;

            byte[] message = new byte[8 + data.Length];
            message[0] = 6; // ClientCutText; bytes 1-3 are padding
            WriteU32(message, 4, (uint)data.Length);
            Buffer.BlockCopy(data, 0, message, 8, data.Length);
            return TrySend(message);
        }

        public bool SendPointerEvent(int buttonMask, int x, int y)
        {
            if (!IsConnected) return false;
            if (x < 0) x = 0;
            if (y < 0) y = 0;
            int width = Width;
            int height = Height;
            if (x >= width) x = width - 1;
            if (y >= height) y = height - 1;

            byte[] message = new byte[6];
            message[0] = 5;
            message[1] = (byte)(buttonMask & 0xFF);
            message[2] = (byte)(x >> 8); message[3] = (byte)x;
            message[4] = (byte)(y >> 8); message[5] = (byte)y;
            return TrySend(message);
        }

        // ------------------------------------------------------------------
        // Framebuffer access for rendering
        // ------------------------------------------------------------------

        /// <summary>
        /// Invokes the callback with the live framebuffer while holding its lock.
        /// The callback must copy the pixels and must not block or call back into RfbClient.
        /// Buffer layout is BGRA (32 bits per pixel) with length width*height*4.
        /// </summary>
        public void ReadFramebuffer(Action<byte[], int, int> consumer)
        {
            if (consumer == null) throw new ArgumentNullException("consumer");
            lock (fbLock)
            {
                if (framebuffer == null) consumer(new byte[0], 0, 0);
                else consumer(framebuffer, fbWidth, fbHeight);
            }
        }

        // ------------------------------------------------------------------
        // Closing and events
        // ------------------------------------------------------------------

        public void Close()
        {
            closing = true;
            connected = false;
            TcpClient client;
            Stream activeStream;
            lock (stateLock)
            {
                client = tcp;
                activeStream = stream;
                stream = null;
                sslStream = null;
                rawStream = null;
            }
            try { if (activeStream != null) activeStream.Close(); }
            catch (Exception) { }
            try { if (client != null) client.Close(); }
            catch (Exception) { }
        }

        public void Dispose()
        {
            Close();
        }

        private void TrySetReadTimeout(int milliseconds)
        {
            try
            {
                // The read timeout can only be set on the underlying TCP stream; relay
                // streams are WebSocket-backed and rely on close/expiry instead.
                NetworkStream s;
                lock (stateLock) s = rawStream as NetworkStream;
                if (s != null) s.ReadTimeout = milliseconds <= 0 ? Timeout.Infinite : milliseconds;
            }
            catch (Exception)
            {
                // The connection may already be gone; the read loop will notice.
            }
        }

        private static string DescribeSocketError(SocketException ex, string host, int port)
        {
            switch (ex.SocketErrorCode)
            {
                case SocketError.ConnectionRefused:
                    return "Connection refused by " + host + ":" + port + ". Is the VNC server running and listening on that port?";
                case SocketError.HostNotFound:
                case SocketError.NoData:
                case SocketError.TryAgain:
                    return "Host not found: " + host + ".";
                case SocketError.TimedOut:
                    return "Connection timed out.";
                case SocketError.NetworkUnreachable:
                    return "Network unreachable.";
                case SocketError.HostUnreachable:
                case SocketError.HostDown:
                    return "Host unreachable: " + host + ".";
                case SocketError.ConnectionReset:
                    return "Connection reset by the server.";
                case SocketError.AccessDenied:
                    return "Connection blocked by a firewall or security policy.";
                default:
                    return "Connection failed: " + ex.Message;
            }
        }

        private static string DescribeReadError(Exception ex)
        {
            if (ex is EndOfStreamException) return "The VNC server closed the connection.";
            IOException io = ex as IOException;
            if (io != null)
            {
                SocketException socket = io.InnerException as SocketException;
                if (socket != null)
                {
                    switch (socket.SocketErrorCode)
                    {
                        case SocketError.TimedOut:
                            return "Timed out waiting for the VNC server.";
                        case SocketError.ConnectionReset:
                            return "Connection reset by the VNC server.";
                        case SocketError.ConnectionAborted:
                            return "Connection aborted.";
                        case SocketError.Shutdown:
                            return "The VNC server closed the connection.";
                    }
                }
                return "Connection lost: " + io.Message;
            }
            return "Connection lost: " + ex.Message;
        }

        private void SetLastEncoding(string name)
        {
            lock (stateLock) lastEncoding = name;
        }

        private void RaiseFrameUpdated()
        {
            Action<RfbClient> handler = FrameUpdated;
            if (handler == null) return;
            try { handler(this); }
            catch (Exception) { }
        }

        private void RaiseCursorUpdated(CursorImage cursor)
        {
            Action<RfbClient, CursorImage> handler = CursorUpdated;
            if (handler == null) return;
            try { handler(this, cursor); }
            catch (Exception) { }
        }

        private void RaiseClipboardReceived(string text)
        {
            Action<RfbClient, string> handler = ClipboardReceived;
            if (handler == null) return;
            try { handler(this, text); }
            catch (Exception) { }
        }

        private void RaiseBell()
        {
            Action<RfbClient> handler = Bell;
            if (handler == null) return;
            try { handler(this); }
            catch (Exception) { }
        }

        // ------------------------------------------------------------------
        // Wire helpers
        // ------------------------------------------------------------------

        private void WriteAscii(string text)
        {
            WriteExact(Encoding.ASCII.GetBytes(text));
        }

        private void WriteExact(byte[] data)
        {
            lock (writeLock)
            {
                Stream s;
                lock (stateLock) s = stream;
                if (s == null || closing) throw new VncConnectException("Connection is closed.");
                s.Write(data, 0, data.Length);
            }
        }

        private bool TrySend(byte[] message)
        {
            if (closing) return false;
            try
            {
                lock (writeLock)
                {
                    Stream s;
                    lock (stateLock) s = stream;
                    if (s == null || closing) return false;
                    s.Write(message, 0, message.Length);
                    return true;
                }
            }
            catch (IOException) { return false; }
            catch (ObjectDisposedException) { return false; }
            catch (InvalidOperationException) { return false; }
            catch (AuthenticationException) { return false; }
            catch (NotSupportedException) { return false; }
        }

        private static void WriteU32(byte[] buffer, int offset, uint value)
        {
            buffer[offset] = (byte)(value >> 24);
            buffer[offset + 1] = (byte)(value >> 16);
            buffer[offset + 2] = (byte)(value >> 8);
            buffer[offset + 3] = (byte)value;
        }
    }
}
