using System;
using System.Drawing;
using System.Windows.Forms;

namespace GoVnc
{
    internal sealed class AboutDialog : Form
    {
        private readonly Button okButton;
        private readonly Font titleFont;
        private readonly Font versionFont;
        private readonly Font taglineFont;
        private readonly Font bodyFont;
        private readonly Image iconImage;

        public AboutDialog()
        {
            Text = "About GoVNC";
            FormBorderStyle = FormBorderStyle.FixedDialog;
            MaximizeBox = false;
            MinimizeBox = false;
            ShowInTaskbar = false;
            StartPosition = FormStartPosition.CenterParent;
            BackColor = Color.FromArgb(37, 37, 38);
            ForeColor = Color.FromArgb(240, 240, 244);
            Font = new Font("Segoe UI", 9.5f);
            AutoScaleMode = AutoScaleMode.Dpi;

            const int width = 520;
            const int margin = 22;
            int contentWidth = width - margin * 2;

            titleFont = new Font("Segoe UI", 22f, FontStyle.Bold);
            versionFont = new Font("Segoe UI", 9.5f);
            taglineFont = new Font("Segoe UI", 10f, FontStyle.Regular);
            bodyFont = new Font("Segoe UI", 9.5f);

            try
            {
                using (Icon appIcon = Icon.ExtractAssociatedIcon(Application.ExecutablePath))
                {
                    if (appIcon != null) iconImage = appIcon.ToBitmap();
                }
            }
            catch (Exception) { iconImage = null; }

            if (iconImage != null)
            {
                PictureBox iconBox = new PictureBox();
                iconBox.SizeMode = PictureBoxSizeMode.Zoom;
                iconBox.Image = iconImage;
                iconBox.Bounds = new Rectangle(margin, 22, 64, 64);
                iconBox.BackColor = BackColor;
                Controls.Add(iconBox);
            }

            int textLeft = iconImage != null ? margin + 82 : margin;

            Label title = new Label();
            title.AutoSize = true;
            title.Text = "GoVNC";
            title.Font = titleFont;
            title.ForeColor = Color.FromArgb(79, 193, 255);
            title.BackColor = BackColor;
            title.Location = new Point(textLeft - 2, 18);
            Controls.Add(title);

            Label version = new Label();
            version.AutoSize = true;
            version.Text = "Version " + Program.VersionString;
            version.Font = versionFont;
            version.ForeColor = Color.FromArgb(165, 172, 184);
            version.BackColor = BackColor;
            version.Location = new Point(textLeft + 1, 64);
            Controls.Add(version);

            Label tagline = new Label();
            tagline.AutoSize = true;
            tagline.Text = "Portable, no-install VNC viewer";
            tagline.Font = taglineFont;
            tagline.ForeColor = Color.FromArgb(225, 229, 236);
            tagline.BackColor = BackColor;
            tagline.Location = new Point(textLeft + 1, 92);
            Controls.Add(tagline);

            int y = 132;
            Panel line = new Panel();
            line.Bounds = new Rectangle(margin, y, contentWidth, 1);
            line.BackColor = Color.FromArgb(72, 72, 80);
            Controls.Add(line);
            y += 16;

            string details =
                "Single EXE \u00B7 no installer \u00B7 no UAC elevation\r\n" +
                "RFB 3.3 / 3.7 / 3.8 \u00B7 ZRLE, Hextile, Raw, CopyRect, RRE\r\n" +
                "VNC Authentication and VeNCrypt TLS (X509Vnc, X509Plain, X509None)\r\n" +
                "Bidirectional clipboard, fit/1:1 view, full screen, screenshots\r\n" +
                "Runs on the built-in .NET Framework 4.8";
            Size detailsSize = TextRenderer.MeasureText(details, bodyFont, new Size(contentWidth, 0),
                TextFormatFlags.WordBreak | TextFormatFlags.NoPrefix);
            Label detailsLabel = new Label();
            detailsLabel.AutoSize = false;
            detailsLabel.UseMnemonic = false;
            detailsLabel.Text = details;
            detailsLabel.Font = bodyFont;
            detailsLabel.ForeColor = Color.FromArgb(205, 210, 220);
            detailsLabel.BackColor = BackColor;
            detailsLabel.Bounds = new Rectangle(margin, y, contentWidth, Math.Max(40, detailsSize.Height + 6));
            Controls.Add(detailsLabel);
            y += detailsLabel.Height + 14;

            okButton = new Button();
            okButton.Text = "OK";
            okButton.FlatStyle = FlatStyle.Flat;
            okButton.FlatAppearance.BorderSize = 0;
            okButton.FlatAppearance.MouseOverBackColor = Color.FromArgb(17, 119, 187);
            okButton.FlatAppearance.MouseDownBackColor = Color.FromArgb(12, 90, 145);
            okButton.BackColor = Color.FromArgb(14, 99, 156);
            okButton.ForeColor = Color.White;
            okButton.Font = new Font("Segoe UI", 9.25f);
            okButton.UseVisualStyleBackColor = false;
            okButton.Bounds = new Rectangle(width - margin - 92, y, 92, 32);
            okButton.DialogResult = DialogResult.OK;
            Controls.Add(okButton);

            AcceptButton = okButton;
            CancelButton = okButton;
            ClientSize = new Size(width, y + 32 + 16);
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
            okButton.Focus();
        }

        protected override void OnFormClosed(FormClosedEventArgs e)
        {
            if (iconImage != null) iconImage.Dispose();
            titleFont.Dispose();
            versionFont.Dispose();
            taglineFont.Dispose();
            bodyFont.Dispose();
            base.OnFormClosed(e);
        }
    }
}
