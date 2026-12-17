using System;
using System.Globalization;

namespace GoVnc
{
    internal static class EndpointParser
    {
        public const int DefaultPort = 5900;

        /// <summary>Parses a port typed into the Port box. An empty value means 5900.</summary>
        public static bool TryParseUiPort(string text, out int port, out string error)
        {
            port = DefaultPort;
            error = null;
            string trimmed = (text ?? "").Trim();
            if (trimmed.Length == 0) return true;

            int value;
            if (!Int32.TryParse(trimmed, NumberStyles.None, CultureInfo.InvariantCulture, out value) || value < 1 || value > 65535)
            {
                error = "Port must be a number between 1 and 65535.";
                return false;
            }
            port = value;
            return true;
        }

        /// <summary>
        /// Parses "host", "host:port", "host:display" (0-99 means 5900+display),
        /// "host::port", "[IPv6]" or "[IPv6]:port". If no port is embedded,
        /// fallbackPort is used.
        /// </summary>
        public static bool TryParse(string target, int fallbackPort, out string host, out int port, out string error)
        {
            host = null;
            port = fallbackPort;
            error = null;

            if (fallbackPort < 1 || fallbackPort > 65535)
            {
                error = "Port must be a number between 1 and 65535.";
                return false;
            }

            string text = (target ?? "").Trim();
            if (text.StartsWith("vnc://", StringComparison.OrdinalIgnoreCase)) text = text.Substring(6);
            if (text.EndsWith("/", StringComparison.Ordinal)) text = text.Substring(0, text.Length - 1);

            if (text.Length == 0)
            {
                error = "Enter a host name or IP address.";
                return false;
            }
            if (text.IndexOf('/') >= 0 || text.IndexOf('?') >= 0 || text.IndexOf('#') >= 0)
            {
                error = "Enter only a host name or IP address, for example 192.168.1.20:5900.";
                return false;
            }

            string portText = null;
            bool explicitPort = false;

            if (text[0] == '[')
            {
                int close = text.IndexOf(']');
                if (close <= 1)
                {
                    error = "Invalid IPv6 address: missing closing ']'.";
                    return false;
                }
                host = text.Substring(1, close - 1).Trim();
                string rest = text.Substring(close + 1).Trim();
                if (rest.Length > 0)
                {
                    if (rest.StartsWith("::", StringComparison.Ordinal))
                    {
                        portText = rest.Substring(2).Trim();
                        explicitPort = true;
                    }
                    else if (rest[0] == ':')
                    {
                        portText = rest.Substring(1).Trim();
                        explicitPort = true;
                    }
                    else
                    {
                        error = "Invalid address. Use [IPv6]:port, for example [fe80::1]:5900.";
                        return false;
                    }
                }
            }
            else
            {
                int firstColon = text.IndexOf(':');
                if (firstColon < 0)
                {
                    host = text;
                }
                else
                {
                    int lastColon = text.LastIndexOf(':');
                    if (firstColon == lastColon)
                    {
                        host = text.Substring(0, firstColon).Trim();
                        portText = text.Substring(lastColon + 1).Trim();
                    }
                    else if (lastColon == firstColon + 1)
                    {
                        // host::port is the standard VNC notation for an explicit port.
                        host = text.Substring(0, firstColon).Trim();
                        portText = text.Substring(lastColon + 1).Trim();
                        explicitPort = true;
                    }
                    else
                    {
                        error = "Invalid address. For IPv6, wrap the address in brackets, for example [fe80::1]:5900.";
                        return false;
                    }
                }
            }

            if (string.IsNullOrEmpty(host))
            {
                error = "Enter a host name or IP address.";
                return false;
            }
            for (int i = 0; i < host.Length; i++)
            {
                if (char.IsWhiteSpace(host[i]))
                {
                    error = "Host names cannot contain spaces.";
                    return false;
                }
            }

            if (!string.IsNullOrEmpty(portText))
            {
                int number;
                if (!Int32.TryParse(portText, NumberStyles.None, CultureInfo.InvariantCulture, out number))
                {
                    error = "Invalid port or display number: \"" + portText + "\".";
                    return false;
                }

                if (!explicitPort && number >= 0 && number <= 99)
                {
                    // VNC convention: host:1 means display :1, which listens on 5901.
                    port = 5900 + number;
                }
                else if (number >= 1 && number <= 65535)
                {
                    port = number;
                }
                else
                {
                    error = "Port must be a number between 1 and 65535.";
                    return false;
                }
            }

            return true;
        }
    }
}
