using System;
using System.Drawing;
using System.Globalization;
using System.Windows.Forms;

namespace GoVnc
{
    /// <summary>
    /// Shows an untrusted TLS certificate to the user. Trusting is deliberate:
    /// the default focused button is Cancel and Enter does not accept.
    /// </summary>
    internal sealed class TlsTrustDialog : Form
    {
        private readonly Button trustButton;
        private readonly Button cancelButton;

        public TlsTrustDialog(TlsCertificateInfo info)
        {
            if (info == null) throw new ArgumentNullException("info");

            Text = "GoVNC - Untrusted TLS certificate";
            FormBorderStyle = FormBorderStyle.FixedDialog;
            MaximizeBox = false;
            MinimizeBox = false;
            ShowInTaskbar = false;
            StartPosition = FormStartPosition.CenterParent;
            BackColor = Color.FromArgb(37, 37, 38);
            ForeColor = Color.FromArgb(240, 240, 244);
            Font = new Font("Segoe UI", 9.5f);
            AutoScaleMode = AutoScaleMode.Dpi;

            const int width = 640;
            const int margin = 22;
            int contentWidth = width - margin * 2;
            int y = 18;

            Label title = new Label();
            title.AutoSize = false;
            title.Text = "The server's TLS certificate is not trusted";
            title.Font = new Font("Segoe UI", 13f, FontStyle.Bold);
            title.ForeColor = Color.FromArgb(255, 209, 102);
            title.BackColor = BackColor;
            title.Bounds = new Rectangle(margin, y, contentWidth, 30);
            Controls.Add(title);
            y += 36;

            string warning = "Only continue if you trust this server. Compare the SHA-256 fingerprint below with the fingerprint on the server (or its administrator). An attacker on the network could otherwise impersonate it.";
            Size warningSize = TextRenderer.MeasureText(warning, Font, new Size(contentWidth, 0),
                TextFormatFlags.WordBreak | TextFormatFlags.NoPrefix);
            int warningHeight = Math.Max(20, warningSize.Height + 4);
            Label warningLabel = new Label();
            warningLabel.AutoSize = false;
            warningLabel.UseMnemonic = false;
            warningLabel.Text = warning;
            warningLabel.Bounds = new Rectangle(margin, y, contentWidth, warningHeight);
            warningLabel.ForeColor = Color.FromArgb(200, 205, 214);
            warningLabel.BackColor = BackColor;
            Controls.Add(warningLabel);
            y += warningHeight + 12;

            y = AddRow(y, margin, contentWidth, "Server", info.Host + ":" + info.Port.ToString(CultureInfo.InvariantCulture));
            y = AddRow(y, margin, contentWidth, "Subject", info.Subject);
            y = AddRow(y, margin, contentWidth, "Issuer", info.Issuer);
            y = AddRow(y, margin, contentWidth, "Valid", info.NotBefore + "  to  " + info.NotAfter + " (server clock)");
            y = AddRow(y, margin, contentWidth, "Problem", info.PolicyErrors);
            y += 6;

            Label fingerprintLabel = new Label();
            fingerprintLabel.AutoSize = true;
            fingerprintLabel.Text = "SHA-256 certificate fingerprint";
            fingerprintLabel.ForeColor = Color.FromArgb(190, 196, 206);
            fingerprintLabel.BackColor = BackColor;
            fingerprintLabel.Location = new Point(margin, y);
            Controls.Add(fingerprintLabel);
            y += 22;

            const int fingerprintHeight = 58;
            TextBox fingerprintBox = new TextBox();
            fingerprintBox.Multiline = true;
            fingerprintBox.ReadOnly = true;
            fingerprintBox.WordWrap = true;
            fingerprintBox.ScrollBars = ScrollBars.None;
            fingerprintBox.Font = new Font("Consolas", 10.5f);
            fingerprintBox.BackColor = Color.FromArgb(30, 30, 34);
            fingerprintBox.ForeColor = Color.FromArgb(160, 230, 255);
            fingerprintBox.BorderStyle = BorderStyle.FixedSingle;
            fingerprintBox.Text = info.FormattedFingerprint;
            fingerprintBox.Bounds = new Rectangle(margin, y, contentWidth, fingerprintHeight);
            Controls.Add(fingerprintBox);
            y += fingerprintHeight + 10;

            string noteText = "Trusted for this GoVNC session; reconnects and auth retries reuse this certificate.";
            Size noteSize = TextRenderer.MeasureText(noteText, Font, new Size(contentWidth, 0),
                TextFormatFlags.WordBreak | TextFormatFlags.NoPrefix);
            int noteHeight = Math.Max(20, noteSize.Height + 4);
            Label note = new Label();
            note.AutoSize = false;
            note.UseMnemonic = false;
            note.Text = noteText;
            note.ForeColor = Color.FromArgb(140, 146, 158);
            note.BackColor = BackColor;
            note.Bounds = new Rectangle(margin, y, contentWidth, noteHeight);
            Controls.Add(note);
            y += noteHeight + 10;

            const int buttonHeight = 32;

            trustButton = MakeButton("Trust and Connect", true);
            trustButton.Bounds = new Rectangle(width - margin - 168, y, 168, buttonHeight);
            trustButton.DialogResult = DialogResult.OK;

            cancelButton = MakeButton("Cancel", false);
            cancelButton.Bounds = new Rectangle(width - margin - 168 - 8 - 92, y, 92, buttonHeight);
            cancelButton.DialogResult = DialogResult.Cancel;

            Controls.Add(trustButton);
            Controls.Add(cancelButton);

            // Enter deliberately does not accept: trust requires an explicit click or Space on the button.
            CancelButton = cancelButton;
            ClientSize = new Size(width, y + buttonHeight + 18);
        }

