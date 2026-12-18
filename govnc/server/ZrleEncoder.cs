using System;
using System.Drawing;
using System.IO;

namespace GoVnc.Server
{
    /// <summary>
    /// Connection-wide zlib/DEFLATE stream used by RFB ZRLE. The framework
    /// DeflateStream does not emit a sync-flush marker on Flush(), so this
    /// writes fixed-Huffman DEFLATE blocks (LZ77 + Huffman) followed by an
    /// empty stored block (Z_SYNC_FLUSH) for each rectangle.
    /// </summary>
    internal sealed class ZlibDeflateStreamEncoder
    {
        private readonly MemoryStream sink = new MemoryStream();
        private readonly int[] hashHead;
        private readonly int hashMask;
        private readonly int[] previous;
        private int returnedPosition;

        public ZlibDeflateStreamEncoder()
        {
            // zlib header: CMF=0x78 (deflate, 32K window), FLG=0x01 (fastest, valid check bits).
            sink.WriteByte(0x78);
            sink.WriteByte(0x01);
            hashHead = new int[16384];
            hashMask = hashHead.Length - 1;
            previous = new int[1 << 16];
        }

        public byte[] CompressRectangle(byte[] input, int offset, int length)
        {
            BitWriter writer = new BitWriter(sink);
            writer.WriteBits(0, 1); // BFINAL = 0
            writer.WriteBits(1, 2); // BTYPE = fixed Huffman

            ResetTables();
            LZ77.Encode(input, offset, length, writer, hashHead, hashMask, previous);

            EmitSymbol(writer, 256); // end of block
            // Empty stored block = Z_SYNC_FLUSH boundary for the connection stream.
            writer.WriteBits(0, 1); // BFINAL = 0
            writer.WriteBits(0, 2); // BTYPE = stored
            writer.AlignToByte();
            sink.WriteByte(0x00); // LEN = 0
            sink.WriteByte(0x00);
            sink.WriteByte(0xFF); // NLEN = 0xFFFF
            sink.WriteByte(0xFF);

            int end = (int)sink.Position;
            int resultLength = end - returnedPosition;
            byte[] result = new byte[resultLength];
            // The first chunk includes the leading zlib header.
            Buffer.BlockCopy(sink.GetBuffer(), returnedPosition, result, 0, resultLength);
            returnedPosition = end;
            return result;
        }

        private void ResetTables()
        {
            for (int i = 0; i < hashHead.Length; i++) hashHead[i] = -1;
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
                                      int[] head, int hashMask, int[] prev)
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
                        int cur = head[h];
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
                        prev[pos & 65535] = head[h];
                        head[h] = pos;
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
                            prev[p & 65535] = head[h2];
                            head[h2] = p;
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

    /// <summary>Encodes framebuffer rectangles as ZRLE (encoding 16) payloads.</summary>
    internal static class ZrleEncoder
    {
        private const int TileSize = 64;
        private const int MaxPalette = 127;

        public static byte[] EncodeRectangle(byte[] frame, int frameWidth, Rectangle rect)
        {
            using (MemoryStream raw = new MemoryStream())
            {
                for (int tileY = 0; tileY < rect.Height; tileY += TileSize)
                {
                    int th = Math.Min(TileSize, rect.Height - tileY);
                    for (int tileX = 0; tileX < rect.Width; tileX += TileSize)
                    {
                        int tw = Math.Min(TileSize, rect.Width - tileX);
                        EncodeTile(frame, frameWidth, rect.X + tileX, rect.Y + tileY, tw, th, raw);
                    }
                }
                return raw.ToArray();
            }
        }

