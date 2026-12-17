using System;

namespace GoVnc
{
    /// <summary>
    /// Decodes a ZRLE (encoding 16) rectangle into the 32-bpp BGRX framebuffer.
    /// Tiles are 64x64 and use the TRLE sub-encodings. Because the pixel format
    /// GoVNC requests is 32 bpp, depth 24, with all colour bits in the low three
    /// bytes, each CPIXEL is 3 bytes: blue, green, red.
    /// </summary>
    internal static class ZrleDecoder
    {
        private const int TileSize = 64;
        private const int BytesPerCPixel = 3;

        public static void DecodeRectangle(byte[] framebuffer, int framebufferWidth, int framebufferHeight,
                                           int x, int y, int width, int height, ZlibStreamDecoder decoder)
        {
            if (width <= 0 || height <= 0) return;

            byte[] palette = new byte[127 * 3];
            byte[] tileBuffer = new byte[TileSize * 3]; // raw pixel row: up to 64 CPIXELs

            for (int tileY = 0; tileY < height; tileY += TileSize)
            {
                int th = Math.Min(TileSize, height - tileY);
                for (int tileX = 0; tileX < width; tileX += TileSize)
                {
                    int tw = Math.Min(TileSize, width - tileX);
                    int interiorX = x + tileX;
                    int interiorY = y + tileY;
                    int subencoding = decoder.ReadByte();

                    if (subencoding == 0)
                    {
                        DecodeRawTile(framebuffer, framebufferWidth, interiorX, interiorY, tw, th, decoder, tileBuffer);
                    }
                    else if (subencoding == 1)
                    {
                        decoder.ReadExact(tileBuffer, 0, BytesPerCPixel);
                        FillRect(framebuffer, framebufferWidth, framebufferHeight, interiorX, interiorY, tw, th,
                                 tileBuffer[0], tileBuffer[1], tileBuffer[2]);
                    }
                    else if (subencoding >= 2 && subencoding <= 16)
                    {
                        int paletteSize = subencoding;
                        decoder.ReadExact(palette, 0, paletteSize * BytesPerCPixel);
                        DecodePackedPaletteTile(framebuffer, framebufferWidth, interiorX, interiorY, tw, th,
                                                palette, paletteSize, decoder, tileBuffer);
                    }
                    else if (subencoding == 128)
                    {
                        DecodePlainRleTile(framebuffer, framebufferWidth, framebufferHeight, interiorX, interiorY, tw, th,
                                           decoder, tileBuffer);
                    }
                    else if (subencoding >= 130 && subencoding <= 255)
                    {
                        int paletteSize = subencoding - 128;
                        decoder.ReadExact(palette, 0, paletteSize * BytesPerCPixel);
                        DecodePaletteRleTile(framebuffer, framebufferWidth, framebufferHeight, interiorX, interiorY, tw, th,
                                             palette, paletteSize, decoder);
                    }
                    else
                    {
                        // 17-126 are unused, and 127/129 (palette reuse) are forbidden in ZRLE.
                        throw new VncProtocolException("Invalid ZRLE tile subencoding " + subencoding + ".");
                    }
                }
            }
        }

        private static void DecodeRawTile(byte[] framebuffer, int framebufferWidth, int x, int y, int width, int height,
                                          ZlibStreamDecoder decoder, byte[] tileBuffer)
        {
            int rowBytes = width * BytesPerCPixel;
            for (int row = 0; row < height; row++)
            {
                decoder.ReadExact(tileBuffer, 0, rowBytes);
                int source = 0;
                int destination = ((y + row) * framebufferWidth + x) * 4;
                for (int col = 0; col < width; col++)
                {
                    framebuffer[destination] = tileBuffer[source];
                    framebuffer[destination + 1] = tileBuffer[source + 1];
                    framebuffer[destination + 2] = tileBuffer[source + 2];
                    framebuffer[destination + 3] = 0;
                    source += BytesPerCPixel;
                    destination += 4;
                }
            }
        }

