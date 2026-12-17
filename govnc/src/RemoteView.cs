using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
using System.Windows.Forms;

namespace GoVnc
{
    /// <summary>
    /// The remote desktop surface: renders the framebuffer, maps mouse and
    /// keyboard input to RFB events, and supports fit/1:1 scaling.
    /// </summary>
    internal sealed class RemoteView : Panel
    {
        private const int WM_KEYDOWN = 0x0100;
        private const int WM_KEYUP = 0x0101;
        private const int WM_CHAR = 0x0102;
        private const int WM_DEADCHAR = 0x0103;
        private const int WM_SYSKEYDOWN = 0x0104;
        private const int WM_SYSKEYUP = 0x0105;
        private const int WM_SYSCHAR = 0x0106;
        private const int WM_SYSDEADCHAR = 0x0107;

        private static readonly Color BackgroundColor = Color.FromArgb(16, 16, 18);
        private static readonly Color AccentColor = Color.FromArgb(79, 193, 255);

        private readonly Font titleFont = new Font("Segoe UI", 22f, FontStyle.Bold);
        private readonly Font subtitleFont = new Font("Segoe UI", 10.5f, FontStyle.Regular);
        private readonly Font toastFont = new Font("Segoe UI", 9.5f, FontStyle.Regular);
        private readonly Timer toastTimer;

        private RfbClient client;
        private Bitmap frame;
        private bool fitMode = true;
        private bool viewOnly;

        private string overlayTitle = "GoVNC";
        private string overlaySubtitle = "Enter a host and port above, then click Connect.";

        private string toastText;
        private long toastUntilTicks;

        // Input state.
        private readonly Dictionary<int, uint> pressedKeys = new Dictionary<int, uint>();
        private int mouseMask;
        private int lastRemoteX;
        private int lastRemoteY;
        private int lastMaskSent;
        private bool lastPointerValid;
        private int leftCtrlVk;
        private bool altGrActive;
        private bool altGrCtrlRetracted;

        public RemoteView()
        {
            SetStyle(ControlStyles.UserPaint |
                     ControlStyles.AllPaintingInWmPaint |
                     ControlStyles.OptimizedDoubleBuffer |
                     ControlStyles.ResizeRedraw |
                     ControlStyles.Selectable, true);
            TabStop = true;
            BackColor = BackgroundColor;
            AutoScroll = true;
            Cursor = Cursors.Default;

            toastTimer = new Timer();
            toastTimer.Interval = 120;
            toastTimer.Tick += delegate(object sender, EventArgs e)
            {
                if (toastText == null || DateTime.UtcNow.Ticks >= toastUntilTicks)
                {
                    toastTimer.Stop();
                    toastText = null;
                    Invalidate();
                }
            };
        }

        public RfbClient Client
        {
            get { return client; }
            set
            {
                if (ReferenceEquals(client, value)) return;
                ResetInput(false);
                client = value;
                Invalidate();
            }
        }

        public bool FitMode
        {
            get { return fitMode; }
            set
            {
                if (fitMode == value) return;
                fitMode = value;
                if (fitMode)
                {
                    AutoScrollPosition = new Point(0, 0);
                }
                UpdateScrollSize();
                Invalidate();
            }
        }

        /// <summary>When true, local keyboard/mouse/wheel input is not sent to the server.</summary>
        public bool ViewOnly
        {
            get { return viewOnly; }
            set
            {
                if (viewOnly == value) return;
                // Release anything currently held (keys/buttons) before blocking input.
                ResetInput(true);
                viewOnly = value;
                Invalidate();
            }
        }

        public bool HasFrame
        {
            get { return frame != null; }
        }

        private bool IsInputReady
        {
            get { return !viewOnly && client != null && client.IsConnected && frame != null; }
        }

        // ------------------------------------------------------------------
        // Framebuffer and overlay
        // ------------------------------------------------------------------

