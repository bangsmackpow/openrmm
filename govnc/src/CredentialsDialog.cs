using System;
using System.Drawing;
using System.Globalization;
using System.Windows.Forms;

namespace GoVnc
{
    /// <summary>Username + password prompt for VeNCrypt TLS Plain / X509 Plain servers.</summary>
    internal sealed class CredentialsDialog : Form
    {
        private readonly TextBox usernameBox;
        private readonly TextBox passwordBox;
        private readonly Button okButton;
        private readonly Button cancelButton;

        public string Username { get { return usernameBox.Text; } }
        public string Password { get { return passwordBox.Text; } }

        public CredentialsDialog(string host, int port, bool retry, string initialUsername, string initialPassword)
        {
            string endpoint = host + ":" + port.ToString(CultureInfo.InvariantCulture);
            if (endpoint.Length > 64) endpoint = endpoint.Substring(0, 61) + "...";
            string message = retry
                ? "Authentication failed. Enter the username and password again for " + endpoint + ":"
                : "This server requires a username and password (VeNCrypt TLS Plain) for " + endpoint + ":";

            Text = retry ? "GoVNC - Authentication failed" : "GoVNC - VeNCrypt credentials";
            FormBorderStyle = FormBorderStyle.FixedDialog;
            MaximizeBox = false;
            MinimizeBox = false;
            ShowInTaskbar = false;
            StartPosition = FormStartPosition.CenterParent;
            BackColor = Color.FromArgb(37, 37, 38);
            ForeColor = Color.FromArgb(240, 240, 244);
            Font = new Font("Segoe UI", 9.5f);
            AutoScaleMode = AutoScaleMode.Dpi;

            const int width = 430;
            const int margin = 18;
            int contentWidth = width - margin * 2;

            Size messageSize = TextRenderer.MeasureText(message, Font, new Size(contentWidth, 0),
                TextFormatFlags.WordBreak | TextFormatFlags.NoPrefix);
            int messageHeight = Math.Max(20, messageSize.Height + 4);
            Label messageLabel = new Label();
            messageLabel.AutoSize = false;
            messageLabel.UseMnemonic = false;
            messageLabel.Text = message;
            messageLabel.Bounds = new Rectangle(margin, 16, contentWidth, messageHeight);
            messageLabel.ForeColor = ForeColor;
            messageLabel.BackColor = BackColor;
            Controls.Add(messageLabel);

            int y = 16 + messageHeight + 10;

            Label usernameLabel = new Label();
            usernameLabel.AutoSize = true;
            usernameLabel.Text = "Username";
            usernameLabel.ForeColor = Color.FromArgb(190, 196, 206);
            usernameLabel.BackColor = BackColor;
            usernameLabel.Location = new Point(margin, y);
            Controls.Add(usernameLabel);
            y += 20;

            usernameBox = MakeTextBox(contentWidth);
            usernameBox.Bounds = new Rectangle(margin, y, contentWidth, 28);
            usernameBox.Text = initialUsername ?? "";
            Controls.Add(usernameBox);
            y += 28 + 10;

            Label passwordLabel = new Label();
            passwordLabel.AutoSize = true;
            passwordLabel.Text = "Password";
            passwordLabel.ForeColor = Color.FromArgb(190, 196, 206);
            passwordLabel.BackColor = BackColor;
            passwordLabel.Location = new Point(margin, y);
            Controls.Add(passwordLabel);
            y += 20;

            passwordBox = MakeTextBox(contentWidth);
            passwordBox.Bounds = new Rectangle(margin, y, contentWidth, 28);
            passwordBox.UseSystemPasswordChar = true;
            passwordBox.Text = initialPassword ?? "";
            Controls.Add(passwordBox);
            y += 28 + 16;

            const int buttonWidth = 88;
            const int buttonHeight = 30;
            const int buttonGap = 8;

            okButton = MakeButton("OK", true);
            okButton.Bounds = new Rectangle(width - margin - buttonWidth * 2 - buttonGap, y, buttonWidth, buttonHeight);
            okButton.DialogResult = DialogResult.OK;

            cancelButton = MakeButton("Cancel", false);
            cancelButton.Bounds = new Rectangle(width - margin - buttonWidth, y, buttonWidth, buttonHeight);
            cancelButton.DialogResult = DialogResult.Cancel;

            Controls.Add(okButton);
            Controls.Add(cancelButton);

            AcceptButton = okButton;
            CancelButton = cancelButton;
            ClientSize = new Size(width, y + buttonHeight + 16);
        }

        private static TextBox MakeTextBox(int width)
        {
            TextBox box = new TextBox();
            box.Width = width;
            box.AutoSize = false;
            box.Height = 28;
            box.Font = new Font("Segoe UI", 10.5f);
            box.BackColor = Color.FromArgb(51, 51, 55);
            box.ForeColor = Color.White;
            box.BorderStyle = BorderStyle.FixedSingle;
            return box;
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
            if (usernameBox.Text.Length == 0)
            {
                usernameBox.Focus();
            }
            else
            {
                passwordBox.Focus();
                passwordBox.SelectAll();
            }
        }
    }
}
