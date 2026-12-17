using System;
using System.Collections.Generic;
using System.IO;
using System.Net.WebSockets;
using System.Threading;

namespace GoVnc
{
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
        private byte[] current;
        private int currentOffset;
        private volatile bool closed;
        private volatile string closeReason;
        private const int MaxWriteChunk = 32 * 1024;

        private WebSocketStream(ClientWebSocket socket)
        {
            this.socket = socket;
        }

        public static WebSocketStream Connect(string url, string bearerToken, int timeoutMs)
        {
            Uri uri;
            if (!Uri.TryCreate(url, UriKind.Absolute, out uri) ||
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
                throw new IOException("Timed out connecting to the OpenRMM remote relay.");
            }
            catch (Exception ex)
            {
                try { socket.Abort(); } catch (Exception) { }
                throw new IOException("Could not connect to the OpenRMM remote relay: " + ex.Message, ex);
            }
        }

        public string CloseReason
        {
            get { return closeReason ?? ""; }
        }

        private byte[] ReceiveMessage()
        {
            while (true)
            {
                byte[] buffer = new byte[64 * 1024];
                MemoryStream assembled = new MemoryStream();
                WebSocketReceiveResult result;
                try
                {
                    result = socket.ReceiveAsync(new ArraySegment<byte>(buffer), CancellationToken.None).GetAwaiter().GetResult();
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

                assembled.Write(buffer, 0, result.Count);
                while (!result.EndOfMessage)
                {
                    result = socket.ReceiveAsync(new ArraySegment<byte>(buffer), CancellationToken.None).GetAwaiter().GetResult();
                    if (result.MessageType == WebSocketMessageType.Close)
                    {
                        closeReason = result.CloseStatusDescription ?? "Session closed.";
                        closed = true;
                        return null;
                    }
                    if (result.MessageType == WebSocketMessageType.Binary)
                    {
                        assembled.Write(buffer, 0, result.Count);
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