        private static void EncodeTile(byte[] frame, int frameWidth, int x, int y, int width, int height, MemoryStream output)
        {
            int stride = frameWidth * 4;
            int total = width * height;
            byte[] pixels = new byte[total * 3];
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
            for (int i = 3; i < pixels.Length; i += 3)
            {
                if (pixels[i] != pixels[0] || pixels[i + 1] != pixels[1] || pixels[i + 2] != pixels[2])
                {
                    solid = false;
                    break;
                }
            }
            if (solid)
            {
                output.WriteByte(1);
                output.Write(pixels, 0, 3);
                return;
            }

            int[] colorToIndex = new int[256];
            bool[] used = new bool[256];
            byte[] palette = new byte[MaxPalette * 3];
            byte[] indices = new byte[total];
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

            byte[] bestData = null;
            if (!paletteOverflow && paletteCount <= MaxPalette)
            {
                // Palette RLE candidate (subencoding 128 + palette size).
                byte[] paletteRle = BuildPaletteRle(palette, paletteCount, indices, total);
                bestData = paletteRle;

                if (paletteCount <= 16)
                {
                    byte[] packed = BuildPackedPalette(palette, paletteCount, indices, width, height);
                    if (packed.Length < (bestData != null ? bestData.Length : int.MaxValue)) bestData = packed;
                }
            }

            // Plain RLE candidate and raw candidate.
            byte[] plainRle = BuildPlainRle(pixels, total);
            if (plainRle.Length < (bestData != null ? bestData.Length : int.MaxValue)) bestData = plainRle;
            int rawLength = 1 + pixels.Length;
            if (rawLength < (bestData != null ? bestData.Length : int.MaxValue))
            {
                byte[] raw = new byte[rawLength];
                raw[0] = 0;
                Buffer.BlockCopy(pixels, 0, raw, 1, pixels.Length);
                bestData = raw;
            }
            output.Write(bestData, 0, bestData.Length);
        }

        private static byte[] BuildPackedPalette(byte[] palette, int paletteCount, byte[] indices, int width, int height)
        {
            int bits = paletteCount <= 2 ? 1 : (paletteCount <= 4 ? 2 : 4);
            int rowBytes = (width * bits + 7) / 8;
            byte[] data = new byte[1 + paletteCount * 3 + rowBytes * height];
            data[0] = (byte)paletteCount;
            Buffer.BlockCopy(palette, 0, data, 1, paletteCount * 3);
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
                        if (index != 0) data[rowStart + (bitPos >> 3)] |= (byte)(0x80 >> (bitPos & 7));
                        bitPos++;
                    }
                    else if (bits == 2)
                    {
                        data[rowStart + (bitPos >> 3)] |= (byte)((index & 3) << (6 - (bitPos & 7)));
                        bitPos += 2;
                    }
                    else
                    {
                        data[rowStart + (bitPos >> 3)] |= (byte)((index & 0x0F) << (4 - (bitPos & 7)));
                        bitPos += 4;
                    }
                }
                outPos += rowBytes;
            }
            return data;
        }

        private static byte[] BuildPaletteRle(byte[] palette, int paletteCount, byte[] indices, int total)
        {
            using (MemoryStream stream = new MemoryStream())
            {
                stream.WriteByte((byte)(128 + paletteCount));
                stream.Write(palette, 0, paletteCount * 3);
                int pos = 0;
                while (pos < total)
                {
                    int index = indices[pos];
                    int run = 1;
                    while (pos + run < total && indices[pos + run] == index && run < 4096) run++;
                    if (run == 1)
                    {
                        stream.WriteByte((byte)index);
                    }
                    else
                    {
                        stream.WriteByte((byte)(0x80 | index));
                        WriteRunLength(stream, run - 1);
                    }
                    pos += run;
                }
                return stream.ToArray();
            }
        }

        private static byte[] BuildPlainRle(byte[] pixels, int total)
        {
            using (MemoryStream stream = new MemoryStream())
            {
                stream.WriteByte(128);
                int pos = 0;
                while (pos < total)
                {
                    int offset = pos * 3;
                    int run = 1;
                    while (pos + run < total &&
                           pixels[(pos + run) * 3] == pixels[offset] &&
                           pixels[(pos + run) * 3 + 1] == pixels[offset + 1] &&
                           pixels[(pos + run) * 3 + 2] == pixels[offset + 2] &&
                           run < 4096)
                    {
                        run++;
                    }
                    stream.Write(pixels, offset, 3);
                    WriteRunLength(stream, run - 1);
                    pos += run;
                }
                return stream.ToArray();
            }
        }

        private static void WriteRunLength(Stream stream, int value)
        {
            while (value >= 255)
            {
                stream.WriteByte(255);
                value -= 255;
            }
            stream.WriteByte((byte)value);
        }
    }
}