        /// <summary>Copies the client's current framebuffer into the UI bitmap. Call on the UI thread.</summary>
        public void UpdateFrame(RfbClient source)
        {
            if (source == null) return;
            bool sizeChanged = false;

            source.ReadFramebuffer(delegate(byte[] pixels, int width, int height)
            {
                if (width <= 0 || height <= 0 || pixels == null || pixels.Length < width * height * 4) return;

                if (frame == null || frame.Width != width || frame.Height != height)
                {
                    if (frame != null) frame.Dispose();
                    frame = new Bitmap(width, height, PixelFormat.Format32bppRgb);
                    sizeChanged = true;
                }

                BitmapData data = frame.LockBits(new Rectangle(0, 0, width, height), ImageLockMode.WriteOnly, PixelFormat.Format32bppRgb);
                try
                {
                    int sourceRowBytes = width * 4;
                    if (data.Stride == sourceRowBytes)
                    {
                        Marshal.Copy(pixels, 0, data.Scan0, pixels.Length);
                    }
                    else
                    {
                        for (int row = 0; row < height; row++)
                        {
                            Marshal.Copy(pixels, row * sourceRowBytes, IntPtr.Add(data.Scan0, row * data.Stride), sourceRowBytes);
                        }
                    }
                }
                finally
                {
                    frame.UnlockBits(data);
                }
            });

            if (sizeChanged) UpdateScrollSize();
            Invalidate();
        }

        public void ClearFrame()
        {
            if (frame != null)
            {
                frame.Dispose();
                frame = null;
            }
            if (AutoScrollMinSize != Size.Empty) AutoScrollMinSize = Size.Empty;
            Invalidate();
        }

        /// <summary>
        /// Saves the current remote framebuffer at its native resolution as a PNG.
        /// Returns false with an error message if there is no frame or saving fails.
        /// </summary>
        public bool TrySaveFrame(string path, out string error)
        {
            error = null;
            if (frame == null)
            {
                error = "No remote frame is available yet.";
                return false;
            }
            try
            {
                frame.Save(path, ImageFormat.Png);
                return true;
            }
            catch (Exception ex)
            {
                error = ex.Message;
                return false;
            }
        }

        public void SetOverlay(string title, string subtitle)
        {
            overlayTitle = title ?? "";
            overlaySubtitle = subtitle ?? "";
            Invalidate();
        }

        public void ShowToast(string text, int milliseconds)
        {
            toastText = text ?? "";
            toastUntilTicks = DateTime.UtcNow.Ticks + milliseconds * TimeSpan.TicksPerMillisecond;
            toastTimer.Stop();
            toastTimer.Start();
            Invalidate();
        }

        private void UpdateScrollSize()
        {
            if (frame == null || fitMode)
            {
                if (AutoScrollMinSize != Size.Empty) AutoScrollMinSize = Size.Empty;
            }
            else
            {
                Size desired = new Size(frame.Width, frame.Height);
                if (AutoScrollMinSize != desired) AutoScrollMinSize = desired;
            }
        }

        private Rectangle GetDestRect()
        {
            if (frame == null) return Rectangle.Empty;
            if (!fitMode)
            {
                Point scroll = AutoScrollPosition;
                return new Rectangle(scroll.X, scroll.Y, frame.Width, frame.Height);
            }

            int availableWidth = ClientSize.Width;
            int availableHeight = ClientSize.Height;
            if (availableWidth <= 0 || availableHeight <= 0) return Rectangle.Empty;

            double scale = Math.Min((double)availableWidth / frame.Width, (double)availableHeight / frame.Height);
            int width = Math.Max(1, (int)Math.Round(frame.Width * scale));
            int height = Math.Max(1, (int)Math.Round(frame.Height * scale));
            width = Math.Min(width, availableWidth);
            height = Math.Min(height, availableHeight);
            return new Rectangle((availableWidth - width) / 2, (availableHeight - height) / 2, width, height);
        }

