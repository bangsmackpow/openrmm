using System;

namespace GoVnc
{
    /// <summary>
    /// Incremental raw DEFLATE (RFC 1951) decoder used for RFB ZRLE.
    ///
    /// ZRLE keeps one zlib/DEFLATE stream alive for the whole connection and
    /// sync-flushes it between rectangles, so each rectangle is only a chunk of
    /// one continuous stream (back-references may even reach previous chunks).
    /// The BCL DeflateStream cannot be used incrementally here because it blocks
    /// trying to fill its output buffer / read ahead at chunk boundaries and
    /// treats a temporary end of input as end of stream. This decoder keeps its
    /// bit buffer and 32 KiB LZ77 history window between Feed calls and decodes
    /// exactly as many bytes as the caller consumes.
    /// </summary>
    internal sealed class DeflateDecoder
    {
        private const int WindowSize = 32768;
        private const int WindowMask = WindowSize - 1;
        private const int MaxMatchLength = 258;

        private static readonly int[] LengthBase = new int[]
        {
            3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31,
            35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258
        };
        private static readonly int[] LengthExtra = new int[]
        {
            0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2,
            3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0
        };
        private static readonly int[] DistanceBase = new int[]
        {
            1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193,
            257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577
        };
        private static readonly int[] DistanceExtra = new int[]
        {
            0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6,
            7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13
        };
        private static readonly int[] CodeLengthOrder = new int[]
        {
            16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15
        };

        // Compressed input and bit buffer.
        private byte[] input = new byte[0];
        private int inputPos;
        private int inputLen;
        private uint bitBuffer;
        private int bitCount;

        // One decoded unit (a literal or one length/distance match).
        private readonly byte[] pending = new byte[MaxMatchLength];
        private int pendingPos;
        private int pendingLen;

        // LZ77 history window persists across Feed calls.
        private readonly byte[] window = new byte[WindowSize];
        private int windowPos;
        private int historyFilled;

        // Current DEFLATE block state.
        private bool inBlock;
        private bool blockFinal;
        private bool streamEnded;
        private int blockType; // 0 = stored, 1 = fixed Huffman, 2 = dynamic Huffman
        private int storedRemaining;
        private HuffmanTable litTable;
        private HuffmanTable distTable;
        private readonly HuffmanTable fixedLitTable;
        private readonly HuffmanTable fixedDistTable;

        public DeflateDecoder()
        {
            int[] fixedLitLengths = new int[288];
            for (int i = 0; i < 144; i++) fixedLitLengths[i] = 8;
            for (int i = 144; i < 256; i++) fixedLitLengths[i] = 9;
            for (int i = 256; i < 280; i++) fixedLitLengths[i] = 7;
            for (int i = 280; i < 288; i++) fixedLitLengths[i] = 8;
            int[] fixedDistLengths = new int[32];
            for (int i = 0; i < 32; i++) fixedDistLengths[i] = 5;
            fixedLitTable = HuffmanTable.Build(fixedLitLengths, "fixed literal/length");
            fixedDistTable = HuffmanTable.Build(fixedDistLengths, "fixed distance");
        }

        /// <summary>Appends raw DEFLATE bytes (no zlib header/trailer).</summary>
        public void Feed(byte[] data, int offset, int count)
        {
            if (count <= 0 || streamEnded) return;

            int leftover = inputLen - inputPos;
            byte[] merged = new byte[leftover + count];
            if (leftover > 0) Buffer.BlockCopy(input, inputPos, merged, 0, leftover);
            Buffer.BlockCopy(data, offset, merged, leftover, count);
            input = merged;
            inputPos = 0;
            inputLen = merged.Length;
        }

        public int ReadByte()
        {
            if (pendingPos >= pendingLen) DecodeUnit();
            return pending[pendingPos++];
        }

