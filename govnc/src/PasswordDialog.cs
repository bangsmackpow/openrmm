using System;
using System.Drawing;
using System.Windows.Forms;

namespace GoVnc
{
    internal sealed class PasswordDialog : Form
    {
        private readonly TextBox passwordBox;
        private readonly Button okButton;
        private readonly Button cancelButton;

        public string Password
        {
            get { return passwordBox.Text; }
        }

        public PasswordDialog(string host, int port, bool retry)
        {
            string endpoint = host + ":" + port.ToString(System.Globalization.CultureInfo.InvariantCulture);
            if (endpoint.Length > 64) endpoint = endpoint.Substring(0, 61) + "...";
            string message = retry
                ? "Authentication failed. Enter the VNC password again for " + endpoint + ":"
                : "This server requires a VNC password for " + endpoint + ":";

            Text = retry ? "GoVNC - Authentication failed" : "GoVNC - VNC password";
            FormBorderStyle = FormBorderStyle.FixedDialog;
            MaximizeBox = false;
            MinimizeBox = false;
            ShowInTaskbar = false;
            StartPosition = FormStartPosition.CenterParent;
            BackColor = Color.FromArgb(37, 37, 38);
            ForeColor = Color.FromArgb(240, 240, 244);
            Font = new Font("Segoe UI", 9.5f);
            AutoScaleMode = AutoScaleMode.Dpi;

            const int width = 420;
            const int margin = 18;

            Size messageSize = TextRenderer.MeasureText(message, Font, new Size(width - margin * 2, 0), TextFormatFlags.WordBreak | TextFormatFlags.NoPrefix);
            int messageHeight = Math.Max(20, messageSize.Height + 4);
            Label messageLabel = new Label();
            messageLabel.AutoSize = false;
            messageLabel.UseMnemonic = false;
            messageLabel.Text = message;
            messageLabel.Bounds = new Rectangle(margin, 16, width - margin * 2, messageHeight);
            messageLabel.ForeColor = ForeColor;
            messageLabel.BackColor = BackColor;
            Controls.Add(messageLabel);

            int boxTop = 16 + messageHeight + 10;
            passwordBox = new TextBox();
            passwordBox.Bounds = new Rectangle(margin, boxTop, width - margin * 2, 28);
            passwordBox.AutoSize = false;
            passwordBox.Font = new Font("Segoe UI", 10.5f);
            passwordBox.UseSystemPasswordChar = true;
            passwordBox.BackColor = Color.FromArgb(51, 51, 55);
            passwordBox.ForeColor = Color.White;
            passwordBox.BorderStyle = BorderStyle.FixedSingle;
            Controls.Add(passwordBox);

            int buttonTop = boxTop + 28 + 16;
            const int buttonWidth = 88;
            const int buttonHeight = 30;
            const int buttonGap = 8;

            okButton = MakeButton("OK", true);
            okButton.Bounds = new Rectangle(width - margin - buttonWidth * 2 - buttonGap, buttonTop, buttonWidth, buttonHeight);
            okButton.DialogResult = DialogResult.OK;

            cancelButton = MakeButton("Cancel", false);
            cancelButton.Bounds = new Rectangle(width - margin - buttonWidth, buttonTop, buttonWidth, buttonHeight);
            cancelButton.DialogResult = DialogResult.Cancel;

            Controls.Add(okButton);
            Controls.Add(cancelButton);

            AcceptButton = okButton;
            CancelButton = cancelButton;
            ClientSize = new Size(width, buttonTop + buttonHeight + 16);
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
            button.TabStop = true;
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
            passwordBox.Focus();
            passwordBox.SelectAll();
        }
    }
}