        protected override void OnPaintBackground(PaintEventArgs e)
        {
            // OnPaint fills the whole surface; skipping the background erase avoids flicker.
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            Graphics g = e.Graphics;
            g.Clear(BackgroundColor);

            if (frame != null) DrawFrame(g);
            else DrawOverlay(g);

            DrawToast(g);
        }

        private void DrawFrame(Graphics g)
        {
            Rectangle dest = GetDestRect();
            if (dest.Width <= 0 || dest.Height <= 0) return;

            bool scaled = dest.Width != frame.Width || dest.Height != frame.Height;
            using (ImageAttributes attributes = new ImageAttributes())
            {
                attributes.SetWrapMode(WrapMode.TileFlipXY);
                if (scaled)
                {
                    g.InterpolationMode = InterpolationMode.HighQualityBilinear;
                    g.PixelOffsetMode = PixelOffsetMode.Half;
                }
                else
                {
                    g.InterpolationMode = InterpolationMode.NearestNeighbor;
                    g.PixelOffsetMode = PixelOffsetMode.None;
                }
                g.DrawImage(frame, dest, 0, 0, frame.Width, frame.Height, GraphicsUnit.Pixel, attributes);
            }
        }

        private void DrawOverlay(Graphics g)
        {
            Rectangle area = ClientRectangle;
            if (area.Width < 80 || area.Height < 60) return;

            int width = Math.Max(200, Math.Min(area.Width - 60, 760));
            int centerX = area.Width / 2;
            int centerY = area.Height / 2;
            TextFormatFlags centered = TextFormatFlags.HorizontalCenter | TextFormatFlags.NoPrefix;

            string title = overlayTitle ?? "";
            Size titleSize = TextRenderer.MeasureText(g, title, titleFont, new Size(width, 1000), centered | TextFormatFlags.NoPadding);
            string subtitle = overlaySubtitle ?? "";
            Size subtitleSize = string.IsNullOrEmpty(subtitle)
                ? Size.Empty
                : TextRenderer.MeasureText(g, subtitle, subtitleFont, new Size(width, 2000),
                    centered | TextFormatFlags.WordBreak | TextFormatFlags.TextBoxControl | TextFormatFlags.NoPadding);

            int gap = string.IsNullOrEmpty(subtitle) ? 0 : 14;
            int totalHeight = 18 + titleSize.Height + gap + subtitleSize.Height;
            int top = Math.Max(30, centerY - totalHeight / 2);

            using (SolidBrush accent = new SolidBrush(AccentColor))
            {
                g.FillRectangle(accent, centerX - 24, top, 48, 3);
            }
            top += 18;

            TextRenderer.DrawText(g, title, titleFont, new Rectangle(centerX - width / 2, top, width, titleSize.Height + 4),
                Color.FromArgb(242, 242, 244), centered | TextFormatFlags.NoPadding);

            if (!string.IsNullOrEmpty(subtitle))
            {
                int subtitleTop = top + titleSize.Height + gap;
                TextRenderer.DrawText(g, subtitle, subtitleFont, new Rectangle(centerX - width / 2, subtitleTop, width, subtitleSize.Height + 4),
                    Color.FromArgb(170, 176, 188), centered | TextFormatFlags.WordBreak | TextFormatFlags.TextBoxControl | TextFormatFlags.NoPadding);
            }
        }