        public void ReadExact(byte[] destination, int offset, int count)
        {
            while (count > 0)
            {
                if (pendingPos >= pendingLen) DecodeUnit();
                int available = pendingLen - pendingPos;
                if (available > count) available = count;
                Buffer.BlockCopy(pending, pendingPos, destination, offset, available);
                pendingPos += available;
                offset += available;
                count -= available;
            }
        }

        public void Skip(int count)
        {
            while (count > 0)
            {
                if (pendingPos >= pendingLen) DecodeUnit();
                int available = pendingLen - pendingPos;
                if (available > count) available = count;
                pendingPos += available;
                count -= available;
            }
        }

        private void EnsureBits(int count)
        {
            while (bitCount < count)
            {
                if (inputPos >= inputLen)
                {
                    throw new VncProtocolException("ZRLE compressed stream ended unexpectedly.");
                }
                bitBuffer |= (uint)input[inputPos++] << bitCount;
                bitCount += 8;
            }
        }

        private int ReadBits(int count)
        {
            if (count == 0) return 0;
            EnsureBits(count);
            int value = (int)(bitBuffer & ((1u << count) - 1u));
            bitBuffer >>= count;
            bitCount -= count;
            return value;
        }

        private void AlignToByte()
        {
            int drop = bitCount & 7;
            if (drop != 0)
            {
                bitBuffer >>= drop;
                bitCount -= drop;
            }
        }

        private int DecodeSymbol(HuffmanTable table)
        {
            if (table == null || table.MaxBits == 0)
            {
                throw new VncProtocolException("Invalid Huffman table in ZRLE compressed stream.");
            }
            EnsureBits(table.MaxBits);
            int index = (int)(bitBuffer & ((1u << table.MaxBits) - 1u));
            int entry = table.Entries[index];
            if (entry < 0)
            {
                throw new VncProtocolException("Invalid Huffman code in ZRLE compressed stream.");
            }
            int length = entry & 31;
            bitBuffer >>= length;
            bitCount -= length;
            return entry >> 5;
        }

        private void EmitByte(byte value)
        {
            window[windowPos] = value;
            windowPos = (windowPos + 1) & WindowMask;
            if (historyFilled < WindowSize) historyFilled++;
            pending[pendingLen++] = value;
        }

        private void DecodeUnit()
        {
            pendingPos = 0;
            pendingLen = 0;

            while (pendingLen == 0)
            {
                if (!inBlock)
                {
                    if (streamEnded)
                    {
                        throw new VncProtocolException("ZRLE compressed stream ended unexpectedly.");
                    }
                    StartBlock();
                    continue;
                }

                if (blockType == 0)
                {
                    // Stored block; StartBlock guarantees storedRemaining > 0 here.
                    int value = ReadBits(8);
                    storedRemaining--;
                    if (storedRemaining == 0)
                    {
                        inBlock = false;
                        if (blockFinal) streamEnded = true;
                    }
                    EmitByte((byte)value);
                    return;
                }

                int symbol = DecodeSymbol(litTable);
                if (symbol < 256)
                {
                    EmitByte((byte)symbol);
                    return;
                }
                if (symbol == 256)
                {
                    inBlock = false;
                    if (blockFinal) streamEnded = true;
                    continue;
                }
                if (symbol > 285)
                {
                    throw new VncProtocolException("Invalid length code in ZRLE compressed stream.");
                }

                int lengthIndex = symbol - 257;
                int length = LengthBase[lengthIndex] + ReadBits(LengthExtra[lengthIndex]);

                int distSymbol = DecodeSymbol(distTable);
                if (distSymbol > 29)
                {
                    throw new VncProtocolException("Invalid distance code in ZRLE compressed stream.");
                }
                int distance = DistanceBase[distSymbol] + ReadBits(DistanceExtra[distSymbol]);
                if (distance > historyFilled)
                {
                    throw new VncProtocolException("Invalid back-reference distance in ZRLE compressed stream.");
                }

                for (int i = 0; i < length; i++)
                {
                    byte value = window[(windowPos - distance) & WindowMask];
                    EmitByte(value);
                }
                return;
            }
        }

