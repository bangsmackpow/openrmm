using System;
using System.Collections.Generic;
using System.IO;
using System.Net.WebSockets;
using System.Text.RegularExpressions;
using System.Threading;

namespace GoVnc
{
    /// <summary>Connection failure to the OpenRMM relay, with retry classification.</summary>
    public sealed class RelayConnectionException : IOException
    {
        public bool Transient { get; private set; }

        public RelayConnectionException(string message, bool transient) : base(message)
        {
            Transient = transient;
        }

        public RelayConnectionException(string message, bool transient, Exception inner) : base(message, inner)
        {
            Transient = transient;
        }
    }

    /// <summary>
    /// Presents a WebSocket binary message stream as a normal Stream so the
    /// existing RFB codec can run over Cloudflare's remote-session relay. Writes
    /// are chunked into bounded WebSocket messages; reads concatenate incoming
    /// binary messages into a byte stream.
    /// </summary>
    public sealed class WebSocketStream : Stream
    {
        private readonly ClientWebSocket socket;
        private readonly Queue<byte[]> received = new Queue<byte[]>();
        private readonly object readLock = new object();
        private readonly object writeLock = new object();
        private readonly byte[] receiveBuffer = new byte[64 * 1024];
        private byte[] current;
        private int currentOffset;
        private volatile bool closed;
        private volatile string closeReason;
        private const int MaxWriteChunk = 64 * 1024;

        private WebSocketStream(ClientWebSocket socket)
        {
            this.socket = socket;
        }

        public static string StripFragment(string url)
        {
            if (string.IsNullOrEmpty(url)) return "";
            int fragment = url.IndexOf('#');
            return fragment >= 0 ? url.Substring(0, fragment) : url;
        }

        public static string GetFragmentParam(string url, string name)
        {
            if (string.IsNullOrEmpty(url)) return "";
            int fragment = url.IndexOf('#');
            if (fragment < 0 || fragment == url.Length - 1) return "";
            string raw = url.Substring(fragment + 1);
            foreach (string pair in raw.Split('&'))
            {
                if (pair.Length == 0) continue;
                int eq = pair.IndexOf('=');
                string key = eq >= 0 ? pair.Substring(0, eq) : pair;
                string value = eq >= 0 ? pair.Substring(eq + 1) : "";
                if (string.Equals(Uri.UnescapeDataString(key), name, StringComparison.OrdinalIgnoreCase))
                    return Uri.UnescapeDataString(value);
            }
            return "";
        }

        public static WebSocketStream Connect(string url, string bearerToken, int timeoutMs)
        {
            string cleanUrl = StripFragment(url ?? "");
            if (string.IsNullOrEmpty(bearerToken))
            {
                bearerToken = GetFragmentParam(url ?? "", "ticket");
            }
            Uri uri;
            if (!Uri.TryCreate(cleanUrl, UriKind.Absolute, out uri) ||
                (uri.Scheme != "ws" && uri.Scheme != "wss"))
            {
                throw new ArgumentException("Relay URL must start with ws:// or wss://.", "url");
            }

            ClientWebSocket socket = new ClientWebSocket();
            try
            {
                socket.Options.SetBuffer(64 * 1024, 64 * 1024);
                if (!string.IsNullOrEmpty(bearerToken))
                {
                    socket.Options.SetRequestHeader("Authorization", "Bearer " + bearerToken);
                }
                using (CancellationTokenSource cts = new CancellationTokenSource(timeoutMs > 0 ? timeoutMs : 15000))
                {
                    socket.ConnectAsync(uri, cts.Token).GetAwaiter().GetResult();
                }
                return new WebSocketStream(socket);
            }
            catch (OperationCanceledException)
            {
                try { socket.Abort(); } catch (Exception) { }
                throw new RelayConnectionException("Timed out connecting to the OpenRMM remote relay.", true);
            }
            catch (Exception ex)
            {
                try { socket.Abort(); } catch (Exception) { }
                int statusCode = ExtractStatusCode(ex);
                if (statusCode == 401 || statusCode == 403)
                {
                    throw new RelayConnectionException(
                        "The remote session ticket was rejected or has expired. Start remote access again from the OpenRMM console.",
                        false, ex);
                }
                if (statusCode == 404 || statusCode == 410)
                {
                    throw new RelayConnectionException(
                        "The remote session is no longer available. It may have been ended, expired, or failed to start on the endpoint - check the remote session status in the OpenRMM console.",
                        false, ex);
                }
                bool transient = statusCode == 0 || statusCode == 429 || statusCode >= 500;
                throw new RelayConnectionException(
                    "Could not connect to the OpenRMM remote relay: " + ex.Message, transient, ex);
            }
        }

        private static int ExtractStatusCode(Exception ex)
        {
            string combined = "";
            int depth = 0;
            while (ex != null && depth < 5)
            {
                if (!string.IsNullOrEmpty(ex.Message)) combined += " " + ex.Message;
                ex = ex.InnerException;
                depth++;
            }
            Match match = Regex.Match(combined, @"status code\D*([0-9]{3})", RegexOptions.IgnoreCase);
            if (match.Success)
            {
                int code;
                if (int.TryParse(match.Groups[1].Value, out code)) return code;
            }
            match = Regex.Match(combined, @"\b(401|403|404|410|429|500|502|503|504)\b");
            if (match.Success)
            {
                int code;
                if (int.TryParse(match.Groups[1].Value, out code)) return code;
            }
            return 0;
        }

