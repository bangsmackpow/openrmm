using System;
using System.Collections.Generic;

namespace GoVnc
{
    internal sealed class CliOptions
    {
        public bool ShowHelp;
        public bool ShowVersion;
        public string ParseError;

        public bool HasEndpoint;
        public string TargetRaw;
        public string Host;
        public int Port = EndpointParser.DefaultPort;

        public bool HasPassword;
        public string Password = "";

        public bool HasUsername;
        public string Username = "";

        public string TrustedTlsFingerprint;

        /// <summary>Connect through an OpenRMM remote-session relay WebSocket URL.</summary>
        public string RelayUrl = "";

        public bool Exclusive;
        public bool FullScreen;
        public bool NoPasswordPrompt;

        public bool ViewOnly;
        public bool AutoReconnect = true;
        public string ClipboardMode = "both"; // both | send | receive | off

        public static string Usage
        {
            get
            {
                return
                    "GoVNC - portable VNC viewer\r\n\r\n" +
                    "Usage:\r\n" +
                    "  GoVNC.exe [address] [options]\r\n\r\n" +
                    "Address forms:\r\n" +
                    "  host                 host on port 5900\r\n" +
                    "  host:5901            explicit port (100-65535 are ports)\r\n" +
                    "  host:1               VNC display :1 (same as port 5901)\r\n" +
                    "  host::5901           explicit port\r\n" +
                    "  [fe80::1]:5900       IPv6 address\r\n\r\n" +
                    "Options:\r\n" +
                    "      --relay <wss-url>     Connect through an OpenRMM remote-session relay\r\n" +
                    "  -p, --password <pw>       VNC password, or password for VeNCrypt Plain (or set GOVNC_PASSWORD)\r\n" +
                    "  -u, --username <user>     Username for VeNCrypt TLS Plain servers (or set GOVNC_USERNAME)\r\n" +
                    "      --tls-fingerprint <sha256>  Trust only this server certificate (hex SHA-256 pin)\r\n" +
                    "  -e, --exclusive           Disconnect other viewers (default is shared)\r\n" +
                    "  -f, --fullscreen          Start in full screen\r\n" +
                    "      --view-only           Start with keyboard and mouse input disabled\r\n" +
                    "      --clipboard <mode>    Clipboard sync: both (default), send, receive, off\r\n" +
                    "      --reconnect           Reconnect automatically after unexpected drops (default)\r\n" +
                    "      --no-reconnect        Do not reconnect automatically\r\n" +
                    "      --no-password-prompt  Never show password/credential/TLS-trust dialogs\r\n" +
                    "      --version             Show the GoVNC version\r\n" +
                    "  -h, --help                Show this help\r\n\r\n" +
                    "With no address, GoVNC opens with the connection bar focused.";
            }
        }

