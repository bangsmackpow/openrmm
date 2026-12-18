using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Globalization;
using System.IO;
using System.Net.Sockets;
using System.Text;
using System.Threading;
using System.Windows.Forms;

namespace GoVnc
{
    internal sealed class MainForm : Form
    {
        private enum ConnectionState
        {
            Disconnected,
            Connecting,
            Connected,
            Reconnecting
        }

        private static readonly Color InfoLabelColor = Color.FromArgb(150, 156, 168);
        private static readonly Color ViewOnlyLabelColor = Color.FromArgb(255, 196, 100);
        private static readonly int[] ReconnectDelaysSeconds = new int[] { 1, 2, 4, 8, 15, 30 };

        private readonly CliOptions cliOptions;
        private readonly object clientLock = new object();
        private readonly RemoteView view;
        private readonly TableLayoutPanel root;
        private readonly FlowLayoutPanel topBar;
        private readonly TableLayoutPanel statusPanel;
        private readonly TextBox hostBox;
        private readonly TextBox portBox;
        private readonly TextBox passwordBox;
        private readonly Button connectButton;
        private readonly Button disconnectButton;
        private readonly Button viewModeButton;
        private readonly Button fullScreenButton;
        private readonly Button toolsButton;
        private readonly Label statusLabel;
        private readonly Label infoLabel;
        private readonly Label brandLabel;
        private readonly ContextMenuStrip toolsMenu;
        private readonly ContextMenuStrip keysSubMenu;
        private readonly ToolStripMenuItem saveScreenshotItem;
        private readonly ToolStripMenuItem sendClipboardNowItem;
        private readonly ToolStripMenuItem sendClipboardItem;
        private readonly ToolStripMenuItem receiveClipboardItem;
        private readonly ToolStripMenuItem viewOnlyItem;
        private readonly ToolStripMenuItem autoReconnectItem;
        private readonly ToolStripMenuItem sendKeysItem;
        private readonly ToolStripMenuItem openScreenshotsItem;
        private readonly ToolStripMenuItem aboutItem;
        private readonly ToolTip toolTip;
        private readonly System.Windows.Forms.Timer hideBarTimer;
        private readonly System.Windows.Forms.Timer clipboardTimer;
        private readonly System.Windows.Forms.Timer telemetryTimer;
        private readonly System.Windows.Forms.Timer reconnectTimer;

        private const int ClipboardPollIntervalMs = 250;

        private volatile RfbClient currentClient;
        private volatile int generation;
        private int frameQueued;
        private Cursor remoteCursor;
        private string connectedEndpoint = "";
        private ConnectionState connectionState = ConnectionState.Disconnected;

        // Text last known to be on both sides of the clipboard sync. It is kept
        // in Windows form (CRLF line endings) and prevents echo loops.
        private string lastSyncedClipboard;
        private bool hasClipboardBaseline;
        private bool clipboardSendEnabled = true;
        private bool clipboardReceiveEnabled = true;

        // In-memory session state (never persisted to disk).
        private RfbClientOptions sessionOptions;
        private bool sessionAllowPrompt;
        private bool sessionEstablished;
        private bool viewOnlyMode;
        private bool autoReconnectEnabled;
        private bool reconnectPending;
        private int reconnectAttempt;
        private Exception lastReconnectFailure;

        // Telemetry snapshot.
        private RfbClient telemetryClient;
        private long telemetryBytesAtSample;
        private long telemetryFramesAtSample;
        private long telemetrySampleTimestamp;
        private string telemetryText = "";

        // Certificates explicitly trusted by the user during this GoVNC session.
        private readonly HashSet<string> trustedTlsFingerprints = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

        private bool fullScreen;
        private FormWindowState preFullScreenState = FormWindowState.Normal;
        private Rectangle preFullScreenBounds;
        private Screen preFullScreenScreen;
        private int lastFullScreenToggleTick;

        public MainForm(CliOptions options)
        {
            cliOptions = options ?? new CliOptions();
            autoReconnectEnabled = cliOptions.AutoReconnect;
            viewOnlyMode = cliOptions.ViewOnly;
            switch ((cliOptions.ClipboardMode ?? "both").ToLowerInvariant())
            {
                case "off":
                    clipboardSendEnabled = false;
                    clipboardReceiveEnabled = false;
                    break;
                case "send":
                    clipboardSendEnabled = true;
                    clipboardReceiveEnabled = false;
                    break;
                case "receive":
                    clipboardSendEnabled = false;
                    clipboardReceiveEnabled = true;
                    break;
                default:
                    clipboardSendEnabled = true;
                    clipboardReceiveEnabled = true;
                    break;
            }

            Text = "GoVNC";
            BackColor = Color.FromArgb(24, 24, 26);
            ForeColor = Color.FromArgb(235, 235, 240);
            Font = new Font("Segoe UI", 9.5f);
            AutoScaleMode = AutoScaleMode.Dpi;
            AutoScaleDimensions = new SizeF(96f, 96f);
            StartPosition = FormStartPosition.CenterScreen;
            MinimumSize = new Size(900, 600);
            // Fit the default window to smaller displays instead of running off-screen.
            Rectangle workArea = Screen.PrimaryScreen.WorkingArea;
            int initialWidth = Math.Min(1280, Math.Max(900, workArea.Width - 80));
            int initialHeight = Math.Min(800, Math.Max(600, workArea.Height - 100));
            ClientSize = new Size(initialWidth, initialHeight);
            KeyPreview = false;
            DoubleBuffered = true;
            try { Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath); }
            catch (Exception) { }

            toolTip = new ToolTip();
            hideBarTimer = new System.Windows.Forms.Timer();
            hideBarTimer.Interval = 2500;
            hideBarTimer.Tick += HideBarTimer_Tick;

            clipboardTimer = new System.Windows.Forms.Timer();
            clipboardTimer.Interval = ClipboardPollIntervalMs;
            clipboardTimer.Tick += ClipboardTimer_Tick;
            clipboardTimer.Start();

            telemetryTimer = new System.Windows.Forms.Timer();
            telemetryTimer.Interval = 1000;
            telemetryTimer.Tick += TelemetryTimer_Tick;

            reconnectTimer = new System.Windows.Forms.Timer();
            reconnectTimer.Interval = 1000;
            reconnectTimer.Tick += ReconnectTimer_Tick;

