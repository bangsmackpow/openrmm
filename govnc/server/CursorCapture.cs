using System;
using System.Runtime.InteropServices;

namespace GoVnc.Server
{
    /// <summary>Snapshot of the current Windows cursor shape for RFB Cursor (-239).</summary>
    internal sealed class CursorSnapshot
    {
        public int Key;
        public int Width;
        public int Height;
        public int HotspotX;
        public int HotspotY;
        /// <summary>BGRA pixels (server format BGRX/alpha) width*height*4, null when hidden.</summary>
        public byte[] Pixels;
        /// <summary>RFB cursor mask: one bit per pixel, 1 = opaque, ((width+7)/8)*height bytes.</summary>
        public byte[] Mask;
    }

    /// <summary>Reads the active desktop's cursor shape using Win32 cursor/icon APIs.</summary>
    internal static class CursorCapture
    {
        private const int CURSOR_SHOWING = 0x0001;
        private const uint DIB_RGB_COLORS = 0;

        [StructLayout(LayoutKind.Sequential)]
        private struct POINT
        {
            public int X;
            public int Y;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct CURSORINFO
        {
            public int cbSize;
            public int flags;
            public IntPtr hCursor;
            public POINT ptScreenPos;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct ICONINFO
        {
            [MarshalAs(UnmanagedType.Bool)]
            public bool fIcon;
            public int xHotspot;
            public int yHotspot;
            public IntPtr hbmMask;
            public IntPtr hbmColor;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct BITMAP
        {
            public int bmType;
            public int bmWidth;
            public int bmHeight;
            public int bmWidthBytes;
            public ushort bmPlanes;
            public ushort bmBitsPixel;
            public IntPtr bmBits;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct BITMAPINFOHEADER
        {
            public uint biSize;
            public int biWidth;
            public int biHeight;
            public ushort biPlanes;
            public ushort biBitCount;
            public uint biCompression;
            public uint biSizeImage;
            public int biXPelsPerMeter;
            public int biYPelsPerMeter;
            public uint biClrUsed;
            public uint biClrImportant;
        }

        [DllImport("user32.dll", SetLastError = true)]
        private static extern bool GetCursorInfo(ref CURSORINFO pci);
        [DllImport("user32.dll", SetLastError = true)]
        private static extern bool GetIconInfo(IntPtr hIcon, out ICONINFO piconinfo);
        [DllImport("user32.dll")]
        private static extern IntPtr GetDC(IntPtr hWnd);
        [DllImport("user32.dll")]
        private static extern int ReleaseDC(IntPtr hWnd, IntPtr hDC);
        [DllImport("gdi32.dll", SetLastError = true)]
        private static extern int GetObject(IntPtr hObject, int cbBuffer, out BITMAP lpvObject);
        [DllImport("gdi32.dll")]
        private static extern bool DeleteObject(IntPtr hObject);
        [DllImport("gdi32.dll", SetLastError = true)]
        private static extern int GetDIBits(IntPtr hdc, IntPtr hbm, uint start, uint cLines,
                                            byte[] lpvBits, ref BITMAPINFOHEADER lpbmi, uint usage);

        public static bool TryCapture(int previousKey, out int key, out CursorSnapshot snapshot)
        {
            key = previousKey;
            snapshot = null;
            CURSORINFO info = new CURSORINFO();
            info.cbSize = Marshal.SizeOf(typeof(CURSORINFO));
            if (!GetCursorInfo(ref info))
            {
                return false;
            }
            bool showing = (info.flags & CURSOR_SHOWING) != 0 && info.hCursor != IntPtr.Zero;
            if (!showing)
            {
                key = -1;
                if (previousKey == -1) return false;
                snapshot = new CursorSnapshot { Key = -1, Width = 0, Height = 0 };
                return true;
            }
            int cursorKey = info.hCursor.ToInt64().GetHashCode();
            if (cursorKey == previousKey)
            {
                return false;
            }
            if (!CaptureShape(info.hCursor, cursorKey, out snapshot))
            {
                return false;
            }
            key = cursorKey;
            return true;
        }

        private static bool CaptureShape(IntPtr hCursor, int key, out CursorSnapshot snapshot)
        {
            snapshot = null;
            ICONINFO icon;
            if (!GetIconInfo(hCursor, out icon)) return false;
            try
            {
                if (icon.hbmColor != IntPtr.Zero)
                {
                    return CaptureColorCursor(icon, key, out snapshot);
                }
                return CaptureMonochromeCursor(icon, key, out snapshot);
            }
            finally
            {
                if (icon.hbmMask != IntPtr.Zero) DeleteObject(icon.hbmMask);
                if (icon.hbmColor != IntPtr.Zero) DeleteObject(icon.hbmColor);
            }
        }

        private static bool CaptureColorCursor(ICONINFO icon, int key, out CursorSnapshot snapshot)
        {
            snapshot = null;
            BITMAP colorBmp;
            if (GetObject(icon.hbmColor, Marshal.SizeOf(typeof(BITMAP)), out colorBmp) == 0) return false;
            int width = colorBmp.bmWidth;
            int height = colorBmp.bmHeight;
            if (width <= 0 || height <= 0 || width > 256 || height > 256) return false;

            byte[] pixels = new byte[width * height * 4];
            BITMAPINFOHEADER header = MakeHeader(width, -height, 32);
            IntPtr dc = GetDC(IntPtr.Zero);
            if (dc == IntPtr.Zero) return false;
            int lines;
            try
            {
                lines = GetDIBits(dc, icon.hbmColor, 0, (uint)height, pixels, ref header, DIB_RGB_COLORS);
            }
            finally
            {
                ReleaseDC(IntPtr.Zero, dc);
            }
            if (lines != height) return false;

            bool hasAlpha = false;
            for (int i = 3; i < pixels.Length; i += 4)
            {
                if (pixels[i] != 0) { hasAlpha = true; break; }
            }

            byte[] andMask = null;
            int maskStride = ((width + 31) / 32) * 4;
            if (icon.hbmMask != IntPtr.Zero)
            {
                BITMAP maskBmp;
                if (GetObject(icon.hbmMask, Marshal.SizeOf(typeof(BITMAP)), out maskBmp) != 0 && maskBmp.bmHeight >= height)
                {
                    andMask = new byte[maskStride * height];
                    BITMAPINFOHEADER maskHeader = MakeHeader(width, -height, 1);
                    IntPtr maskDc = GetDC(IntPtr.Zero);
                    if (maskDc != IntPtr.Zero)
                    {
                        try
                        {
                            int maskLines = GetDIBits(maskDc, icon.hbmMask, 0, (uint)height, andMask, ref maskHeader, DIB_RGB_COLORS);
                            if (maskLines != height) andMask = null;
                        }
                        finally
                        {
                            ReleaseDC(IntPtr.Zero, maskDc);
                        }
                    }
                    else
                    {
                        andMask = null;
                    }
                }
            }

            int maskRowBytes = (width + 7) / 8;
            byte[] mask = new byte[maskRowBytes * height];
            for (int y = 0; y < height; y++)
            {
                for (int x = 0; x < width; x++)
                {
                    int p = (y * width + x) * 4;
                    bool transparent;
                    if (hasAlpha)
                    {
                        transparent = pixels[p + 3] == 0;
                    }
                    else if (andMask != null)
                    {
                        bool andBit = (andMask[y * maskStride + (x >> 3)] & (0x80 >> (x & 7))) != 0;
                        transparent = andBit;
                    }
                    else
                    {
                        transparent = false;
                    }
                    if (!transparent)
                    {
                        mask[y * maskRowBytes + (x >> 3)] |= (byte)(0x80 >> (x & 7));
                    }
                    pixels[p + 3] = transparent ? (byte)0 : (byte)255;
                }
            }

            snapshot = new CursorSnapshot
            {
                Key = key,
                Width = width,
                Height = height,
                HotspotX = Math.Max(0, Math.Min(width - 1, icon.xHotspot)),
                HotspotY = Math.Max(0, Math.Min(height - 1, icon.yHotspot)),
                Pixels = pixels,
                Mask = mask,
            };
            return true;
        }

        private static bool CaptureMonochromeCursor(ICONINFO icon, int key, out CursorSnapshot snapshot)
        {
            snapshot = null;
            BITMAP maskBmp;
            if (GetObject(icon.hbmMask, Marshal.SizeOf(typeof(BITMAP)), out maskBmp) == 0) return false;
            int width = maskBmp.bmWidth;
            int height = maskBmp.bmHeight / 2;
            if (width <= 0 || height <= 0 || maskBmp.bmHeight != height * 2 || width > 256 || height > 256) return false;
            int stride = ((width + 31) / 32) * 4;
            byte[] bits = new byte[stride * height * 2];
            BITMAPINFOHEADER header = MakeHeader(width, -(height * 2), 1);
            IntPtr dc = GetDC(IntPtr.Zero);
            if (dc == IntPtr.Zero) return false;
            int lines;
            try
            {
                lines = GetDIBits(dc, icon.hbmMask, 0, (uint)(height * 2), bits, ref header, DIB_RGB_COLORS);
            }
            finally
            {
                ReleaseDC(IntPtr.Zero, dc);
            }
            if (lines != height * 2) return false;

            byte[] pixels = new byte[width * height * 4];
            int maskRowBytes = (width + 7) / 8;
            byte[] mask = new byte[maskRowBytes * height];
            for (int y = 0; y < height; y++)
            {
                for (int x = 0; x < width; x++)
                {
                    bool andBit = (bits[y * stride + (x >> 3)] & (0x80 >> (x & 7))) != 0;
                    bool xorBit = (bits[(height + y) * stride + (x >> 3)] & (0x80 >> (x & 7))) != 0;
                    bool opaque = !andBit;
                    int p = (y * width + x) * 4;
                    byte value = xorBit ? (byte)255 : (byte)0;
                    pixels[p] = value;
                    pixels[p + 1] = value;
                    pixels[p + 2] = value;
                    pixels[p + 3] = opaque ? (byte)255 : (byte)0;
                    if (opaque)
                    {
                        mask[y * maskRowBytes + (x >> 3)] |= (byte)(0x80 >> (x & 7));
                    }
                }
            }
            snapshot = new CursorSnapshot
            {
                Key = key,
                Width = width,
                Height = height,
                HotspotX = Math.Max(0, Math.Min(width - 1, icon.xHotspot)),
                HotspotY = Math.Max(0, Math.Min(height - 1, icon.yHotspot)),
                Pixels = pixels,
                Mask = mask,
            };
            return true;
        }

        private static BITMAPINFOHEADER MakeHeader(int width, int height, ushort bitCount)
        {
            BITMAPINFOHEADER header = new BITMAPINFOHEADER();
            header.biSize = (uint)Marshal.SizeOf(typeof(BITMAPINFOHEADER));
            header.biWidth = width;
            header.biHeight = height;
            header.biPlanes = 1;
            header.biBitCount = bitCount;
            header.biCompression = 0; // BI_RGB
            return header;
        }
    }
}
