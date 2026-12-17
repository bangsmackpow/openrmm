using System;
using System.Text;

namespace GoVnc
{
    /// <summary>Maps Windows virtual keys to X11 keysyms used by RFB KeyEvent.</summary>
    internal static class KeyMap
    {
        // Common X11 keysyms (see X11/keysymdef.h).
        public const uint BackSpace = 0xFF08;
        public const uint Tab = 0xFF09;
        public const uint Linefeed = 0xFF0A;
        public const uint Clear = 0xFF0B;
        public const uint Return = 0xFF0D;
        public const uint Pause = 0xFF13;
        public const uint ScrollLock = 0xFF14;
        public const uint Escape = 0xFF1B;
        public const uint Home = 0xFF50;
        public const uint Left = 0xFF51;
        public const uint Up = 0xFF52;
        public const uint Right = 0xFF53;
        public const uint Down = 0xFF54;
        public const uint PageUp = 0xFF55;
        public const uint PageDown = 0xFF56;
        public const uint End = 0xFF57;
        public const uint Print = 0xFF61;
        public const uint Insert = 0xFF63;
        public const uint Menu = 0xFF67;
        public const uint Help = 0xFF6A;
        public const uint NumLock = 0xFF7F;
        public const uint KP_Enter = 0xFF8D;
        public const uint KP_Multiply = 0xFFAA;
        public const uint KP_Add = 0xFFAB;
        public const uint KP_Separator = 0xFFAC;
        public const uint KP_Subtract = 0xFFAD;
        public const uint KP_Decimal = 0xFFAE;
        public const uint KP_Divide = 0xFFAF;
        public const uint KP_0 = 0xFFB0;
        public const uint F1 = 0xFFBE;
        public const uint Shift_L = 0xFFE1;
        public const uint Shift_R = 0xFFE2;
        public const uint Control_L = 0xFFE3;
        public const uint Control_R = 0xFFE4;
        public const uint CapsLock = 0xFFE5;
        public const uint Meta_L = 0xFFE7;
        public const uint Meta_R = 0xFFE8;
        public const uint Alt_L = 0xFFE9;
        public const uint Alt_R = 0xFFEA;
        public const uint Super_L = 0xFFEB;
        public const uint Super_R = 0xFFEC;
        public const uint Delete = 0xFFFF;

        public const int VK_SHIFT = 0x10;
        public const int VK_CONTROL = 0x11;
        public const int VK_MENU = 0x12;
        public const int VK_LSHIFT = 0xA0;
        public const int VK_RSHIFT = 0xA1;
        public const int VK_LCONTROL = 0xA2;
        public const int VK_RCONTROL = 0xA3;
        public const int VK_LMENU = 0xA4;
        public const int VK_RMENU = 0xA5;
        public const int VK_LWIN = 0x5B;
        public const int VK_RWIN = 0x5C;
        public const int VK_APPS = 0x5D;

        public static bool IsRightAlt(int virtualKey, bool extended)
        {
            return virtualKey == VK_RMENU || (virtualKey == VK_MENU && extended);
        }