        private int AddRow(int y, int margin, int contentWidth, string label, string value)
        {
            const int labelWidth = 76;
            Label name = new Label();
            name.AutoSize = false;
            name.Text = label;
            name.ForeColor = Color.FromArgb(150, 156, 168);
            name.BackColor = BackColor;
            name.Bounds = new Rectangle(margin, y, labelWidth, 22);
            Controls.Add(name);

            int valueWidth = contentWidth - labelWidth;
            Size size = TextRenderer.MeasureText(string.IsNullOrEmpty(value) ? "-" : value, Font, new Size(valueWidth, 0),
                TextFormatFlags.WordBreak | TextFormatFlags.NoPrefix);
            int height = Math.Max(22, size.Height + 4);
            Label val = new Label();
            val.AutoSize = false;
            val.UseMnemonic = false;
            val.Text = string.IsNullOrEmpty(value) ? "-" : value;
            val.ForeColor = Color.FromArgb(238, 238, 242);
            val.BackColor = BackColor;
            val.Bounds = new Rectangle(margin + labelWidth, y, valueWidth, height);
            Controls.Add(val);
            return y + height + 4;
        }

        private static Button MakeButton(string text, bool accent)
        {
            Button button = new Button();
            button.Text = text;
            button.FlatStyle = FlatStyle.Flat;
            button.FlatAppearance.BorderSize = 0;
            button.FlatAppearance.MouseOverBackColor = accent ? Color.FromArgb(17, 119, 187) : Color.FromArgb(80, 80, 88);
            button.FlatAppearance.MouseDownBackColor = accent ? Color.FromArgb(12, 90, 145) : Color.FromArgb(60, 60, 66);
            button.BackColor = accent ? Color.FromArgb(14, 99, 156) : Color.FromArgb(60, 60, 66);
            button.ForeColor = Color.White;
            button.Font = new Font("Segoe UI", 9.25f);
            button.UseVisualStyleBackColor = false;
            return button;
        }

        protected override void OnHandleCreated(EventArgs e)
        {
            base.OnHandleCreated(e);
            NativeMethods.EnableDarkTitleBar(this);
        }

        protected override void OnShown(EventArgs e)
        {
            base.OnShown(e);
            Activate();
            cancelButton.Focus();
        }
    }
}
