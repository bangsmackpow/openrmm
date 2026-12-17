using System;
using System.Runtime.InteropServices;
using System.Text;
using System.Windows.Forms;

namespace GoVnc
{
    internal static class NativeMethods
    {
        public const int EM_SETCUEBANNER = 0x1501;

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        public static extern IntPtr SendMessage(IntPtr hWnd, int msg, IntPtr wParam, string lParam);

        [DllImport("user32.dll")]
        public static extern bool GetKeyboardState(byte[] keyState);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        public static extern int ToUnicode(uint virtualKey, uint scanCode, byte[] keyState,
            [Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder buffer, int bufferLength, uint flags);

        [DllImport("user32.dll")]
        public static extern uint MapVirtualKey(uint code, uint mapType);

        [DllImport("user32.dll")]
        public static extern short GetKeyState(int virtualKey);

        [DllImport("dwmapi.dll")]
        private static extern int DwmSetWindowAttribute(IntPtr hwnd, int attribute, ref int value, int size);

        public const int ATTACH_PARENT_PROCESS = -1;

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool AttachConsole(int processId);

        /// <summary>Best-effort dark title bar on Windows 10 1809+ and Windows 11.</summary>
        public static void EnableDarkTitleBar(Form form)
        {
            if (form == null || !form.IsHandleCreated) return;
            try
            {
                if (Environment.OSVersion.Platform != PlatformID.Win32NT || Environment.OSVersion.Version.Major < 10) return;
                int enabled = 1;
                DwmSetWindowAttribute(form.Handle, 20, ref enabled, 4); // DWMWA_USE_IMMERSIVE_DARK_MODE (Win10 2004+/Win11)
                DwmSetWindowAttribute(form.Handle, 19, ref enabled, 4); // older Windows 10 builds
            }
            catch (Exception)
            {
                // Cosmetic only.
            }
        }

        public static bool IsKeyDown(int virtualKey)
        {
            return (GetKeyState(virtualKey) & 0x8000) != 0;
        }

        public static void SetCueBanner(TextBox box, string text)
        {
            if (box == null || !box.IsHandleCreated) return;
            try
            {
                SendMessage(box.Handle, EM_SETCUEBANNER, new IntPtr(1), text);
            }
            catch (Exception)
            {
                // Cue banner is cosmetic.
            }
        }
    }
}