        private void DrawToast(Graphics g)
        {
            if (toastText == null || DateTime.UtcNow.Ticks >= toastUntilTicks) return;
            int maxWidth = Math.Max(120, ClientSize.Width - 40);
            Size textSize = TextRenderer.MeasureText(g, toastText, toastFont, new Size(maxWidth, 400),
                TextFormatFlags.WordBreak | TextFormatFlags.NoPrefix | TextFormatFlags.NoPadding);
            int boxWidth = Math.Min(ClientSize.Width - 16, textSize.Width + 28);
            Rectangle box = new Rectangle((ClientSize.Width - boxWidth) / 2, 12, boxWidth, textSize.Height + 12);
            using (SolidBrush fill = new SolidBrush(Color.FromArgb(225, 30, 32, 36)))
            using (Pen border = new Pen(Color.FromArgb(110, 120, 130, 142)))
            {
                g.FillRectangle(fill, box);
                g.DrawRectangle(border, box.X, box.Y, box.Width - 1, box.Height - 1);
            }
            TextRenderer.DrawText(g, toastText, toastFont, box, Color.White,
                TextFormatFlags.HorizontalCenter | TextFormatFlags.VerticalCenter | TextFormatFlags.WordBreak |
                TextFormatFlags.NoPrefix | TextFormatFlags.NoPadding);
        }

        // ------------------------------------------------------------------
        // Layout changes
        // ------------------------------------------------------------------

        protected override void OnResize(EventArgs eventargs)
        {
            base.OnResize(eventargs);
            Invalidate();
        }

        // ------------------------------------------------------------------
        // Mouse input
        // ------------------------------------------------------------------

        private static int ButtonBit(MouseButtons button)
        {
            switch (button)
            {
                case MouseButtons.Left: return 1;
                case MouseButtons.Middle: return 2;
                case MouseButtons.Right: return 4;
                default: return 0;
            }
        }

        private bool PointToRemote(Point point, out int rx, out int ry, bool clampOutside)
        {
            rx = 0;
            ry = 0;
            if (frame == null) return false;

            Rectangle dest = GetDestRect();
            if (dest.Width <= 0 || dest.Height <= 0) return false;

            if (!dest.Contains(point))
            {
                if (!clampOutside) return false;
                if (point.X < dest.Left) rx = 0;
                else if (point.X >= dest.Right) rx = frame.Width - 1;
                else rx = (int)((long)(point.X - dest.Left) * frame.Width / dest.Width);

                if (point.Y < dest.Top) ry = 0;
                else if (point.Y >= dest.Bottom) ry = frame.Height - 1;
                else ry = (int)((long)(point.Y - dest.Top) * frame.Height / dest.Height);
            }
            else
            {
                rx = (int)((long)(point.X - dest.Left) * frame.Width / dest.Width);
                ry = (int)((long)(point.Y - dest.Top) * frame.Height / dest.Height);
            }

            if (rx < 0) rx = 0;
            else if (rx >= frame.Width) rx = frame.Width - 1;
            if (ry < 0) ry = 0;
            else if (ry >= frame.Height) ry = frame.Height - 1;
            return true;
        }

        private void SendPointer(int rx, int ry)
        {
            if (!IsInputReady) return;
            if (lastPointerValid && lastRemoteX == rx && lastRemoteY == ry && lastMaskSent == mouseMask) return;
            if (client.SendPointerEvent(mouseMask, rx, ry))
            {
                lastPointerValid = true;
                lastRemoteX = rx;
                lastRemoteY = ry;
                lastMaskSent = mouseMask;
            }
        }

        private void SendPointerForce(int rx, int ry)
        {
            if (!IsInputReady) return;
            if (client.SendPointerEvent(mouseMask, rx, ry))
            {
                lastPointerValid = true;
                lastRemoteX = rx;
                lastRemoteY = ry;
                lastMaskSent = mouseMask;
            }
        }

        protected override void OnMouseDown(MouseEventArgs e)
        {
            Focus();
            base.OnMouseDown(e);
            if (!IsInputReady) return;

            int bit = ButtonBit(e.Button);
            if (bit == 0) return;
            int rx, ry;
            if (!PointToRemote(e.Location, out rx, out ry, true)) return;

            mouseMask |= bit;
            if (!Capture) Capture = true;
            SendPointerForce(rx, ry);
        }