        private void StartBlock()
        {
            int final = ReadBits(1);
            int type = ReadBits(2);
            blockFinal = final != 0;

            if (type == 0)
            {
                AlignToByte();
                int length = ReadBits(16);
                int inverse = ReadBits(16);
                if ((length ^ 0xFFFF) != inverse)
                {
                    throw new VncProtocolException("Invalid stored block length in ZRLE compressed stream.");
                }
                blockType = 0;
                storedRemaining = length;
                inBlock = true;
                if (length == 0)
                {
                    // Empty stored block (used as the Z_SYNC_FLUSH marker).
                    inBlock = false;
                    if (blockFinal) streamEnded = true;
                }
            }
            else if (type == 1)
            {
                blockType = 1;
                litTable = fixedLitTable;
                distTable = fixedDistTable;
                inBlock = true;
            }
            else if (type == 2)
            {
                ReadDynamicTables();
                blockType = 2;
                inBlock = true;
            }
            else
            {
                throw new VncProtocolException("Invalid block type in ZRLE compressed stream.");
            }
        }

        private void ReadDynamicTables()
        {
            int literalCount = ReadBits(5) + 257;
            int distanceCount = ReadBits(5) + 1;
            int codeLengthCount = ReadBits(4) + 4;
            if (literalCount > 286 || distanceCount > 32)
            {
                throw new VncProtocolException("Invalid dynamic Huffman header in ZRLE compressed stream.");
            }

            int[] codeLengthLengths = new int[19];
            for (int i = 0; i < codeLengthCount; i++)
            {
                codeLengthLengths[CodeLengthOrder[i]] = ReadBits(3);
            }
            HuffmanTable codeLengthTable = HuffmanTable.Build(codeLengthLengths, "code-length");

            int total = literalCount + distanceCount;
            int[] lengths = new int[total];
            int index = 0;
            while (index < total)
            {
                int symbol = DecodeSymbol(codeLengthTable);
                if (symbol < 16)
                {
                    lengths[index++] = symbol;
                }
                else if (symbol == 16)
                {
                    if (index == 0) throw new VncProtocolException("Invalid code-length repeat in ZRLE compressed stream.");
                    int repeat = ReadBits(2) + 3;
                    if (index + repeat > total) throw new VncProtocolException("Code-length repeat exceeds table size in ZRLE compressed stream.");
                    int previous = lengths[index - 1];
                    for (int i = 0; i < repeat; i++) lengths[index++] = previous;
                }
                else if (symbol == 17)
                {
                    int repeat = ReadBits(3) + 3;
                    if (index + repeat > total) throw new VncProtocolException("Code-length repeat exceeds table size in ZRLE compressed stream.");
                    for (int i = 0; i < repeat; i++) lengths[index++] = 0;
                }
                else if (symbol == 18)
                {
                    int repeat = ReadBits(7) + 11;
                    if (index + repeat > total) throw new VncProtocolException("Code-length repeat exceeds table size in ZRLE compressed stream.");
                    for (int i = 0; i < repeat; i++) lengths[index++] = 0;
                }
                else
                {
                    throw new VncProtocolException("Invalid code-length symbol in ZRLE compressed stream.");
                }
            }

            int[] literalLengths = new int[literalCount];
            int[] distanceLengths = new int[distanceCount];
            Array.Copy(lengths, 0, literalLengths, 0, literalCount);
            Array.Copy(lengths, literalCount, distanceLengths, 0, distanceCount);
            if (literalLengths[256] == 0)
            {
                throw new VncProtocolException("Dynamic Huffman block in ZRLE stream has no end-of-block code.");
            }

            litTable = HuffmanTable.Build(literalLengths, "literal/length");
            distTable = HuffmanTable.Build(distanceLengths, "distance");
        }

        private sealed class HuffmanTable
        {
            public readonly int MaxBits;
            public readonly int[] Entries;

            private HuffmanTable(int maxBits, int[] entries)
            {
                MaxBits = maxBits;
                Entries = entries;
            }