        private static void DecodePackedPaletteTile(byte[] framebuffer, int framebufferWidth, int x, int y, int width, int height,
                                                    byte[] palette, int paletteSize, ZlibStreamDecoder decoder, byte[] tileBuffer)
        {
            int bitsPerPixel;
            if (paletteSize == 2) bitsPerPixel = 1;
            else if (paletteSize <= 4) bitsPerPixel = 2;
            else bitsPerPixel = 4;

            int pixelsPerByte = 8 / bitsPerPixel;
            int mask = (1 << bitsPerPixel) - 1;
            int rowBytes = (width + pixelsPerByte - 1) / pixelsPerByte;

            for (int row = 0; row < height; row++)
            {
                decoder.ReadExact(tileBuffer, 0, rowBytes);
                int destination = ((y + row) * framebufferWidth + x) * 4;
                for (int col = 0; col < width; col++)
                {
                    int bitPosition = col * bitsPerPixel;
                    int packed = tileBuffer[bitPosition >> 3];
                    int shift = 8 - bitsPerPixel - (bitPosition & 7);
                    int index = (packed >> shift) & mask;
                    if (index >= paletteSize)
                    {
                        throw new VncProtocolException("Invalid ZRLE palette index " + index + ".");
                    }
                    int p = index * BytesPerCPixel;
                    framebuffer[destination] = palette[p];
                    framebuffer[destination + 1] = palette[p + 1];
                    framebuffer[destination + 2] = palette[p + 2];
                    framebuffer[destination + 3] = 0;
                    destination += 4;
                }
            }
        }

        private static void DecodePlainRleTile(byte[] framebuffer, int framebufferWidth, int framebufferHeight,
                                               int x, int y, int width, int height, ZlibStreamDecoder decoder, byte[] tileBuffer)
        {
            int total = width * height;
            int position = 0;
            while (position < total)
            {
                decoder.ReadExact(tileBuffer, 0, BytesPerCPixel);
                int runLength = ReadRunLength(decoder);
                if (runLength > total - position)
                {
                    throw new VncProtocolException("ZRLE RLE run exceeds the tile size.");
                }
                FillTileRun(framebuffer, framebufferWidth, framebufferHeight, x, y, width, height, position, runLength,
                            tileBuffer[0], tileBuffer[1], tileBuffer[2]);
                position += runLength;
            }
        }

        private static void DecodePaletteRleTile(byte[] framebuffer, int framebufferWidth, int framebufferHeight,
                                                 int x, int y, int width, int height, byte[] palette, int paletteSize,
                                                 ZlibStreamDecoder decoder)
        {
            int total = width * height;
            int position = 0;
            while (position < total)
            {
                int indexByte = decoder.ReadByte();
                int index = indexByte & 0x7F;
                int runLength = 1;
                if ((indexByte & 0x80) != 0) runLength = ReadRunLength(decoder);

                if (index >= paletteSize)
                {
                    throw new VncProtocolException("Invalid ZRLE RLE palette index " + index + ".");
                }
                if (runLength > total - position)
                {
                    throw new VncProtocolException("ZRLE palette RLE run exceeds the tile size.");
                }
                int p = index * BytesPerCPixel;
                FillTileRun(framebuffer, framebufferWidth, framebufferHeight, x, y, width, height, position, runLength,
                            palette[p], palette[p + 1], palette[p + 2]);
                position += runLength;
            }
        }

        private static int ReadRunLength(ZlibStreamDecoder decoder)
        {
            int length = 1;
            while (true)
            {
                int value = decoder.ReadByte();
                length += value;
                if (length > 65536) throw new VncProtocolException("ZRLE run length is unreasonably large.");
                if (value != 255) return length;
            }
        }

        private static void FillTileRun(byte[] framebuffer, int framebufferWidth, int framebufferHeight,
                                        int tileX, int tileY, int tileWidth, int tileHeight,
                                        int startPosition, int runLength, byte b, byte g, byte r)
        {
            int position = startPosition;
            int remaining = runLength;
            while (remaining > 0)
            {
                int row = position / tileWidth;
                int column = position - row * tileWidth;
                int take = Math.Min(remaining, tileWidth - column);
                FillRect(framebuffer, framebufferWidth, framebufferHeight, tileX + column, tileY + row, take, 1, b, g, r);
                position += take;
                remaining -= take;
            }
        }

        private static void FillRect(byte[] framebuffer, int framebufferWidth, int framebufferHeight,
                                     int x, int y, int width, int height, byte b, byte g, byte r)
        {
            if (width <= 0 || height <= 0) return;
            int x0 = Math.Max(0, x);
            int y0 = Math.Max(0, y);
            int x1 = Math.Min(framebufferWidth, x + width);
            int y1 = Math.Min(framebufferHeight, y + height);
            if (x1 <= x0 || y1 <= y0) return;

            int pixelWidth = x1 - x0;
            int rowBytes = pixelWidth * 4;
            int firstRowOffset = (y0 * framebufferWidth + x0) * 4;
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
                Buffer.BlockCopy(framebuffer, firstRowOffset, framebuffer, (row * framebufferWidth + x0) * 4, rowBytes);
            }
        }
    }
}
