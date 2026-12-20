using System;
using System.Drawing;
using System.IO;

namespace GoVnc.Server
{
    /// <summary>
    /// Connection-wide zlib/DEFLATE stream used by RFB ZRLE. The framework
    /// DeflateStream does not emit a sync-flush marker on Flush(), so this
    /// writes fixed-Huffman DEFLATE blocks (LZ77 + Huffman) followed by an
    /// empty stored block (Z_SYNC_FLUSH) for each rectangle. Output is written
    /// directly to the destination stream so a long session does not retain
    /// every compressed frame in memory.
    /// </summary>
    internal sealed class ZlibDeflateStreamEncoder
    {
        private readonly int[] hashHead;
        private readonly int[] hashEpoch;
        private readonly int hashMask;
        private readonly int[] previous;
        private int epoch;
        private bool headerWritten;

        public ZlibDeflateStreamEncoder()
        {
            hashHead = new int[16384];
            hashEpoch = new int[16384];
            hashMask = hashHead.Length - 1;
            previous = new int[1 << 16];
        }

        public int CompressRectangle(byte[] input, int offset, int length, Stream destination)
        {
            long start = destination.Position;
            if (!headerWritten)
            {
                destination.WriteByte(0x78); // CMF=0x78 (deflate, 32K window)
                destination.WriteByte(0x01); // FLG=0x01 (fastest, valid check bits)
                headerWritten = true;
            }
            if (epoch == int.MaxValue)
            {
                Array.Clear(hashEpoch, 0, hashEpoch.Length);
                epoch = 1;
            }
            else
            {
                epoch++;
            }

            BitWriter writer = new BitWriter(destination);
            writer.WriteBits(0, 1); // BFINAL = 0
            writer.WriteBits(1, 2); // BTYPE = fixed Huffman

            LZ77.Encode(input, offset, length, writer, hashHead, hashEpoch, epoch, hashMask, previous);

            EmitSymbol(writer, 256); // end of block
            // Empty stored block = Z_SYNC_FLUSH boundary for the connection stream.
            writer.WriteBits(0, 1); // BFINAL = 0
            writer.WriteBits(0, 2); // BTYPE = stored
            writer.AlignToByte();
            destination.WriteByte(0x00); // LEN = 0
            destination.WriteByte(0x00);
            destination.WriteByte(0xFF); // NLEN = 0xFFFF
            destination.WriteByte(0xFF);
            return checked((int)(destination.Position - start));
        }

        private static readonly int[] FixedLitCode = new int[288];
        private static readonly int[] FixedLitLen = new int[288];
        private static readonly int[] LengthBase = {
            3,4,5,6,7,8,9,10,11,13,15,17,19,23,27,31,35,43,51,59,67,83,99,115,131,163,195,227,258
        };
        private static readonly int[] LengthExtra = {
            0,0,0,0,0,0,0,0,1,1,1,1,2,2,2,2,3,3,3,3,4,4,4,4,5,5,5,5,0
        };
        private static readonly int[] DistBase = {
            1,2,3,4,5,7,9,13,17,25,33,49,65,97,129,193,257,385,513,769,1025,1537,2049,3073,4097,6145,8193,12289,16385,24577
        };
        private static readonly int[] DistExtra = {
            0,0,0,0,1,1,2,2,3,3,4,4,5,5,6,6,7,7,8,8,9,9,10,10,11,11,12,12,13,13
        };

        static ZlibDeflateStreamEncoder()
        {
            for (int i = 0; i <= 143; i++) { FixedLitCode[i] = 0x30 + i; FixedLitLen[i] = 8; }
            for (int i = 144; i <= 255; i++) { FixedLitCode[i] = 0x190 + (i - 144); FixedLitLen[i] = 9; }
            for (int i = 256; i <= 279; i++) { FixedLitCode[i] = i - 256; FixedLitLen[i] = 7; }
            for (int i = 280; i <= 287; i++) { FixedLitCode[i] = 0xC0 + (i - 280); FixedLitLen[i] = 8; }
        }

        private static void EmitSymbol(BitWriter writer, int symbol)
        {
            writer.WriteCode(FixedLitCode[symbol], FixedLitLen[symbol]);
        }

        private static int ReverseBits(int value, int bits)
        {
            int reversed = 0;
            for (int i = 0; i < bits; i++)
            {
                reversed = (reversed << 1) | (value & 1);
                value >>= 1;
            }
            return reversed;
        }