        /// <summary>Maps modifiers, navigation, function keys and the numeric keypad.</summary>
        public static bool TryMapSpecial(int vk, int scanCode, bool extended, out uint keysym)
        {
            keysym = 0;
            switch (vk)
            {
                case VK_SHIFT:
                    keysym = scanCode == 0x36 ? Shift_R : Shift_L;
                    return true;
                case VK_LSHIFT:
                    keysym = Shift_L;
                    return true;
                case VK_RSHIFT:
                    keysym = Shift_R;
                    return true;
                case VK_CONTROL:
                    keysym = extended ? Control_R : Control_L;
                    return true;
                case VK_LCONTROL:
                    keysym = Control_L;
                    return true;
                case VK_RCONTROL:
                    keysym = Control_R;
                    return true;
                case VK_MENU:
                    keysym = extended ? Alt_R : Alt_L;
                    return true;
                case VK_LMENU:
                    keysym = Alt_L;
                    return true;
                case VK_RMENU:
                    keysym = Alt_R;
                    return true;
                case VK_LWIN:
                    keysym = Super_L;
                    return true;
                case VK_RWIN:
                    keysym = Super_R;
                    return true;
                case VK_APPS:
                    keysym = Menu;
                    return true;
                case 0x08:
                    keysym = BackSpace;
                    return true;
                case 0x09:
                    keysym = Tab;
                    return true;
                case 0x0D:
                    keysym = extended ? KP_Enter : Return;
                    return true;
                case 0x13:
                    keysym = Pause;
                    return true;
                case 0x14:
                    keysym = CapsLock;
                    return true;
                case 0x1B:
                    keysym = Escape;
                    return true;
                case 0x21:
                    keysym = PageUp;
                    return true;
                case 0x22:
                    keysym = PageDown;
                    return true;
                case 0x23:
                    keysym = End;
                    return true;
                case 0x24:
                    keysym = Home;
                    return true;
                case 0x25:
                    keysym = Left;
                    return true;
                case 0x26:
                    keysym = Up;
                    return true;
                case 0x27:
                    keysym = Right;
                    return true;
                case 0x28:
                    keysym = Down;
                    return true;
                case 0x2C:
                    keysym = Print;
                    return true;
                case 0x2D:
                    keysym = Insert;
                    return true;
                case 0x2E:
                    keysym = Delete;
                    return true;
                case 0x2F:
                    keysym = Help;
                    return true;
                case 0x6A:
                    keysym = KP_Multiply;
                    return true;
                case 0x6B:
                    keysym = KP_Add;
                    return true;
                case 0x6C:
                    keysym = KP_Separator;
                    return true;
                case 0x6D:
                    keysym = KP_Subtract;
                    return true;
                case 0x6E:
                    keysym = KP_Decimal;
                    return true;
                case 0x6F:
                    keysym = KP_Divide;
                    return true;
                case 0x90:
                    keysym = NumLock;
                    return true;
                case 0x91:
                    keysym = ScrollLock;
                    return true;
            }

            if (vk >= 0x60 && vk <= 0x69) // VK_NUMPAD0 .. VK_NUMPAD9
            {
                keysym = KP_0 + (uint)(vk - 0x60);
                return true;
            }
            if (vk >= 0x70 && vk <= 0x87) // VK_F1 .. VK_F24
            {
                keysym = F1 + (uint)(vk - 0x70);
                return true;
            }
            return false;
        }

        /// <summary>
        /// Maps an ordinary (non-modifier) key using the active keyboard layout
        /// and current modifier/caps-lock state.
        /// </summary>
        public static bool TryMapPrintable(int vk, int scanCode, out uint keysym)
        {
            keysym = 0;

            byte[] state = new byte[256];
            if (NativeMethods.GetKeyboardState(state))
            {
                uint scan = NativeMethods.MapVirtualKey((uint)vk, 0);
                if (scan == 0) scan = (uint)scanCode;
                StringBuilder text = new StringBuilder(8);
                int count = NativeMethods.ToUnicode((uint)vk, scan, state, text, text.Capacity, 0);
                if (count > 0)
                {
                    char c = text[0];
                    if (c >= 0x20 && c != 0x7F)
                    {
                        keysym = CharToKeysym(c);
                        return true;
                    }
                }
            }
            return TryMapBase(vk, out keysym);
        }

        /// <summary>
        /// Maps a key ignoring Shift/CapsLock. Used with Ctrl/Alt shortcuts so
        /// that e.g. Ctrl+C sends Control_L + 'c' rather than a control code.
        /// </summary>
        public static bool TryMapBase(int vk, out uint keysym)
        {
            keysym = 0;
            if (vk >= 'A' && vk <= 'Z')
            {
                keysym = (uint)(vk - 'A' + 'a');
                return true;
            }
            if (vk >= '0' && vk <= '9')
            {
                keysym = (uint)vk;
                return true;
            }
            if (vk == 0x20)
            {
                keysym = 0x20;
                return true;
            }

            // Punctuation / OEM keys: ask the layout for the unshifted character.
            if ((vk >= 0xBA && vk <= 0xC0) || (vk >= 0xDB && vk <= 0xDF) || vk == 0xE2)
            {
                uint ch = NativeMethods.MapVirtualKey((uint)vk, 2); // MAPVK_VK_TO_CHAR
                int code = (int)(ch & 0xFF);
                if (code >= 0x20 && code != 0x7F)
                {
                    keysym = (uint)code;
                    return true;
                }
            }
            return false;
        }

        public static uint CharToKeysym(char c)
        {
            if (c <= 0xFF) return c;
            // Unicode keysym convention for characters outside Latin-1.
            return 0x01000000u | c;
        }
    }
}