            public static HuffmanTable Build(int[] lengths, string name)
            {
                int maxBits = 0;
                for (int i = 0; i < lengths.Length; i++)
                {
                    if (lengths[i] < 0 || lengths[i] > 15)
                    {
                        throw new VncProtocolException("Invalid " + name + " code length in ZRLE compressed stream.");
                    }
                    if (lengths[i] > maxBits) maxBits = lengths[i];
                }
                if (maxBits == 0)
                {
                    // A dynamic block may legitimately have no distance codes (literal-only data).
                    return new HuffmanTable(0, new int[0]);
                }

                int[] counts = new int[maxBits + 1];
                for (int i = 0; i < lengths.Length; i++)
                {
                    if (lengths[i] > 0) counts[lengths[i]]++;
                }

                // Reject over-subscribed trees. Incomplete trees are tolerated; missing
                // entries decode as invalid codes when they are actually used.
                int left = 1;
                for (int bits = 1; bits <= maxBits; bits++)
                {
                    left <<= 1;
                    left -= counts[bits];
                    if (left < 0)
                    {
                        throw new VncProtocolException("Over-subscribed " + name + " Huffman tree in ZRLE compressed stream.");
                    }
                }

                int[] nextCode = new int[maxBits + 1];
                int code = 0;
                for (int bits = 1; bits <= maxBits; bits++)
                {
                    code = (code + counts[bits - 1]) << 1;
                    nextCode[bits] = code;
                }

                int size = 1 << maxBits;
                int[] entries = new int[size];
                for (int i = 0; i < size; i++) entries[i] = -1;

                for (int symbol = 0; symbol < lengths.Length; symbol++)
                {
                    int length = lengths[symbol];
                    if (length == 0) continue;
                    int canonical = nextCode[length]++;
                    int reversed = ReverseBits(canonical, length);
                    int entry = (symbol << 5) | length;
                    int step = 1 << length;
                    for (int index = reversed; index < size; index += step)
                    {
                        entries[index] = entry;
                    }
                }
                return new HuffmanTable(maxBits, entries);
            }

            private static int ReverseBits(int value, int count)
            {
                int result = 0;
                for (int i = 0; i < count; i++)
                {
                    result = (result << 1) | (value & 1);
                    value >>= 1;
                }
                return result;
            }
        }
    }

    /// <summary>
    /// ZRLE zlib stream wrapper: consumes the 2-byte zlib header on the first
    /// rectangle and passes all subsequent data of the connection-wide DEFLATE
    /// stream to the incremental decoder. (The Adler-32 trailer only appears
    /// when the stream ends, at which point no more ZRLE data is needed.)
    /// </summary>
    internal sealed class ZlibStreamDecoder
    {
        private readonly DeflateDecoder inflater = new DeflateDecoder();
        private bool headerRead;

        public void Feed(byte[] zlibData, int offset, int count)
        {
            if (!headerRead)
            {
                if (count < 2) throw new VncProtocolException("Invalid ZRLE zlib header.");
                int cmf = zlibData[offset];
                int flg = zlibData[offset + 1];
                if ((cmf & 0x0F) != 8 || (cmf >> 4) > 7 || ((cmf * 256 + flg) % 31) != 0)
                {
                    throw new VncProtocolException("Invalid ZRLE zlib header.");
                }
                if ((flg & 0x20) != 0)
                {
                    throw new VncProtocolException("ZRLE zlib stream requires a preset dictionary, which is not supported.");
                }
                offset += 2;
                count -= 2;
                headerRead = true;
            }
            if (count > 0) inflater.Feed(zlibData, offset, count);
        }

        public int ReadByte()
        {
            return inflater.ReadByte();
        }

        public void ReadExact(byte[] destination, int offset, int count)
        {
            inflater.ReadExact(destination, offset, count);
        }

        public void Skip(int count)
        {
            inflater.Skip(count);
        }
    }
}