        protected override void OnMouseMove(MouseEventArgs e)
        {
            base.OnMouseMove(e);
            if (!IsInputReady) return;

            int rx, ry;
            if (PointToRemote(e.Location, out rx, out ry, mouseMask != 0))
            {
                SendPointer(rx, ry);
            }
        }

        protected override void OnMouseUp(MouseEventArgs e)
        {
            base.OnMouseUp(e);
            int bit = ButtonBit(e.Button);
            if (bit == 0) return;

            mouseMask &= ~bit;
            if (IsInputReady)
            {
                int rx, ry;
                if (PointToRemote(e.Location, out rx, out ry, true)) SendPointerForce(rx, ry);
            }
            if (mouseMask == 0 && Capture) Capture = false;
        }

        protected override void OnMouseWheel(MouseEventArgs e)
        {
            base.OnMouseWheel(e);
            if (!IsInputReady) return;

            int rx, ry;
            if (!PointToRemote(e.Location, out rx, out ry, false)) return;

            int buttonBit = e.Delta > 0 ? 8 : 16;
            int notches = Math.Max(1, Math.Abs(e.Delta) / 120);
            if (notches > 10) notches = 10;
            for (int i = 0; i < notches; i++)
            {
                if (!client.SendPointerEvent(mouseMask | buttonBit, rx, ry)) break;
                if (!client.SendPointerEvent(mouseMask, rx, ry)) break;
            }
            lastPointerValid = true;
            lastRemoteX = rx;
            lastRemoteY = ry;
            lastMaskSent = mouseMask;
        }

        protected override void OnMouseCaptureChanged(EventArgs e)
        {
            base.OnMouseCaptureChanged(e);
            if (!Capture && mouseMask != 0)
            {
                mouseMask = 0;
                if (IsInputReady && lastPointerValid)
                {
                    if (client.SendPointerEvent(0, lastRemoteX, lastRemoteY)) lastMaskSent = 0;
                }
            }
        }

        // ------------------------------------------------------------------
        // Keyboard input
        // ------------------------------------------------------------------

        protected override bool IsInputKey(Keys keyData)
        {
            return true;
        }

        protected override void OnLostFocus(EventArgs e)
        {
            ResetInput(true);
            base.OnLostFocus(e);
        }

        private void ResetInput(bool release)
        {
            if (release && client != null && client.IsConnected)
            {
                if (mouseMask != 0 && lastPointerValid)
                {
                    client.SendPointerEvent(0, lastRemoteX, lastRemoteY);
                }
                foreach (KeyValuePair<int, uint> pair in pressedKeys)
                {
                    client.SendKeyEvent(pair.Value, false);
                }
            }

            pressedKeys.Clear();
            mouseMask = 0;
            lastPointerValid = false;
            lastMaskSent = 0;
            leftCtrlVk = 0;
            altGrActive = false;
            altGrCtrlRetracted = false;
            if (Capture) Capture = false;
        }

        protected override void WndProc(ref Message m)
        {
            if (IsInputReady)
            {
                if (m.Msg == WM_KEYDOWN || m.Msg == WM_SYSKEYDOWN)
                {
                    if (HandleKeyMessage(m, true)) return;
                }
                else if (m.Msg == WM_KEYUP || m.Msg == WM_SYSKEYUP)
                {
                    if (HandleKeyMessage(m, false)) return;
                }
                else if (m.Msg == WM_CHAR || m.Msg == WM_SYSCHAR || m.Msg == WM_DEADCHAR || m.Msg == WM_SYSDEADCHAR)
                {
                    return;
                }
            }
            base.WndProc(ref m);
        }