            // ---- root layout: connection bar / remote view / status bar ----
            root = new TableLayoutPanel();
            root.Dock = DockStyle.Fill;
            root.Margin = new Padding(0);
            root.Padding = new Padding(0);
            root.ColumnCount = 1;
            root.RowCount = 3;
            root.BackColor = BackColor;
            root.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100f));
            root.RowStyles.Add(new RowStyle(SizeType.AutoSize));
            root.RowStyles.Add(new RowStyle(SizeType.Percent, 100f));
            root.RowStyles.Add(new RowStyle(SizeType.Absolute, 27f));
            Controls.Add(root);

            // ---- top connection bar ----
            topBar = new FlowLayoutPanel();
            topBar.Anchor = AnchorStyles.Top | AnchorStyles.Left | AnchorStyles.Right;
            topBar.AutoSize = true;
            topBar.AutoSizeMode = AutoSizeMode.GrowAndShrink;
            topBar.WrapContents = true;
            topBar.FlowDirection = FlowDirection.LeftToRight;
            topBar.BackColor = Color.FromArgb(37, 37, 38);
            topBar.Margin = new Padding(0);
            topBar.Padding = new Padding(10, 7, 10, 5);

            brandLabel = new Label();
            brandLabel.Text = "GoVNC";
            brandLabel.Font = new Font("Segoe UI", 13f, FontStyle.Bold);
            brandLabel.ForeColor = Color.FromArgb(79, 193, 255);
            brandLabel.BackColor = Color.Transparent;
            brandLabel.AutoSize = true;
            brandLabel.Margin = new Padding(2, 4, 10, 2);

            Label hostLabel = MakeBarLabel("Host");
            hostBox = MakeBarTextBox(174, 0);
            hostBox.MaxLength = 256;

            Label portLabel = MakeBarLabel("Port");
            portBox = MakeBarTextBox(54, 1);
            portBox.MaxLength = 5;
            portBox.Text = "5900";
            portBox.TextAlign = HorizontalAlignment.Center;
            portBox.KeyPress += delegate(object sender, KeyPressEventArgs e)
            {
                if (!char.IsControl(e.KeyChar) && !char.IsDigit(e.KeyChar)) e.Handled = true;
            };

            passwordBox = MakeBarTextBox(146, 2);
            passwordBox.MaxLength = 128;
            passwordBox.UseSystemPasswordChar = true;

            connectButton = MakeBarButton("Connect", true);
            connectButton.TabIndex = 3;
            connectButton.Click += delegate { ConnectFromInputs(); };

            disconnectButton = MakeBarButton("Disconnect", false);
            disconnectButton.TabIndex = 4;
            disconnectButton.Enabled = false;
            disconnectButton.Click += delegate { DisconnectClicked(); };

            Panel separator = new Panel();
            separator.Width = 1;
            separator.Height = 22;
            separator.BackColor = Color.FromArgb(72, 72, 80);
            separator.Margin = new Padding(8, 5, 8, 5);

            viewModeButton = MakeBarButton("View: Fit", false);
            viewModeButton.TabIndex = 5;
            viewModeButton.Enabled = false;
            viewModeButton.MinimumSize = new Size(106, 0);
            viewModeButton.Click += delegate { ToggleViewMode(); };

            fullScreenButton = MakeBarButton("Full screen (F11)", false);
            fullScreenButton.TabIndex = 6;
            fullScreenButton.Click += delegate { ToggleFullScreen(); };

            toolsButton = MakeBarButton("Tools \u25BE", false);
            toolsButton.TabIndex = 7;

            toolsMenu = CreateStyledMenu();
            keysSubMenu = CreateStyledMenu();

            AddKeysItem("Ctrl+Alt+Del", KeyMap.Control_L, KeyMap.Alt_L, KeyMap.Delete);
            AddKeysItem("Alt+Tab", KeyMap.Alt_L, KeyMap.Tab);
            AddKeysItem("Ctrl+Esc", KeyMap.Control_L, KeyMap.Escape);
            AddKeysItem("Alt+F4", KeyMap.Alt_L, KeyMap.F1 + 3);
            AddKeysItem("Ctrl+Shift+Esc", KeyMap.Control_L, KeyMap.Shift_L, KeyMap.Escape);
            keysSubMenu.Items.Add(new ToolStripSeparator());
            AddKeysItem("Windows key", KeyMap.Super_L);

            sendKeysItem = new ToolStripMenuItem("Send keys");
            sendKeysItem.ForeColor = Color.White;
            sendKeysItem.DropDown = keysSubMenu;

            saveScreenshotItem = MakeToolsItem("Save screenshot", delegate { SaveScreenshot(); });
            sendClipboardNowItem = MakeToolsItem("Send clipboard now", delegate { SendClipboardNow(); });
            toolsMenu.Items.Add(saveScreenshotItem);
            toolsMenu.Items.Add(sendClipboardNowItem);
            toolsMenu.Items.Add(new ToolStripSeparator());

            sendClipboardItem = MakeToolsItem("Send local clipboard", delegate { SetClipboardSendEnabled(!clipboardSendEnabled); });
            receiveClipboardItem = MakeToolsItem("Receive remote clipboard", delegate { SetClipboardReceiveEnabled(!clipboardReceiveEnabled); });
            toolsMenu.Items.Add(sendClipboardItem);
            toolsMenu.Items.Add(receiveClipboardItem);
            toolsMenu.Items.Add(new ToolStripSeparator());

            viewOnlyItem = MakeToolsItem("View only", delegate { SetViewOnlyMode(!viewOnlyMode); });
            autoReconnectItem = MakeToolsItem("Auto-reconnect", delegate { SetAutoReconnectEnabled(!autoReconnectEnabled); });
            toolsMenu.Items.Add(viewOnlyItem);
            toolsMenu.Items.Add(autoReconnectItem);
            toolsMenu.Items.Add(new ToolStripSeparator());

            toolsMenu.Items.Add(sendKeysItem);
            openScreenshotsItem = MakeToolsItem("Open screenshots folder", delegate { OpenScreenshotsFolder(); });
            toolsMenu.Items.Add(openScreenshotsItem);
            toolsMenu.Items.Add(new ToolStripSeparator());
            aboutItem = MakeToolsItem("About GoVNC", delegate { ShowAbout(); });
            toolsMenu.Items.Add(aboutItem);

            toolsMenu.Opening += delegate { UpdateToolsMenuState(); };
            toolsButton.Click += delegate
            {
                toolsMenu.Show(toolsButton, new Point(0, toolsButton.Height));
            };

            topBar.Controls.Add(brandLabel);
            topBar.Controls.Add(hostLabel);
            topBar.Controls.Add(hostBox);
            topBar.Controls.Add(portLabel);
            topBar.Controls.Add(portBox);
            topBar.Controls.Add(passwordBox);
            topBar.Controls.Add(connectButton);
            topBar.Controls.Add(disconnectButton);
            topBar.Controls.Add(separator);
            topBar.Controls.Add(viewModeButton);
            topBar.Controls.Add(fullScreenButton);
            topBar.Controls.Add(toolsButton);

            KeyEventHandler enterConnects = delegate(object sender, KeyEventArgs e)
            {
                if (e.KeyCode == Keys.Enter)
                {
                    e.SuppressKeyPress = true;
                    e.Handled = true;
                    ConnectFromInputs();
                }
            };
            hostBox.KeyDown += enterConnects;
            portBox.KeyDown += enterConnects;
            passwordBox.KeyDown += enterConnects;

            toolTip.SetToolTip(passwordBox, "VNC password. Leave empty to be prompted only if the server requires one.");
            toolTip.SetToolTip(viewModeButton, "Toggle between fit-to-window and actual size (1:1).");
            toolTip.SetToolTip(fullScreenButton, "Toggle full screen. Press F11 to exit; move the mouse to the top edge for the toolbar.");
            toolTip.SetToolTip(toolsButton, "Screenshot, clipboard, view-only mode, auto-reconnect, Send keys and About.");

            // ---- remote desktop view ----
            view = new RemoteView();
            view.ViewOnly = viewOnlyMode;
            view.Dock = DockStyle.Fill;
            view.Margin = new Padding(0);
            view.MouseMove += delegate(object sender, MouseEventArgs e)
            {
                if (fullScreen && !topBar.Visible && e.Y <= 2) ShowFullScreenBar();
            };
            topBar.MouseEnter += delegate
            {
                if (fullScreen) hideBarTimer.Stop();
            };
            topBar.MouseLeave += delegate
            {
                if (fullScreen && topBar.Visible)
                {
                    hideBarTimer.Stop();
                    hideBarTimer.Start();
                }
            };

            // ---- status bar ----
            statusPanel = new TableLayoutPanel();
            statusPanel.Dock = DockStyle.Fill;
            statusPanel.Margin = new Padding(0);
            statusPanel.Padding = new Padding(0);
            statusPanel.ColumnCount = 2;
            statusPanel.RowCount = 1;
            statusPanel.BackColor = Color.FromArgb(27, 27, 30);
            statusPanel.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100f));
            statusPanel.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));
            statusPanel.RowStyles.Add(new RowStyle(SizeType.Percent, 100f));

            statusLabel = new Label();
            statusLabel.Dock = DockStyle.Fill;
            statusLabel.AutoSize = false;
            statusLabel.AutoEllipsis = true;
            statusLabel.TextAlign = ContentAlignment.MiddleLeft;
            statusLabel.Padding = new Padding(8, 0, 0, 0);
            statusLabel.Margin = new Padding(0);
            statusLabel.ForeColor = Color.FromArgb(190, 195, 205);
            statusLabel.BackColor = Color.Transparent;
            statusLabel.Text = "Not connected";

            infoLabel = new Label();
            infoLabel.Dock = DockStyle.Fill;
            infoLabel.AutoSize = true;
            infoLabel.TextAlign = ContentAlignment.MiddleRight;
            infoLabel.Padding = new Padding(0, 0, 8, 0);
            infoLabel.Margin = new Padding(0);
            infoLabel.ForeColor = Color.FromArgb(150, 156, 168);
            infoLabel.BackColor = Color.Transparent;
            infoLabel.Text = "";

            statusPanel.Controls.Add(statusLabel, 0, 0);
            statusPanel.Controls.Add(infoLabel, 1, 0);

            root.Controls.Add(topBar, 0, 0);
            root.Controls.Add(view, 0, 1);
            root.Controls.Add(statusPanel, 0, 2);

            view.SetOverlay("GoVNC", "Enter a host and port above, then click Connect.");
            SetConnectionUi(ConnectionState.Disconnected);
        }

        // ------------------------------------------------------------------
        // Control factories
        // ------------------------------------------------------------------

        private static Label MakeBarLabel(string text)
        {
            Label label = new Label();
            label.Text = text;
            label.AutoSize = true;
            label.ForeColor = Color.FromArgb(200, 205, 214);
            label.BackColor = Color.Transparent;
            label.Margin = new Padding(0, 8, 4, 0);
            return label;
        }

        private static TextBox MakeBarTextBox(int width, int tabIndex)
        {
            TextBox box = new TextBox();
            box.Width = width;
            box.TabIndex = tabIndex;
            box.Font = new Font("Segoe UI", 9.5f);
            box.BackColor = Color.FromArgb(51, 51, 55);
            box.ForeColor = Color.White;
            box.BorderStyle = BorderStyle.FixedSingle;
            box.Margin = new Padding(0, 4, 8, 3);
            return box;
        }

        private static Button MakeBarButton(string text, bool accent)
        {
            Button button = new Button();
            button.Text = text;
            button.AutoSize = true;
            button.AutoSizeMode = AutoSizeMode.GrowAndShrink;
            button.FlatStyle = FlatStyle.Flat;
            button.FlatAppearance.BorderSize = 0;
            button.FlatAppearance.MouseOverBackColor = accent ? Color.FromArgb(17, 119, 187) : Color.FromArgb(80, 80, 88);
            button.FlatAppearance.MouseDownBackColor = accent ? Color.FromArgb(12, 90, 145) : Color.FromArgb(60, 60, 66);
            button.BackColor = accent ? Color.FromArgb(14, 99, 156) : Color.FromArgb(60, 60, 66);
            button.ForeColor = Color.White;
            button.Font = new Font("Segoe UI", 9.25f);
            button.Padding = new Padding(10, 4, 10, 4);
            button.Margin = new Padding(0, 3, 6, 2);
            button.UseVisualStyleBackColor = false;
            button.TabStop = true;
            return button;
        }

        private static ContextMenuStrip CreateStyledMenu()
        {
            ContextMenuStrip menu = new ContextMenuStrip();
            menu.ShowImageMargin = false;
            menu.ShowCheckMargin = true;
            menu.BackColor = Color.FromArgb(43, 43, 48);
            menu.ForeColor = Color.White;
            menu.Renderer = new ToolStripProfessionalRenderer(new DarkMenuColorTable());
            menu.Font = new Font("Segoe UI", 9.25f);
            return menu;
        }

        private ToolStripMenuItem MakeToolsItem(string text, EventHandler click)
        {
            ToolStripMenuItem item = new ToolStripMenuItem(text);
            item.ForeColor = Color.White;
            item.Click += delegate(object sender, EventArgs e)
            {
                click(sender, e);
                FocusViewSoon();
            };
            return item;
        }

        private void FocusViewSoon()
        {
            try
            {
                if (IsDisposed || !IsHandleCreated) return;
                BeginInvoke(new Action(delegate { if (!IsDisposed && view != null) view.Focus(); }));
            }
            catch (Exception) { }
        }

        private void AddKeysItem(string text, params uint[] keysyms)
        {
            uint[] captured = keysyms;
            ToolStripMenuItem item = new ToolStripMenuItem(text);
            item.ForeColor = Color.White;
            item.Click += delegate
            {
                RfbClient c = currentClient;
                if (c != null && c.IsConnected) c.SendKeyCombo(captured);
                FocusViewSoon();
            };
            keysSubMenu.Items.Add(item);
        }

        // ------------------------------------------------------------------
        // Form lifecycle
        // ------------------------------------------------------------------

        protected override void OnHandleCreated(EventArgs e)
        {
            base.OnHandleCreated(e);
            NativeMethods.EnableDarkTitleBar(this);
        }

        protected override void OnShown(EventArgs e)
        {
            base.OnShown(e);
            NativeMethods.SetCueBanner(hostBox, "IP or hostname");
            NativeMethods.SetCueBanner(passwordBox, "Password (optional)");

            if (cliOptions.FullScreen) EnterFullScreen();

            if (cliOptions.HasEndpoint)
            {
                hostBox.Text = cliOptions.TargetRaw;
                portBox.Text = cliOptions.Port.ToString(CultureInfo.InvariantCulture);
                if (cliOptions.HasPassword) passwordBox.Text = cliOptions.Password;
                BeginInvoke(new Action(ConnectFromCli));
            }
            else
            {
                hostBox.Focus();
            }
        }

        protected override void OnFormClosing(FormClosingEventArgs e)
        {
            RfbClient old;
            lock (clientLock)
            {
                generation = generation + 1;
                old = currentClient;
                currentClient = null;
            }
            if (old != null)
            {
                try { old.Close(); } catch (Exception) { }
            }
            hideBarTimer.Stop();
            clipboardTimer.Stop();
            telemetryTimer.Stop();
            reconnectTimer.Stop();
            reconnectPending = false;
            ResetClipboardSync();
            ResetRemoteCursor();
            base.OnFormClosing(e);
        }

        protected override void OnFormClosed(FormClosedEventArgs e)
        {
            toolsMenu.Dispose();
            if (!keysSubMenu.IsDisposed) keysSubMenu.Dispose();
            toolTip.Dispose();
            base.OnFormClosed(e);
        }

        protected override bool ProcessCmdKey(ref Message msg, Keys keyData)
        {
            if ((keyData & Keys.KeyCode) == Keys.F11 &&
                (keyData & (Keys.Alt | Keys.Control)) == Keys.None)
            {
                // Ignore auto-repeat (bit 30 of lParam) and very fast double presses.
                bool isRepeat = (msg.LParam.ToInt64() & (1L << 30)) != 0;
                int now = Environment.TickCount;
                if (!isRepeat && unchecked(now - lastFullScreenToggleTick) > 250)
                {
                    lastFullScreenToggleTick = now;
                    ToggleFullScreen();
                }
                return true;
            }
            return base.ProcessCmdKey(ref msg, keyData);
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing)
            {
                ResetRemoteCursor();
                hideBarTimer.Dispose();
                clipboardTimer.Dispose();
                telemetryTimer.Dispose();
                reconnectTimer.Dispose();
            }
            base.Dispose(disposing);
        }

        // ------------------------------------------------------------------
        // Connecting and disconnecting
        // ------------------------------------------------------------------

        private void ConnectFromCli()
        {
            StartConnect(cliOptions.Host, cliOptions.Port,
                         cliOptions.HasPassword ? cliOptions.Password : "",
                         cliOptions.HasPassword,
                         !cliOptions.NoPasswordPrompt,
                         !cliOptions.Exclusive,
                         cliOptions.RelayUrl);
        }

        private void ConnectFromInputs()
        {
            int uiPort;
            string error;
            if (!EndpointParser.TryParseUiPort(portBox.Text, out uiPort, out error))
            {
                statusLabel.Text = error;
                portBox.Focus();
                portBox.SelectAll();
                return;
            }

            string host;
            int port;
            if (!EndpointParser.TryParse(hostBox.Text, uiPort, out host, out port, out error))
            {
                statusLabel.Text = error;
                hostBox.Focus();
                hostBox.SelectAll();
                return;
            }

            bool hasPassword = passwordBox.Text.Length > 0;
            StartConnect(host, port, passwordBox.Text, hasPassword,
                         !cliOptions.NoPasswordPrompt, !cliOptions.Exclusive, "");
        }

        private void StartConnect(string host, int port, string password, bool hasPassword, bool allowPrompt, bool shared,
                                  string relayUrl)
        {
            StopReconnectWait();
            reconnectAttempt = 0;
            lastReconnectFailure = null;
            sessionEstablished = false;

            RfbClientOptions options = new RfbClientOptions();
            options.Host = host;
            options.Port = port;
            options.RelayUrl = relayUrl ?? "";
            options.Password = password ?? "";
            options.HasPassword = hasPassword;
            options.Username = cliOptions.HasUsername ? (cliOptions.Username ?? "") : "";
            options.HasUsername = cliOptions.HasUsername;
            options.TrustedTlsFingerprint = cliOptions.TrustedTlsFingerprint;
            options.Shared = shared;

            sessionOptions = options;
            sessionAllowPrompt = allowPrompt;
            connectedEndpoint = string.IsNullOrEmpty(options.RelayUrl)
                ? FormatEndpoint(host, port)
                : "OpenRMM remote session";
            if (!string.IsNullOrEmpty(options.RelayUrl))
            {
                cliOptions.AutoReconnect = false;
            }
            BeginConnectionAttempt(false);
        }

        /// <summary>
        /// Starts a connection worker for the current in-memory session options.
        /// User-initiated starts and automatic reconnect attempts share this path,
        /// with fresh generation-scoped prompt callbacks for each attempt.
        /// </summary>
        private void BeginConnectionAttempt(bool isReconnect)
        {
            RfbClientOptions options = sessionOptions;
            if (options == null) return;

            RfbClient old;
            int gen;
            lock (clientLock)
            {
                generation = generation + 1;
                gen = generation;
                old = currentClient;
                currentClient = null;
            }
            if (old != null)
            {
                try { old.Close(); } catch (Exception) { }
            }

            Interlocked.Exchange(ref frameQueued, 0);
            view.Client = null;
            ResetRemoteCursor();
            view.ClearFrame();
            ResetClipboardSync();
            StopTelemetry();
            infoLabel.Text = "";
            infoLabel.ForeColor = InfoLabelColor;

            string host = options.Host;
            int port = options.Port;
            Func<bool, string> prompt = null;
            Func<bool, VeNCryptCredentials> plainPrompt = null;
            if (sessionAllowPrompt)
            {
                prompt = delegate(bool retry) { return PromptForPassword(gen, host, port, retry); };
                plainPrompt = delegate(bool retry) { return PromptForCredentials(gen, host, port, retry, options); };
                options.CertificatePrompt = delegate(TlsCertificateInfo info) { return PromptForCertificate(gen, info); };
            }
            else
            {
                options.CertificatePrompt = null;
            }
            options.PasswordPrompt = prompt;
            options.PlainCredentialsPrompt = plainPrompt;

            if (!isReconnect)
            {
                view.SetOverlay("Connecting...", connectedEndpoint);
                statusLabel.Text = "Connecting to " + connectedEndpoint + "...";
                SetConnectionUi(ConnectionState.Connecting);
            }
            else
            {
                int attempt = Math.Max(1, reconnectAttempt);
                view.SetOverlay("Reconnecting...", "Attempt " + attempt + " \u2014 connecting to " + connectedEndpoint + "...");
                statusLabel.Text = "Reconnecting (attempt " + attempt + ") to " + connectedEndpoint + "...";
                SetConnectionUi(ConnectionState.Reconnecting);
            }

            Thread worker = new Thread(delegate() { ConnectWorker(gen, options, prompt, plainPrompt); });
            worker.IsBackground = true;
            worker.Name = "GoVNC network";
            worker.Start();
        }

        private static string FormatEndpoint(string host, int port)
        {
            string shownHost = host.IndexOf(':') >= 0 ? "[" + host + "]" : host;
            return shownHost + ":" + port.ToString(CultureInfo.InvariantCulture);
        }

        private string PromptForPassword(int gen, string host, int port, bool retry)
        {
            try
            {
                if (IsDisposed || !IsHandleCreated) return null;
                return (string)Invoke(new Func<string>(delegate
                {
                    if (gen != generation) return null;
                    using (PasswordDialog dialog = new PasswordDialog(host, port, retry))
                    {
                        return dialog.ShowDialog(this) == DialogResult.OK ? dialog.Password : null;
                    }
                }));
            }
            catch (Exception)
            {
                return null;
            }
        }

        private VeNCryptCredentials PromptForCredentials(int gen, string host, int port, bool retry, RfbClientOptions options)
        {
            try
            {
                if (IsDisposed || !IsHandleCreated) return null;
                string initialUsername = options != null ? (options.Username ?? "") : "";
                string initialPassword = options != null && options.HasPassword ? (options.Password ?? "") : "";
                return (VeNCryptCredentials)Invoke(new Func<VeNCryptCredentials>(delegate
                {
                    if (gen != generation) return null;
                    using (CredentialsDialog dialog = new CredentialsDialog(host, port, retry, initialUsername, initialPassword))
                    {
                        if (dialog.ShowDialog(this) != DialogResult.OK) return null;
                        VeNCryptCredentials credentials = new VeNCryptCredentials();
                        credentials.Username = dialog.Username;
                        credentials.Password = dialog.Password;
                        return credentials;
                    }
                }));
            }
            catch (Exception)
            {
                return null;
            }
        }

        private bool PromptForCertificate(int gen, TlsCertificateInfo info)
        {
            try
            {
                if (IsDisposed || !IsHandleCreated || info == null) return false;
                return (bool)Invoke(new Func<bool>(delegate
                {
                    if (gen != generation) return false;
                    // A certificate trusted earlier in this session (e.g. before an
                    // authentication retry or reconnect) does not prompt again.
                    if (!string.IsNullOrEmpty(info.FingerprintSha256) &&
                        trustedTlsFingerprints.Contains(info.FingerprintSha256))
                    {
                        return true;
                    }
                    using (TlsTrustDialog dialog = new TlsTrustDialog(info))
                    {
                        bool accepted = dialog.ShowDialog(this) == DialogResult.OK;
                        if (accepted && !string.IsNullOrEmpty(info.FingerprintSha256))
                        {
                            trustedTlsFingerprints.Add(info.FingerprintSha256);
                        }
                        return accepted;
                    }
                }));
            }
            catch (Exception)
            {
                return false;
            }
        }

        private void ConnectWorker(int gen, RfbClientOptions options, Func<bool, string> promptProvider,
                                   Func<bool, VeNCryptCredentials> plainPromptProvider)
        {
            RfbClient latest = null;
            Exception failure = null;
            bool cancelled = false;
            int authFailures = 0;

            try
            {
                while (true)
                {
                    RfbClient c = new RfbClient(options);
                    lock (clientLock)
                    {
                        if (gen != generation)
                        {
                            cancelled = true;
                            c.Close();
                            break;
                        }
                        currentClient = c;
                    }
                    latest = c;

                    c.FrameUpdated += delegate(RfbClient sender) { OnClientFrame(gen, c); };
                    c.CursorUpdated += delegate(RfbClient sender, CursorImage image) { OnClientCursor(gen, c, image); };
                    c.ClipboardReceived += delegate(RfbClient sender, string text) { OnClientClipboard(gen, c, text); };
                    c.Bell += delegate(RfbClient sender) { OnClientBell(gen, c); };

                    try
                    {
                        c.Connect();
                        PostConnected(gen, c);
                        c.ReadLoop();
                        if (!c.IsClosing)
                        {
                            failure = new VncConnectException("The VNC server closed the connection.", true);
                        }
                        break;
                    }
                    catch (VeNCryptUnavailableException ex)
                    {
                        c.Close();
                        // The server offered VeNCrypt but none of its subtypes are usable.
                        // If it also offers classic RFB security, retry once without VeNCrypt.
                        // An explicitly pinned fingerprint means the caller requires TLS, so
                        // never silently downgrade in that case.
                        if (ex.FallbackAvailable && !options.DisableVeNCrypt &&
                            string.IsNullOrEmpty(options.TrustedTlsFingerprint))
                        {
                            options.DisableVeNCrypt = true;
                            continue;
                        }
                        failure = ex;
                        break;
                    }
                    catch (VncAuthenticationException ex)
                    {
                        c.Close();
                        if (authFailures < 5)
                        {
                            if (ex.Method == VncAuthMethod.PlainCredentials && plainPromptProvider != null)
                            {
                                authFailures++;
                                VeNCryptCredentials credentials;
                                try { credentials = plainPromptProvider(true); }
                                catch (Exception) { credentials = null; }
                                if (credentials == null)
                                {
                                    cancelled = true;
                                    break;
                                }
                                options.Username = credentials.Username ?? "";
                                options.Password = credentials.Password ?? "";
                                options.HasUsername = true;
                                options.HasPassword = true;
                                continue;
                            }
                            if (ex.Method == VncAuthMethod.VncPassword && promptProvider != null)
                            {
                                authFailures++;
                                string nextPassword;
                                try { nextPassword = promptProvider(true); }
                                catch (Exception) { nextPassword = null; }
                                if (nextPassword == null)
                                {
                                    cancelled = true;
                                    break;
                                }
                                options.Password = nextPassword;
                                options.HasPassword = true;
                                continue;
                            }
                        }
                        failure = ex;
                        break;
                    }
                    catch (OperationCanceledException)
                    {
                        c.Close();
                        cancelled = true;
                        break;
                    }
                    catch (Exception ex)
                    {
                        // Only the UI changes the generation (Disconnect, reconnect, or close).
                        // RfbClient.Connect also closes on any failure, so IsClosing alone cannot
                        // distinguish a user cancellation from a genuine connection error.
                        bool userCancelled = gen != generation;
                        c.Close();
                        if (userCancelled) cancelled = true;
                        else failure = ex;
                        break;
                    }
                }
            }
            catch (Exception ex)
            {
                failure = ex;
            }
            finally
            {
                if (latest != null)
                {
                    try { latest.Close(); } catch (Exception) { }
                }
                PostWorkerFinished(gen, failure, cancelled);
            }
        }

        private void DisconnectClicked()
        {
            StopReconnectWait();
            reconnectAttempt = 0;
            lastReconnectFailure = null;
            sessionEstablished = false;

            RfbClient old;
            lock (clientLock)
            {
                generation = generation + 1;
                old = currentClient;
                currentClient = null;
            }
            if (old != null)
            {
                try { old.Close(); } catch (Exception) { }
            }

            Interlocked.Exchange(ref frameQueued, 0);
            view.Client = null;
            ResetRemoteCursor();
            view.ClearFrame();
            ResetClipboardSync();
            StopTelemetry();
            view.SetOverlay("GoVNC", "Enter a host and port above, then click Connect.");
            statusLabel.Text = "Disconnected";
            infoLabel.Text = "";
            infoLabel.ForeColor = InfoLabelColor;
            SetConnectionUi(ConnectionState.Disconnected);

            if (fullScreen)
            {
                view.Focus();
                view.ShowToast("Disconnected", 2500);
            }
            else
            {
                hostBox.Focus();
                hostBox.SelectAll();
            }
        }

        private bool IsCurrent(int gen, RfbClient c)
        {
            lock (clientLock)
            {
                return gen == generation && ReferenceEquals(currentClient, c);
            }
        }

        private bool PostToUi(Action action)
        {
            if (IsDisposed || !IsHandleCreated) return false;
            try
            {
                BeginInvoke(action);
                return true;
            }
            catch (ObjectDisposedException) { return false; }
            catch (InvalidOperationException) { return false; }
        }

        private void PostConnected(int gen, RfbClient c)
        {
            ClientLog.Write("connected to " + connectedEndpoint);
            PostToUi(delegate
            {
                if (gen != generation || !IsCurrent(gen, c) || !c.IsConnected) return;

                StopReconnectWait();
                reconnectAttempt = 0;
                lastReconnectFailure = null;
                sessionEstablished = true;

                view.Client = c;
                view.SetOverlay("Connected", "Waiting for the first frame\u2026");
                string name = SanitizeDesktopName(c.DesktopName);
                statusLabel.Text = "Connected to " + connectedEndpoint + (name.Length > 0 ? "  \u2014  " + name : "");
                SetConnectionUi(ConnectionState.Connected);
                BeginTelemetry(c);
                UpdateInfoLabel(c);
                InitializeClipboardBaseline();
                view.Focus();
            });
        }

        private void PostWorkerFinished(int gen, Exception failure, bool cancelled)
        {
            PostToUi(delegate
            {
                if (gen != generation) return;

                RfbClient finished;
                lock (clientLock)
                {
                    if (gen != generation) return;
                    finished = currentClient;
                    currentClient = null;
                }
                if (finished != null)
                {
                    try { finished.Close(); } catch (Exception) { }
                }

                Interlocked.Exchange(ref frameQueued, 0);
                view.Client = null;
                ResetRemoteCursor();
                view.ClearFrame();
                ResetClipboardSync();
                StopTelemetry();
                infoLabel.Text = "";
                infoLabel.ForeColor = InfoLabelColor;

                if (failure != null && !cancelled && connectionState != ConnectionState.Disconnected &&
                    ShouldAutoReconnect(failure))
                {
                    ScheduleReconnect(failure);
                    return;
                }

                StopReconnectWait();
                reconnectAttempt = 0;
                lastReconnectFailure = null;
                sessionEstablished = false;
                SetConnectionUi(ConnectionState.Disconnected);

                if (failure == null || cancelled)
                {
                    statusLabel.Text = "Disconnected";
                    view.SetOverlay("GoVNC", "Enter a host and port above, then click Connect.");
                    ClientLog.Write("disconnected");
                }
                else
                {
                    string title = failure is VncAuthenticationException ? "Authentication failed" : "Connection failed";
                    string message = FormatError(failure);
                    ClientLog.Write("connection failed: " + failure.GetType().Name + ": " + message);
                    statusLabel.Text = title;
                    view.SetOverlay(title, message);
                    if (fullScreen) view.ShowToast(message, 5000);
                }

                if (fullScreen) view.Focus();
                else
                {
                    hostBox.Focus();
                    hostBox.SelectAll();
                }
            });
        }

        // ------------------------------------------------------------------
        // Automatic reconnect with exponential backoff
        // ------------------------------------------------------------------

        private static bool IsTransientFailure(Exception ex)
        {
            if (ex == null) return false;
            VncConnectException connect = ex as VncConnectException;
            if (connect != null) return connect.Transient;
            return ex is IOException || ex is SocketException;
        }

        private bool ShouldAutoReconnect(Exception failure)
        {
            return autoReconnectEnabled && sessionEstablished && sessionOptions != null && IsTransientFailure(failure);
        }

        private void ScheduleReconnect(Exception failure)
        {
            int index = reconnectAttempt;
            if (index < 0) index = 0;
            if (index >= ReconnectDelaysSeconds.Length) index = ReconnectDelaysSeconds.Length - 1;
            int delay = ReconnectDelaysSeconds[index];
            reconnectAttempt++;

            reconnectPending = true;
            lastReconnectFailure = failure;
            string reason = FormatError(failure);
            statusLabel.Text = "Reconnecting in " + delay.ToString(CultureInfo.InvariantCulture) + " s (attempt " +
                               reconnectAttempt.ToString(CultureInfo.InvariantCulture) + ") \u2014 retrying automatically";
            view.SetOverlay("Reconnecting...", "Attempt " + reconnectAttempt.ToString(CultureInfo.InvariantCulture) +
                            " in " + delay.ToString(CultureInfo.InvariantCulture) + " s  \u2014  " + reason);
            infoLabel.Text = "";
            infoLabel.ForeColor = InfoLabelColor;
            SetConnectionUi(ConnectionState.Reconnecting);

            reconnectTimer.Stop();
            reconnectTimer.Interval = delay * 1000;
            reconnectTimer.Start();
        }

        private void ReconnectTimer_Tick(object sender, EventArgs e)
        {
            reconnectTimer.Stop();
            if (!reconnectPending) return;
            if (!autoReconnectEnabled || sessionOptions == null)
            {
                CancelPendingReconnect();
                return;
            }
            reconnectPending = false;
            BeginConnectionAttempt(true);
        }

        private void StopReconnectWait()
        {
            reconnectTimer.Stop();
            reconnectPending = false;
        }

        private void CancelPendingReconnect()
        {
            if (!reconnectPending) return;
            reconnectTimer.Stop();
            reconnectPending = false;
            Exception failure = lastReconnectFailure;
            lastReconnectFailure = null;
            reconnectAttempt = 0;
            sessionEstablished = false;
            infoLabel.Text = "";
            infoLabel.ForeColor = InfoLabelColor;
            SetConnectionUi(ConnectionState.Disconnected);
            if (failure != null)
            {
                string message = FormatError(failure);
                statusLabel.Text = "Connection failed";
                view.SetOverlay("Connection failed", message);
            }
            else
            {
                statusLabel.Text = "Disconnected";
                view.SetOverlay("GoVNC", "Enter a host and port above, then click Connect.");
            }
            if (fullScreen) view.Focus();
            else
            {
                hostBox.Focus();
                hostBox.SelectAll();
            }
        }

        private void SetAutoReconnectEnabled(bool enabled)
        {
            autoReconnectEnabled = enabled;
            if (autoReconnectItem != null) autoReconnectItem.Checked = enabled;
            if (!enabled && reconnectPending)
            {
                CancelPendingReconnect();
            }
        }

        private void SetConnectionUi(ConnectionState state)
        {
            connectionState = state;
            bool busy = state != ConnectionState.Disconnected;
            hostBox.Enabled = !busy;
            portBox.Enabled = !busy;
            passwordBox.Enabled = !busy;
            connectButton.Enabled = !busy;
            disconnectButton.Enabled = busy;
            disconnectButton.Text = state == ConnectionState.Reconnecting ? "Cancel" : "Disconnect";
            viewModeButton.Enabled = state == ConnectionState.Connected;

            // Flat buttons keep their background colour when disabled, so dim them explicitly.
            connectButton.BackColor = busy ? Color.FromArgb(42, 70, 90) : Color.FromArgb(14, 99, 156);
            connectButton.ForeColor = busy ? Color.FromArgb(155, 168, 180) : Color.White;
            disconnectButton.BackColor = busy ? Color.FromArgb(72, 72, 82) : Color.FromArgb(43, 43, 48);
            disconnectButton.ForeColor = busy ? Color.White : Color.FromArgb(130, 134, 142);
            viewModeButton.BackColor = state == ConnectionState.Connected ? Color.FromArgb(60, 60, 66) : Color.FromArgb(43, 43, 48);
            viewModeButton.ForeColor = state == ConnectionState.Connected ? Color.White : Color.FromArgb(130, 134, 142);
            UpdateTitle();
        }

        private static string SanitizeDesktopName(string name)
        {
            if (string.IsNullOrEmpty(name)) return "";
            char[] chars = name.ToCharArray();
            for (int i = 0; i < chars.Length; i++)
            {
                if (chars[i] < 0x20 || chars[i] == 0x7F) chars[i] = ' ';
            }
            return new string(chars).Trim();
        }

        private static string FormatError(Exception ex)
        {
            if (ex == null) return "Unknown error.";
            if (ex is VncAuthenticationException)
            {
                // The overlay title already says "Authentication failed".
                const string prefix = "Authentication failed: ";
                string authMessage = ex.Message ?? "";
                if (authMessage.StartsWith(prefix, StringComparison.Ordinal)) return authMessage.Substring(prefix.Length);
                return authMessage;
            }
            IOException io = ex as IOException;
            if (io != null && io.InnerException is SocketException)
            {
                SocketException socket = (SocketException)io.InnerException;
                if (socket.SocketErrorCode == SocketError.TimedOut) return "Timed out waiting for the VNC server.";
                if (socket.SocketErrorCode == SocketError.ConnectionReset) return "Connection reset by the VNC server.";
            }
            string message = ex.Message;
            return string.IsNullOrEmpty(message) ? ex.GetType().Name : message;
        }

        // ------------------------------------------------------------------
        // Client events (network thread -> UI thread)
        // ------------------------------------------------------------------

        private void OnClientFrame(int gen, RfbClient c)
        {
            if (gen != generation) return;
            if (Interlocked.Exchange(ref frameQueued, 1) != 0) return;

            bool posted = PostToUi(delegate
            {
                Interlocked.Exchange(ref frameQueued, 0);
                if (gen != generation || !IsCurrent(gen, c)) return;
                view.UpdateFrame(c);
                UpdateInfoLabel(c);
            });
            if (!posted) Interlocked.Exchange(ref frameQueued, 0);
        }

        private void UpdateInfoLabel(RfbClient c)
        {
            if (c == null)
            {
                infoLabel.Text = "";
                infoLabel.ForeColor = InfoLabelColor;
                UpdateTitle();
                return;
            }
            string encoding = c.LastEncoding;
            string text = (viewOnlyMode ? "VIEW ONLY  \u00B7  " : "") +
                          c.Width.ToString(CultureInfo.InvariantCulture) + " \u00D7 " +
                          c.Height.ToString(CultureInfo.InvariantCulture) +
                          (encoding.Length > 0 ? "  \u00B7  " + encoding : "") +
                          (c.IsEncrypted ? "  \u00B7  TLS" : "");
            if (!string.IsNullOrEmpty(telemetryText)) text += "  \u00B7  " + telemetryText;
            if (infoLabel.Text != text) infoLabel.Text = text;
            infoLabel.ForeColor = viewOnlyMode ? ViewOnlyLabelColor : InfoLabelColor;
            UpdateTitle();
        }

        private void UpdateTitle()
        {
            string title;
            if (connectionState == ConnectionState.Connected && currentClient != null && currentClient.IsConnected)
            {
                title = "GoVNC \u2014 " + connectedEndpoint + " (" +
                        currentClient.Width.ToString(CultureInfo.InvariantCulture) + "\u00D7" +
                        currentClient.Height.ToString(CultureInfo.InvariantCulture) + ")";
            }
            else if (connectionState == ConnectionState.Connecting)
            {
                title = "GoVNC \u2014 connecting to " + connectedEndpoint + "\u2026";
            }
            else if (connectionState == ConnectionState.Reconnecting)
            {
                title = "GoVNC \u2014 reconnecting to " + connectedEndpoint + "\u2026";
            }
            else
            {
                title = "GoVNC";
            }
            if (viewOnlyMode) title += " [View only]";
            if (Text != title) Text = title;
        }

        // ------------------------------------------------------------------
        // Telemetry (fps and application data rate)
        // ------------------------------------------------------------------

        private void BeginTelemetry(RfbClient c)
        {
            telemetryTimer.Stop();
            telemetryClient = c;
            telemetryBytesAtSample = c.BytesRead;
            telemetryFramesAtSample = c.FrameUpdates;
            telemetrySampleTimestamp = Stopwatch.GetTimestamp();
            telemetryText = "";
            telemetryTimer.Start();
        }

        private void StopTelemetry()
        {
            telemetryTimer.Stop();
            telemetryClient = null;
            telemetryText = "";
        }

        private void TelemetryTimer_Tick(object sender, EventArgs e)
        {
            RfbClient c = currentClient;
            if (c == null || !c.IsConnected || !ReferenceEquals(c, telemetryClient) ||
                connectionState != ConnectionState.Connected)
            {
                return;
            }

            long now = Stopwatch.GetTimestamp();
            double elapsed = (now - telemetrySampleTimestamp) / (double)Stopwatch.Frequency;
            if (elapsed < 0.2) return;

            long bytes = c.BytesRead;
            long frames = c.FrameUpdates;
            long deltaBytes = bytes - telemetryBytesAtSample;
            long deltaFrames = frames - telemetryFramesAtSample;
            if (deltaBytes < 0) deltaBytes = 0;
            if (deltaFrames < 0) deltaFrames = 0;

            telemetryBytesAtSample = bytes;
            telemetryFramesAtSample = frames;
            telemetrySampleTimestamp = now;

            double fps = deltaFrames / elapsed;
            double kbps = deltaBytes / 1024.0 / elapsed;
            telemetryText = fps.ToString("0", CultureInfo.InvariantCulture) + " fps  \u00B7  " +
                            kbps.ToString("0", CultureInfo.InvariantCulture) + " KB/s";
            UpdateInfoLabel(c);
        }

        private void OnClientCursor(int gen, RfbClient c, CursorImage image)
        {
            if (gen != generation) return;
            PostToUi(delegate
            {
                if (gen != generation || !IsCurrent(gen, c) || !c.IsConnected) return;
                Cursor created = null;
                try
                {
                    created = CursorBuilder.Create(image);
                }
                catch (Exception)
                {
                    created = null;
                }

                if (created != null)
                {
                    Cursor previous = remoteCursor;
                    remoteCursor = created;
                    view.Cursor = created;
                    if (previous != null) previous.Dispose();
                }
                else
                {
                    view.Cursor = Cursors.Default;
                    if (remoteCursor != null)
                    {
                        remoteCursor.Dispose();
                        remoteCursor = null;
                    }
                }
            });
        }

        private void ResetRemoteCursor()
        {
            view.Cursor = Cursors.Default;
            if (remoteCursor != null)
            {
                remoteCursor.Dispose();
                remoteCursor = null;
            }
        }

        private void OnClientClipboard(int gen, RfbClient c, string text)
        {
            if (gen != generation) return;
            PostToUi(delegate
            {
                if (gen != generation || !IsCurrent(gen, c) || !c.IsConnected) return;
                if (!clipboardReceiveEnabled) return;
                if (string.IsNullOrEmpty(text)) return;
                string windowsText = NormalizeClipboardForWindows(text);
                if (windowsText.Length == 0) return;
                try
                {
                    Clipboard.SetText(windowsText);
                    // Remember the text we just placed locally so the poll timer does
                    // not bounce it straight back to the server as a "new" local copy.
                    lastSyncedClipboard = windowsText;
                    hasClipboardBaseline = true;
                }
                catch (Exception)
                {
                    // Another process may hold the clipboard open; clipboard sync is best-effort.
                }
            });
        }

        // ------------------------------------------------------------------
        // Clipboard sync (local -> remote)
        // ------------------------------------------------------------------

        private void InitializeClipboardBaseline()
        {
            string text;
            if (TryReadLocalClipboard(out text))
            {
                lastSyncedClipboard = NormalizeClipboardForWindows(text);
                hasClipboardBaseline = true;
            }
            else
            {
                ResetClipboardSync();
            }
        }

        private void ResetClipboardSync()
        {
            lastSyncedClipboard = null;
            hasClipboardBaseline = false;
        }

        private static bool TryReadLocalClipboard(out string text)
        {
            text = null;
            try
            {
                if (!Clipboard.ContainsText())
                {
                    text = "";
                    return true;
                }
                text = Clipboard.GetText();
                return text != null;
            }
            catch (Exception)
            {
                // The clipboard can be locked by another process for a few milliseconds.
                return false;
            }
        }

        private static string NormalizeClipboardForWindows(string text)
        {
            if (text == null) return "";
            return text.Replace("\r\n", "\n").Replace('\r', '\n').Replace("\n", "\r\n");
        }

        private static string NormalizeClipboardForWire(string text)
        {
            if (text == null) return "";
            return text.Replace("\r\n", "\n").Replace('\r', '\n');
        }

        private void ClipboardTimer_Tick(object sender, EventArgs e)
        {
            RfbClient c = currentClient;
            if (c == null || !c.IsConnected) return;
            if (!clipboardSendEnabled) return;

            string rawText;
            if (!TryReadLocalClipboard(out rawText)) return;
            string localText = NormalizeClipboardForWindows(rawText);

            if (!hasClipboardBaseline)
            {
                // First readable clipboard after connecting becomes the baseline so we do
                // not overwrite the remote clipboard just because the viewer connected.
                lastSyncedClipboard = localText;
                hasClipboardBaseline = true;
                return;
            }
            if (localText == lastSyncedClipboard) return;

            // An empty local clipboard is ignored instead of clearing the remote clipboard.
            if (localText.Length == 0)
            {
                lastSyncedClipboard = localText;
                return;
            }

            string wireText = NormalizeClipboardForWire(localText);
            if (Encoding.UTF8.GetByteCount(wireText) > RfbClient.MaxClipboardBytes)
            {
                lastSyncedClipboard = localText;
                view.ShowToast("Clipboard text is too large to send (1 MB limit).", 2500);
                return;
            }

            if (c.SendClientCutText(wireText))
            {
                lastSyncedClipboard = localText;
            }
        }

        private void SetClipboardSendEnabled(bool enabled)
        {
            clipboardSendEnabled = enabled;
            if (sendClipboardItem != null) sendClipboardItem.Checked = enabled;
            if (enabled)
            {
                // Whatever is currently on the local clipboard becomes the new baseline;
                // enabling automatic send must not immediately push stale clipboard text.
                InitializeClipboardBaseline();
            }
        }

        private void SetClipboardReceiveEnabled(bool enabled)
        {
            clipboardReceiveEnabled = enabled;
            if (receiveClipboardItem != null) receiveClipboardItem.Checked = enabled;
        }

        /// <summary>Explicitly sends the current local clipboard text (plain text, 1 MiB max).</summary>
        private void SendClipboardNow()
        {
            RfbClient c = currentClient;
            if (c == null || !c.IsConnected || connectionState != ConnectionState.Connected)
            {
                view.ShowToast("Not connected.", 2000);
                return;
            }

            string rawText;
            if (!TryReadLocalClipboard(out rawText))
            {
                view.ShowToast("The clipboard is busy; try again.", 2200);
                return;
            }
            string localText = NormalizeClipboardForWindows(rawText);
            if (localText.Length == 0)
            {
                view.ShowToast("The local clipboard has no text.", 2200);
                return;
            }
            string wireText = NormalizeClipboardForWire(localText);
            if (Encoding.UTF8.GetByteCount(wireText) > RfbClient.MaxClipboardBytes)
            {
                view.ShowToast("Clipboard text is too large to send (1 MB limit).", 2500);
                return;
            }

            if (c.SendClientCutText(wireText))
            {
                lastSyncedClipboard = localText;
                hasClipboardBaseline = true;
                view.ShowToast("Clipboard sent to remote.", 2000);
            }
            else
            {
                view.ShowToast("Could not send the clipboard.", 2200);
            }
        }

        private void OnClientBell(int gen, RfbClient c)
        {
            if (gen != generation) return;
            PostToUi(delegate
            {
                if (gen != generation || !IsCurrent(gen, c) || !c.IsConnected) return;
                try { System.Media.SystemSounds.Beep.Play(); }
                catch (Exception) { }
            });
        }

        // ------------------------------------------------------------------
        // Tools menu, view-only mode, screenshots and About
        // ------------------------------------------------------------------

        private void UpdateToolsMenuState()
        {
            bool connected = connectionState == ConnectionState.Connected &&
                             currentClient != null && currentClient.IsConnected;
            saveScreenshotItem.Enabled = connected && view.HasFrame;
            sendClipboardNowItem.Enabled = connected;
            sendClipboardItem.Checked = clipboardSendEnabled;
            receiveClipboardItem.Checked = clipboardReceiveEnabled;
            viewOnlyItem.Checked = viewOnlyMode;
            autoReconnectItem.Checked = autoReconnectEnabled;
            sendKeysItem.Enabled = connected;
        }

        private void SetViewOnlyMode(bool enabled)
        {
            viewOnlyMode = enabled;
            view.ViewOnly = enabled;
            if (viewOnlyItem != null) viewOnlyItem.Checked = enabled;
            RfbClient c = currentClient;
            if (connectionState == ConnectionState.Connected && c != null && c.IsConnected)
            {
                UpdateInfoLabel(c);
            }
            else
            {
                infoLabel.ForeColor = enabled ? ViewOnlyLabelColor : InfoLabelColor;
                UpdateTitle();
            }
        }

        private static string GetScreenshotDirectory()
        {
            string overrideDirectory = Environment.GetEnvironmentVariable("GOVNC_SCREENSHOT_DIR");
            if (!string.IsNullOrEmpty(overrideDirectory) && overrideDirectory.Trim().Length > 0)
            {
                return overrideDirectory.Trim();
            }
            string pictures = Environment.GetFolderPath(Environment.SpecialFolder.MyPictures);
            if (string.IsNullOrEmpty(pictures))
            {
                pictures = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
            }
            return Path.Combine(pictures, "GoVNC");
        }

        private static string SanitizeFileComponent(string text)
        {
            if (string.IsNullOrEmpty(text)) return "remote";
            StringBuilder builder = new StringBuilder(text.Length);
            for (int i = 0; i < text.Length; i++)
            {
                char c = text[i];
                if (char.IsLetterOrDigit(c) || c == '.' || c == '-') builder.Append(c);
                else builder.Append('_');
            }
            string result = builder.ToString().Trim('_', '.');
            if (result.Length == 0) result = "remote";
            if (result.Length > 48) result = result.Substring(0, 48);
            return result;
        }

        private void SaveScreenshot()
        {
            if (!view.HasFrame)
            {
                view.ShowToast("No remote frame to capture yet.", 2200);
                return;
            }
            try
            {
                string directory = GetScreenshotDirectory();
                Directory.CreateDirectory(directory);
                string hostPart = SanitizeFileComponent(sessionOptions != null ? sessionOptions.Host : "remote");
                string portPart = sessionOptions != null ? sessionOptions.Port.ToString(CultureInfo.InvariantCulture) : "0";
                string fileName = "GoVNC_" + hostPart + "_" + portPart + "_" +
                                  DateTime.Now.ToString("yyyyMMdd_HHmmss_fff", CultureInfo.InvariantCulture) + ".png";
                string path = Path.Combine(directory, fileName);
                string error;
                if (!view.TrySaveFrame(path, out error))
                {
                    view.ShowToast("Screenshot failed: " + error, 4000);
                    return;
                }
                view.ShowToast("Screenshot saved: " + fileName, 3000);
            }
            catch (Exception ex)
            {
                view.ShowToast("Screenshot failed: " + ex.Message, 4000);
            }
        }

        private void OpenScreenshotsFolder()
        {
            try
            {
                string directory = GetScreenshotDirectory();
                Directory.CreateDirectory(directory);
                Process.Start("explorer.exe", "\"" + directory + "\"");
            }
            catch (Exception ex)
            {
                view.ShowToast("Could not open screenshots folder: " + ex.Message, 3500);
            }
        }

        private void ShowAbout()
        {
            using (AboutDialog dialog = new AboutDialog())
            {
                dialog.ShowDialog(this);
            }
        }

        // ------------------------------------------------------------------
        // View and full-screen controls
        // ------------------------------------------------------------------

        private void ToggleViewMode()
        {
            view.FitMode = !view.FitMode;
            viewModeButton.Text = view.FitMode ? "View: Fit" : "View: 1:1";
            view.Focus();
        }

        private void ToggleFullScreen()
        {
            if (fullScreen) ExitFullScreen();
            else EnterFullScreen();
        }

        private void EnterFullScreen()
        {
            if (fullScreen) return;
            fullScreen = true;
            preFullScreenState = WindowState == FormWindowState.Maximized ? FormWindowState.Maximized : FormWindowState.Normal;
            preFullScreenBounds = WindowState == FormWindowState.Normal ? Bounds : RestoreBounds;
            // Target the monitor the window is currently on; stage the window inside that
            // monitor's work area before maximizing so borderless full screen fills it.
            preFullScreenScreen = Screen.FromRectangle(preFullScreenBounds);
            if (preFullScreenScreen == null) preFullScreenScreen = Screen.FromControl(this);
            Rectangle area = preFullScreenScreen.WorkingArea;

            WindowState = FormWindowState.Normal;
            Bounds = new Rectangle(area.Left + 20, area.Top + 20,
                                   Math.Max(300, area.Width - 40), Math.Max(200, area.Height - 40));
            FormBorderStyle = FormBorderStyle.None;
            WindowState = FormWindowState.Maximized;

            topBar.Visible = false;
            statusPanel.Visible = false;
            root.RowStyles[2].Height = 0f;
            fullScreenButton.Text = "Exit full screen (F11)";
            hideBarTimer.Stop();
            view.Focus();
            view.ShowToast("Full screen \u2014 move the mouse to the top edge or press F11 to exit", 4000);
        }

        private void ExitFullScreen()
        {
            if (!fullScreen) return;
            fullScreen = false;
            hideBarTimer.Stop();

            FormBorderStyle = FormBorderStyle.Sizable;
            WindowState = FormWindowState.Normal;
            Bounds = preFullScreenBounds;
            if (preFullScreenState == FormWindowState.Maximized)
            {
                WindowState = FormWindowState.Maximized;
            }

            topBar.Visible = true;
            statusPanel.Visible = true;
            root.RowStyles[2].Height = 27f;
            fullScreenButton.Text = "Full screen (F11)";
            view.Focus();
        }

        private void ShowFullScreenBar()
        {
            if (!fullScreen || topBar.Visible) return;
            topBar.Visible = true;
            hideBarTimer.Stop();
            hideBarTimer.Start();
        }

        private void HideBarTimer_Tick(object sender, EventArgs e)
        {
            if (!fullScreen || !topBar.Visible)
            {
                hideBarTimer.Stop();
                return;
            }
            Rectangle barOnScreen = topBar.RectangleToScreen(topBar.ClientRectangle);
            if (barOnScreen.Contains(Cursor.Position)) return;

            hideBarTimer.Stop();
            topBar.Visible = false;
            view.Focus();
        }
    }

    internal sealed class DarkMenuColorTable : ProfessionalColorTable
    {
        private static readonly Color Background = Color.FromArgb(43, 43, 48);
        private static readonly Color Border = Color.FromArgb(72, 72, 80);
        private static readonly Color Highlight = Color.FromArgb(14, 99, 156);

        public override Color ToolStripDropDownBackground { get { return Background; } }
        public override Color MenuBorder { get { return Border; } }
        public override Color MenuItemBorder { get { return Highlight; } }
        public override Color MenuItemSelected { get { return Highlight; } }
        public override Color MenuItemSelectedGradientBegin { get { return Highlight; } }
        public override Color MenuItemSelectedGradientEnd { get { return Highlight; } }
        public override Color ImageMarginGradientBegin { get { return Background; } }
        public override Color ImageMarginGradientMiddle { get { return Background; } }
        public override Color ImageMarginGradientEnd { get { return Background; } }
        public override Color SeparatorDark { get { return Border; } }
        public override Color SeparatorLight { get { return Background; } }
    }
}
