using System;
using System.IO;

namespace GoVnc
{
    /// <summary>
    /// Small buffered reader for the big-endian RFB wire format. Only the
    /// network thread uses this class.
    /// </summary>
    internal sealed class RfbReader
    {
        private readonly Stream stream;
        private readonly byte[] buffer;
        private int position;
        private int length;
        private long bytesRead;

        /// <summary>
        /// Application-level bytes pulled from the underlying stream (after TLS
        /// decryption when the connection is encrypted). Used for telemetry.
        /// </summary>
        public long BytesRead { get { return bytesRead; } }

        public RfbReader(Stream stream)
        {
            if (stream == null) throw new ArgumentNullException("stream");
            this.stream = stream;
            this.buffer = new byte[65536];
        }

        private void Fill()
        {
            position = 0;
            length = stream.Read(buffer, 0, buffer.Length);
            if (length <= 0)
            {
                length = 0;
                throw new EndOfStreamException("The VNC server closed the connection.");
            }
            bytesRead += length;
        }

        public int ReadU8()
        {
            if (position >= length) Fill();
            return buffer[position++];
        }

        public int ReadU16()
        {
            int a = ReadU8();
            int b = ReadU8();
            return (a << 8) | b;
        }

        public uint ReadU32()
        {
            uint a = (uint)ReadU8();
            uint b = (uint)ReadU8();
            uint c = (uint)ReadU8();
            uint d = (uint)ReadU8();
            return (a << 24) | (b << 16) | (c << 8) | d;
        }

        public int ReadS32()
        {
            return unchecked((int)ReadU32());
        }

        public byte[] ReadBytes(int count)
        {
            if (count < 0) throw new ArgumentOutOfRangeException("count");
            byte[] result = new byte[count];
            ReadExact(result, 0, count);
            return result;
        }

        public void ReadExact(byte[] destination, int offset, int count)
        {
            if (count <= 0) return;

            // Consume whatever is already in the buffer first.
            int buffered = Math.Min(count, length - position);
            if (buffered > 0)
            {
                Buffer.BlockCopy(buffer, position, destination, offset, buffered);
                position += buffered;
                offset += buffered;
                count -= buffered;
            }

            while (count > 0)
            {
                if (position < length)
                {
                    int take = Math.Min(count, length - position);
                    Buffer.BlockCopy(buffer, position, destination, offset, take);
                    position += take;
                    offset += take;
                    count -= take;
                }
                else if (count >= buffer.Length)
                {
                    // Large payload (raw pixels): read straight into the caller's buffer.
                    int read = stream.Read(destination, offset, count);
                    if (read <= 0) throw new EndOfStreamException("The VNC server closed the connection.");
                    bytesRead += read;
                    offset += read;
                    count -= read;
                }
                else
                {
                    Fill();
                }
            }
        }

        public void Skip(int count)
        {
            if (count <= 0) return;
            int buffered = Math.Min(count, length - position);
            position += buffered;
            count -= buffered;
            while (count > 0)
            {
                if (position < length)
                {
                    int take = Math.Min(count, length - position);
                    position += take;
                    count -= take;
                }
                else
                {
                    Fill();
                }
            }
        }
    }
}