        private static int FindLengthIndex(int length)
        {
            int index = 0;
            for (int i = 0; i < LengthBase.Length; i++)
            {
                if (LengthBase[i] <= length) index = i; else break;
            }
            return index;
        }

        private static int FindDistanceIndex(int distance)
        {
            int index = 0;
            for (int i = 0; i < DistBase.Length; i++)
            {
                if (DistBase[i] <= distance) index = i; else break;
            }
            return index;
        }

        private static class LZ77
        {
            public static void Encode(byte[] input, int offset, int length, BitWriter writer,
                                      int[] head, int[] headEpoch, int epoch, int hashMask, int[] prev)
            {
                int n = length;
                int pos = 0;
                while (pos < n)
                {
                    int bestLen = 0;
                    int bestDist = 0;
                    if (pos + 2 < n)
                    {
                        int h = Hash(input, offset, pos) & hashMask;
                        int cur = headEpoch[h] == epoch ? head[h] : -1;
                        int minPos = pos - 32768;
                        if (minPos < 0) minPos = 0;
                        int chain = 0;
                        int maxMatch = n - pos;
                        if (maxMatch > 258) maxMatch = 258;
                        while (cur >= minPos && cur >= 0 && chain < 24)
                        {
                            if (input[offset + cur] == input[offset + pos] &&
                                input[offset + cur + 1] == input[offset + pos + 1])
                            {
                                int match = 2;
                                while (match < maxMatch && input[offset + cur + match] == input[offset + pos + match])
                                {
                                    match++;
                                }
                                if (match > bestLen)
                                {
                                    bestLen = match;
                                    bestDist = pos - cur;
                                    if (bestLen >= maxMatch) break;
                                }
                            }
                            cur = prev[cur & 65535];
                            chain++;
                        }
                        prev[pos & 65535] = headEpoch[h] == epoch ? head[h] : -1;
                        head[h] = pos;
                        headEpoch[h] = epoch;
                    }

                    if (bestLen >= 3)
                    {
                        int lengthIndex = FindLengthIndex(bestLen);
                        EmitSymbol(writer, 257 + lengthIndex);
                        int extraBits = LengthExtra[lengthIndex];
                        if (extraBits > 0)
                        {
                            writer.WriteBits(bestLen - LengthBase[lengthIndex], extraBits);
                        }
                        int distIndex = FindDistanceIndex(bestDist);
                        writer.WriteCode(distIndex, 5);
                        extraBits = DistExtra[distIndex];
                        if (extraBits > 0)
                        {
                            writer.WriteBits(bestDist - DistBase[distIndex], extraBits);
                        }
                        // Insert the skipped match positions into the hash chains.
                        int end = pos + bestLen;
                        for (int p = pos + 1; p < end && p + 2 < n; p++)
                        {
                            int h2 = Hash(input, offset, p) & hashMask;
                            prev[p & 65535] = headEpoch[h2] == epoch ? head[h2] : -1;
                            head[h2] = p;
                            headEpoch[h2] = epoch;
                        }
                        pos = end;
                    }
                    else
                    {
                        EmitSymbol(writer, input[offset + pos]);
                        pos++;
                    }
                }
            }

            private static int Hash(byte[] input, int offset, int pos)
            {
                return ((input[offset + pos] * 251 + input[offset + pos + 1]) * 251 + input[offset + pos + 2]);
            }
        }

        private sealed class BitWriter
        {
            private readonly Stream stream;
            private int bitBuffer;
            private int bitCount;

            public BitWriter(Stream stream)
            {
                this.stream = stream;
            }

            public void WriteBits(int value, int count)
            {
                if (count <= 0) return;
                bitBuffer |= (value & ((1 << count) - 1)) << bitCount;
                bitCount += count;
                while (bitCount >= 8)
                {
                    stream.WriteByte((byte)(bitBuffer & 0xFF));
                    bitBuffer >>= 8;
                    bitCount -= 8;
                }
            }

            public void WriteCode(int code, int bits)
            {
                WriteBits(ReverseBits(code, bits), bits);
            }

            public void AlignToByte()
            {
                if (bitCount > 0)
                {
                    stream.WriteByte((byte)(bitBuffer & 0xFF));
                    bitBuffer = 0;
                    bitCount = 0;
                }
            }
        }
    }

    /// <summary>
    /// Encodes framebuffer rectangles as ZRLE (encoding 16) payloads. Scratch
    /// arrays and the raw tile buffer are reused across tiles/frames to avoid
    /// per-tile allocations in the capture path.
    /// </summary>
    internal sealed class ZrleEncoder
    {
        private const int TileSize = 64;
        private const int MaxPalette = 127;