        public string CloseReason
        {
            get { return closeReason ?? ""; }
        }

        private byte[] ReceiveMessage()
        {
            while (true)
            {
                WebSocketReceiveResult result;
                try
                {
                    result = socket.ReceiveAsync(new ArraySegment<byte>(receiveBuffer), CancellationToken.None).GetAwaiter().GetResult();
                }
                catch (Exception ex)
                {
                    if (!closed) closeReason = ex.Message;
                    closed = true;
                    return null;
                }

                if (result.MessageType == WebSocketMessageType.Close)
                {
                    closeReason = result.CloseStatusDescription ?? "Session closed.";
                    closed = true;
                    return null;
                }
                if (result.MessageType != WebSocketMessageType.Binary)
                {
                    continue;
                }

                if (result.EndOfMessage)
                {
                    if (result.Count == 0) continue;
                    byte[] single = new byte[result.Count];
                    Buffer.BlockCopy(receiveBuffer, 0, single, 0, result.Count);
                    return single;
                }

                MemoryStream assembled = new MemoryStream(Math.Max(1024, result.Count * 2));
                assembled.Write(receiveBuffer, 0, result.Count);
                while (!result.EndOfMessage)
                {
                    result = socket.ReceiveAsync(new ArraySegment<byte>(receiveBuffer), CancellationToken.None).GetAwaiter().GetResult();
                    if (result.MessageType == WebSocketMessageType.Close)
                    {
                        closeReason = result.CloseStatusDescription ?? "Session closed.";
                        closed = true;
                        return null;
                    }
                    if (result.MessageType == WebSocketMessageType.Binary)
                    {
                        assembled.Write(receiveBuffer, 0, result.Count);
                    }
                }
                if (assembled.Length > 0)
                {
                    return assembled.ToArray();
                }
            }
        }

        public override int Read(byte[] buffer, int offset, int count)
        {
            if (buffer == null) throw new ArgumentNullException("buffer");
            if (offset < 0 || count < 0 || offset + count > buffer.Length) throw new ArgumentOutOfRangeException();
            if (count == 0) return 0;

            lock (readLock)
            {
                while (true)
                {
                    if (current == null || currentOffset >= current.Length)
                    {
                        current = null;
                        currentOffset = 0;
                        byte[] next = received.Count > 0 ? received.Dequeue() : (closed ? null : ReceiveMessage());
                        if (next == null || next.Length == 0)
                        {
                            if (next == null) return 0;
                            continue;
                        }
                        current = next;
                    }
                    int available = current.Length - currentOffset;
                    int take = Math.Min(available, count);
                    Buffer.BlockCopy(current, currentOffset, buffer, offset, take);
                    currentOffset += take;
                    if (currentOffset >= current.Length)
                    {
                        current = null;
                        currentOffset = 0;
                    }
                    return take;
                }
            }
        }

        public override void Write(byte[] buffer, int offset, int count)
        {
            if (buffer == null) throw new ArgumentNullException("buffer");
            if (offset < 0 || count < 0 || offset + count > buffer.Length) throw new ArgumentOutOfRangeException();
            if (closed) throw new IOException("Remote session is closed.");

            lock (writeLock)
            {
                int sent = 0;
                while (sent < count)
                {
                    int chunk = Math.Min(MaxWriteChunk, count - sent);
                    try
                    {
                        socket.SendAsync(new ArraySegment<byte>(buffer, offset + sent, chunk),
                                         WebSocketMessageType.Binary, true, CancellationToken.None).GetAwaiter().GetResult();
                    }
                    catch (Exception ex)
                    {
                        closed = true;
                        throw new IOException("Remote relay write failed: " + ex.Message, ex);
                    }
                    sent += chunk;
                }
            }
        }

        public override void Flush() { }
        public override bool CanRead { get { return !closed; } }
        public override bool CanSeek { get { return false; } }
        public override bool CanWrite { get { return !closed; } }
        public override long Length { get { throw new NotSupportedException(); } }
        public override long Position
        {
            get { throw new NotSupportedException(); }
            set { throw new NotSupportedException(); }
        }
        public override long Seek(long offset, SeekOrigin origin) { throw new NotSupportedException(); }
        public override void SetLength(long value) { throw new NotSupportedException(); }

        protected override void Dispose(bool disposing)
        {
            closed = true;
            if (disposing)
            {
                try
                {
                    if (socket.State == WebSocketState.Open)
                    {
                        using (CancellationTokenSource cts = new CancellationTokenSource(1500))
                        {
                            socket.CloseAsync(WebSocketCloseStatus.NormalClosure, "closed", cts.Token).GetAwaiter().GetResult();
                        }
                    }
                }
                catch (Exception) { }
                try { socket.Abort(); } catch (Exception) { }
                try { socket.Dispose(); } catch (Exception) { }
            }
            base.Dispose(disposing);
        }
    }
}
