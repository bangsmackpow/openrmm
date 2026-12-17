using System;
using System.IO;
using System.Windows.Forms;

namespace GoVnc
{
    /// <summary>
    /// Builds a Windows cursor (including its hotspot) from the RFB Cursor
    /// pseudo-encoding by writing a minimal 32-bpp .cur image into memory.
    /// </summary>
    internal static class CursorBuilder
    {
        public static Cursor Create(CursorImage image)
        {
            int width = image != null ? image.Width : 0;
            int height = image != null ? image.Height : 0;
            byte[] bgra = image != null ? image.Bgra : null;
            int hotspotX = 0;
            int hotspotY = 0;

            if (width <= 0 || height <= 0 || bgra == null || bgra.Length != width * height * 4)
            {
                // An empty cursor hides the local pointer (server draws no cursor of its own).
                width = 1;
                height = 1;
                bgra = new byte[] { 0, 0, 0, 0 };
            }
            else
            {
                hotspotX = Math.Max(0, Math.Min(width - 1, image.HotspotX));
                hotspotY = Math.Max(0, Math.Min(height - 1, image.HotspotY));
            }

            int xorSize = width * height * 4;
            int maskRowBytes = ((width + 31) / 32) * 4;
            int andSize = maskRowBytes * height;
            int resourceSize = 40 + xorSize + andSize;

            using (MemoryStream stream = new MemoryStream(22 + resourceSize))
            using (BinaryWriter writer = new BinaryWriter(stream))
            {
                // ICONDIR: one cursor resource.
                writer.Write((ushort)0);
                writer.Write((ushort)2);
                writer.Write((ushort)1);

                // ICONDIRENTRY: hotspot replaces the planes/bit-count fields for cursors.
                writer.Write((byte)(width >= 256 ? 0 : width));
                writer.Write((byte)(height >= 256 ? 0 : height));
                writer.Write((byte)0);
                writer.Write((byte)0);
                writer.Write((ushort)hotspotX);
                writer.Write((ushort)hotspotY);
                writer.Write((uint)resourceSize);
                writer.Write((uint)22);

                // BITMAPINFOHEADER: colour bitmap (XOR) followed by 1-bpp mask (AND).
                writer.Write((uint)40);
                writer.Write(width);
                writer.Write(height * 2);
                writer.Write((ushort)1);
                writer.Write((ushort)32);
                writer.Write((uint)0); // BI_RGB
                writer.Write((uint)(xorSize + andSize));
                writer.Write(0);
                writer.Write(0);
                writer.Write((uint)0);
                writer.Write((uint)0);

                // XOR pixels are stored bottom-up as BGRA.
                for (int y = height - 1; y >= 0; y--)
                {
                    writer.Write(bgra, y * width * 4, width * 4);
                }

                // AND mask: 1 means transparent. Alpha zero pixels are transparent.
                byte[] row = new byte[maskRowBytes];
                for (int y = height - 1; y >= 0; y--)
                {
                    Array.Clear(row, 0, row.Length);
                    for (int x = 0; x < width; x++)
                    {
                        if (bgra[(y * width + x) * 4 + 3] == 0)
                        {
                            row[x >> 3] |= (byte)(0x80 >> (x & 7));
                        }
                    }
                    writer.Write(row);
                }
                writer.Flush();
                stream.Position = 0;
                return new Cursor(stream);
            }
        }
    }
}