        private readonly byte[] pixels = new byte[TileSize * TileSize * 3];
        private readonly int[] colorToIndex = new int[256];
        private readonly bool[] used = new bool[256];
        private readonly byte[] palette = new byte[MaxPalette * 3];
        private readonly byte[] indices = new byte[TileSize * TileSize];
        private readonly byte[] paletteRleBuffer = new byte[1 + MaxPalette * 3 + TileSize * TileSize + 16];
        private readonly byte[] packedPaletteBuffer = new byte[1 + MaxPalette * 3 + (TileSize * TileSize + 1) / 2 + 16];
        private readonly byte[] plainRleBuffer = new byte[1 + TileSize * TileSize * 5 + 16];
        private readonly MemoryStream rawOutput = new MemoryStream(256 * 1024);

        public byte[] RawBuffer
        {
            get { return rawOutput.GetBuffer(); }
        }

        /// <summary>Encodes one rectangle into the reusable raw buffer and returns its length.</summary>
        public int EncodeRectangle(byte[] frame, int frameWidth, Rectangle rect)
        {
            rawOutput.SetLength(0);
            rawOutput.Position = 0;
            for (int tileY = 0; tileY < rect.Height; tileY += TileSize)
            {
                int th = Math.Min(TileSize, rect.Height - tileY);
                for (int tileX = 0; tileX < rect.Width; tileX += TileSize)
                {
                    int tw = Math.Min(TileSize, rect.Width - tileX);
                    EncodeTile(frame, frameWidth, rect.X + tileX, rect.Y + tileY, tw, th);
                }
            }
            return (int)rawOutput.Length;
        }

        private void EncodeTile(byte[] frame, int frameWidth, int x, int y, int width, int height)
        {
            int stride = frameWidth * 4;
            int total = width * height;
            int pixelBytes = total * 3;
            int p = 0;
            for (int row = 0; row < height; row++)
            {
                int offset = (y + row) * stride + x * 4;
                for (int col = 0; col < width; col++)
                {
                    pixels[p++] = frame[offset];
                    pixels[p++] = frame[offset + 1];
                    pixels[p++] = frame[offset + 2];
                    offset += 4;
                }
            }

            // Single-colour tile.
            bool solid = true;
            for (int i = 3; i < pixelBytes; i += 3)
            {
                if (pixels[i] != pixels[0] || pixels[i + 1] != pixels[1] || pixels[i + 2] != pixels[2])
                {
                    solid = false;
                    break;
                }
            }
            if (solid)
            {
                rawOutput.WriteByte(1);
                rawOutput.Write(pixels, 0, 3);
                return;
            }

            Array.Clear(used, 0, used.Length);
            int paletteCount = 0;
            bool paletteOverflow = false;
            for (int i = 0; i < total; i++)
            {
                int b = pixels[i * 3];
                int g = pixels[i * 3 + 1];
                int r = pixels[i * 3 + 2];
                int key = (b << 16) | (g << 8) | r;
                int hash = ((b * 251 + g) * 251 + r) & 0xFF;
                int index = -1;
                int probe = hash;
                for (int step = 0; step < 128; step++)
                {
                    if (!used[probe])
                    {
                        if (paletteCount >= MaxPalette)
                        {
                            paletteOverflow = true;
                            break;
                        }
                        used[probe] = true;
                        colorToIndex[probe] = key | (paletteCount << 24);
                        index = paletteCount;
                        palette[paletteCount * 3] = (byte)b;
                        palette[paletteCount * 3 + 1] = (byte)g;
                        palette[paletteCount * 3 + 2] = (byte)r;
                        paletteCount++;
                        break;
                    }
                    if ((colorToIndex[probe] & 0xFFFFFF) == key)
                    {
                        index = colorToIndex[probe] >> 24;
                        break;
                    }
                    probe = (probe + 1) & 0xFF;
                }
                if (paletteOverflow || index < 0)
                {
                    paletteOverflow = true;
                    break;
                }
                indices[i] = (byte)index;
            }

            byte[] bestBuffer = null;
            int bestLength = int.MaxValue;
            if (!paletteOverflow && paletteCount <= MaxPalette)
            {
                // Palette RLE candidate (subencoding 128 + palette size).
                bestLength = BuildPaletteRle(palette, paletteCount, indices, total);
                bestBuffer = paletteRleBuffer;

                if (paletteCount <= 16)
                {
                    int packedLength = BuildPackedPalette(palette, paletteCount, indices, width, height);
                    if (packedLength < bestLength)
                    {
                        bestLength = packedLength;
                        bestBuffer = packedPaletteBuffer;
                    }
                }
            }

            // Plain RLE candidate and raw candidate.
            int plainLength = BuildPlainRle(pixels, total);
            if (plainLength < bestLength)
            {
                bestLength = plainLength;
                bestBuffer = plainRleBuffer;
            }
            int rawLength = 1 + pixelBytes;
            if (rawLength < bestLength)
            {
                bestBuffer = null;
                bestLength = rawLength;
            }
            if (bestBuffer == null)
            {
                rawOutput.WriteByte(0);
                rawOutput.Write(pixels, 0, pixelBytes);
            }
            else
            {
                rawOutput.Write(bestBuffer, 0, bestLength);
            }
        }