        private bool HandleKeyMessage(Message m, bool down)
        {
            if (!IsInputReady) return false;

            int vk = (int)(m.WParam.ToInt64() & 0xFF);
            long lParam = m.LParam.ToInt64();
            int scanCode = (int)((lParam >> 16) & 0xFF);
            bool extended = ((lParam >> 24) & 1L) != 0;
            bool isRightAlt = KeyMap.IsRightAlt(vk, extended);

            if (down)
            {
                // Repeats of AltGr (or the retracted Left Ctrl) are consumed silently.
                if (altGrActive && isRightAlt) return true;
                if (altGrActive && altGrCtrlRetracted && vk == leftCtrlVk) return true;

                // On Windows, AltGr is delivered as Left Ctrl + Right Alt. If we
                // already forwarded Left Ctrl, retract it so the AltGr character
                // reaches the server without bogus Ctrl+Alt modifiers.
                if (!altGrActive && isRightAlt && leftCtrlVk != 0 && pressedKeys.ContainsKey(leftCtrlVk))
                {
                    client.SendKeyEvent(KeyMap.Control_L, false);
                    altGrActive = true;
                    altGrCtrlRetracted = true;
                    return true;
                }

                uint keysym;
                if (!pressedKeys.TryGetValue(vk, out keysym))
                {
                    if (KeyMap.TryMapSpecial(vk, scanCode, extended, out keysym))
                    {
                        // Modifier, navigation, function or keypad key.
                    }
                    else if (altGrActive)
                    {
                        if (!KeyMap.TryMapPrintable(vk, scanCode, out keysym)) keysym = 0;
                    }
                    else
                    {
                        bool ctrlDown = NativeMethods.IsKeyDown(KeyMap.VK_CONTROL) ||
                                        NativeMethods.IsKeyDown(KeyMap.VK_LCONTROL) ||
                                        NativeMethods.IsKeyDown(KeyMap.VK_RCONTROL);
                        bool altDown = NativeMethods.IsKeyDown(KeyMap.VK_MENU) ||
                                       NativeMethods.IsKeyDown(KeyMap.VK_LMENU) ||
                                       NativeMethods.IsKeyDown(KeyMap.VK_RMENU);
                        if (ctrlDown || altDown)
                        {
                            // Shortcuts use base keysyms (Ctrl+C sends Control_L + 'c').
                            if (!KeyMap.TryMapBase(vk, out keysym)) keysym = 0;
                        }
                        else
                        {
                            if (!KeyMap.TryMapPrintable(vk, scanCode, out keysym)) keysym = 0;
                        }
                    }

                    // Dead key or unmapped key: swallow it so nothing stray is sent.
                    if (keysym == 0) return true;

                    pressedKeys[vk] = keysym;
                    if (keysym == KeyMap.Control_L) leftCtrlVk = vk;
                }

                client.SendKeyEvent(keysym, true);
                return true;
            }

            // Key up.
            if (altGrActive && isRightAlt)
            {
                altGrActive = false;
                if (altGrCtrlRetracted)
                {
                    altGrCtrlRetracted = false;
                    // If Left Ctrl is still physically held, resume forwarding it.
                    if (leftCtrlVk != 0 && pressedKeys.ContainsKey(leftCtrlVk) && NativeMethods.IsKeyDown(KeyMap.VK_LCONTROL))
                    {
                        client.SendKeyEvent(KeyMap.Control_L, true);
                    }
                }
                return true;
            }

            if (altGrCtrlRetracted && vk == leftCtrlVk)
            {
                // Control was already released when the AltGr chord started.
                pressedKeys.Remove(vk);
                leftCtrlVk = 0;
                altGrCtrlRetracted = false;
                return true;
            }

            uint released;
            if (pressedKeys.TryGetValue(vk, out released))
            {
                pressedKeys.Remove(vk);
                if (vk == leftCtrlVk) leftCtrlVk = 0;
                client.SendKeyEvent(released, false);
            }
            return true;
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing)
            {
                toastTimer.Stop();
                toastTimer.Dispose();
                if (frame != null)
                {
                    frame.Dispose();
                    frame = null;
                }
                titleFont.Dispose();
                subtitleFont.Dispose();
                toastFont.Dispose();
            }
            base.Dispose(disposing);
        }
    }
}