        public static CliOptions Parse(string[] args)
        {
            CliOptions options = new CliOptions();
            List<string> positionals = new List<string>();
            bool endOfOptions = false;

            for (int i = 0; i < args.Length; i++)
            {
                string arg = args[i];
                if (!endOfOptions && arg == "--")
                {
                    endOfOptions = true;
                    continue;
                }
                if (!endOfOptions && arg.Length > 1 && arg[0] == '-')
                {
                    switch (arg)
                    {
                        case "-h":
                        case "--help":
                        case "/?":
                            options.ShowHelp = true;
                            break;
                        case "-p":
                        case "--password":
                            if (i + 1 >= args.Length)
                            {
                                options.ParseError = "Option " + arg + " requires a password value.";
                                return options;
                            }
                            options.HasPassword = true;
                            options.Password = args[++i];
                            break;
                        case "-u":
                        case "--username":
                            if (i + 1 >= args.Length)
                            {
                                options.ParseError = "Option " + arg + " requires a username value.";
                                return options;
                            }
                            options.HasUsername = true;
                            options.Username = args[++i];
                            break;
                        case "--relay":
                            if (i + 1 >= args.Length || args[i + 1].Trim().Length == 0)
                            {
                                options.ParseError = "Option --relay requires a ws:// or wss:// URL.";
                                return options;
                            }
                            options.RelayUrl = args[++i].Trim();
                            break;
                        case "--tls-fingerprint":
                            if (i + 1 >= args.Length || args[i + 1].Trim().Length == 0)
                            {
                                options.ParseError = "Option --tls-fingerprint requires a SHA-256 fingerprint.";
                                return options;
                            }
                            options.TrustedTlsFingerprint = args[++i].Trim();
                            break;
                        case "-e":
                        case "--exclusive":
                            options.Exclusive = true;
                            break;
                        case "-f":
                        case "--fullscreen":
                            options.FullScreen = true;
                            break;
                        case "--no-password-prompt":
                            options.NoPasswordPrompt = true;
                            break;
                        case "--name-from-relay":
                            // Internal flag used by the govnc:// URL handler.
                            break;
                        case "--version":
                            options.ShowVersion = true;
                            break;
                        case "--view-only":
                            options.ViewOnly = true;
                            break;
                        case "--reconnect":
                            options.AutoReconnect = true;
                            break;
                        case "--no-reconnect":
                            options.AutoReconnect = false;
                            break;
                        case "--clipboard":
                            if (i + 1 >= args.Length)
                            {
                                options.ParseError = "Option --clipboard requires a mode: both, send, receive or off.";
                                return options;
                            }
                            {
                                string mode = args[++i].Trim().ToLowerInvariant();
                                if (mode != "both" && mode != "send" && mode != "receive" && mode != "off")
                                {
                                    options.ParseError = "Invalid --clipboard mode '" + args[i] + "'. Use both, send, receive or off.";
                                    return options;
                                }
                                options.ClipboardMode = mode;
                            }
                            break;
                        default:
                            options.ParseError = "Unknown option: " + arg;
                            return options;
                    }
                }
                else
                {
                    positionals.Add(arg);
                }
            }

            // Environment fallback; explicit command-line values take precedence.
            if (!options.HasPassword)
            {
                string environmentPassword = Environment.GetEnvironmentVariable("GOVNC_PASSWORD");
                if (environmentPassword != null)
                {
                    options.HasPassword = true;
                    options.Password = environmentPassword;
                }
            }
            if (!options.HasUsername)
            {
                string environmentUsername = Environment.GetEnvironmentVariable("GOVNC_USERNAME");
                if (environmentUsername != null)
                {
                    options.HasUsername = true;
                    options.Username = environmentUsername;
                }
            }

            if (options.ShowHelp || options.ShowVersion) return options;

            if (positionals.Count > 1)
            {
                options.ParseError = "Only one address may be given.";
                return options;
            }
            if (!string.IsNullOrEmpty(options.RelayUrl))
            {
                Uri relayUri;
                if (!Uri.TryCreate(options.RelayUrl, UriKind.Absolute, out relayUri) ||
                    (relayUri.Scheme != "ws" && relayUri.Scheme != "wss"))
                {
                    options.ParseError = "Option --relay requires a ws:// or wss:// URL.";
                    return options;
                }
                if (positionals.Count == 1)
                {
                    options.ParseError = "Do not combine an address with --relay.";
                    return options;
                }
                options.HasEndpoint = true;
                options.Host = "OpenRMM remote";
                options.Port = EndpointParser.DefaultPort;
                options.TargetRaw = "OpenRMM remote";
                options.AutoReconnect = false;
                return options;
            }
            if (positionals.Count == 1)
            {
                options.TargetRaw = positionals[0].Trim();
                string host;
                int port;
                string error;
                if (!EndpointParser.TryParse(options.TargetRaw, EndpointParser.DefaultPort, out host, out port, out error))
                {
                    options.ParseError = error;
                    return options;
                }
                options.HasEndpoint = true;
                options.Host = host;
                options.Port = port;
            }
            return options;
        }
    }
}