        private int BuildPackedPalette(byte[] palette, int paletteCount, byte[] indices, int width, int height)
        {
            int bits = paletteCount <= 2 ? 1 : (paletteCount <= 4 ? 2 : 4);
            int rowBytes = (width * bits + 7) / 8;
            int length = 1 + paletteCount * 3 + rowBytes * height;
            Array.Clear(packedPaletteBuffer, 0, length);
            packedPaletteBuffer[0] = (byte)paletteCount;
            Buffer.BlockCopy(palette, 0, packedPaletteBuffer, 1, paletteCount * 3);
            int outPos = 1 + paletteCount * 3;
            for (int row = 0; row < height; row++)
            {
                int rowStart = outPos;
                int bitPos = 0;
                for (int col = 0; col < width; col++)
                {
                    byte index = indices[row * width + col];
                    if (bits == 1)
                    {
                        if (index != 0) packedPaletteBuffer[rowStart + (bitPos >> 3)] |= (byte)(0x80 >> (bitPos & 7));
                        bitPos++;
                    }
                    else if (bits == 2)
                    {
                        packedPaletteBuffer[rowStart + (bitPos >> 3)] |= (byte)((index & 3) << (6 - (bitPos & 7)));
                        bitPos += 2;
                    }
                    else
                    {
                        packedPaletteBuffer[rowStart + (bitPos >> 3)] |= (byte)((index & 0x0F) << (4 - (bitPos & 7)));
                        bitPos += 4;
                    }
                }
                outPos += rowBytes;
            }
            return length;
        }

        private int BuildPaletteRle(byte[] palette, int paletteCount, byte[] indices, int total)
        {
            int pos = 0;
            paletteRleBuffer[pos++] = (byte)(128 + paletteCount);
            Buffer.BlockCopy(palette, 0, paletteRleBuffer, pos, paletteCount * 3);
            pos += paletteCount * 3;
            int indexPos = 0;
            while (indexPos < total)
            {
                byte index = indices[indexPos];
                int run = 1;
                while (indexPos + run < total && indices[indexPos + run] == index && run < 4096) run++;
                if (run == 1)
                {
                    paletteRleBuffer[pos++] = index;
                }
                else
                {
                    paletteRleBuffer[pos++] = (byte)(0x80 | index);
                    WriteRunLength(paletteRleBuffer, ref pos, run - 1);
                }
                indexPos += run;
            }
            return pos;
        }

        private int BuildPlainRle(byte[] pixels, int total)
        {
            int pos = 0;
            plainRleBuffer[pos++] = 128;
            int pixelPos = 0;
            while (pixelPos < total)
            {
                int offset = pixelPos * 3;
                int run = 1;
                while (pixelPos + run < total &&
                       pixels[(pixelPos + run) * 3] == pixels[offset] &&
                       pixels[(pixelPos + run) * 3 + 1] == pixels[offset + 1] &&
                       pixels[(pixelPos + run) * 3 + 2] == pixels[offset + 2] &&
                       run < 4096)
                {
                    run++;
                }
                plainRleBuffer[pos++] = pixels[offset];
                plainRleBuffer[pos++] = pixels[offset + 1];
                plainRleBuffer[pos++] = pixels[offset + 2];
                WriteRunLength(plainRleBuffer, ref pos, run - 1);
                pixelPos += run;
            }
            return pos;
        }

        private static void WriteRunLength(byte[] buffer, ref int pos, int value)
        {
            while (value >= 255)
            {
                buffer[pos++] = 255;
                value -= 255;
            }
            buffer[pos++] = (byte)value;
        }
    }
}
