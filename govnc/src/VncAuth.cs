using System;
using System.Security.Cryptography;
using System.Text;

namespace GoVnc
{
    /// <summary>
    /// Classic VNC authentication (RFB security type 2): 16-byte challenge
    /// encrypted with single DES, using the first eight password bytes with
    /// every byte's bits reversed as required by the VNC protocol.
    /// </summary>
    public static class VncAuth
    {
        public static byte[] CreateResponse(string password, byte[] challenge)
        {
            if (challenge == null || challenge.Length != 16) throw new ArgumentException("Challenge must be 16 bytes.", "challenge");

            byte[] key = new byte[8];
            if (!string.IsNullOrEmpty(password))
            {
                byte[] passwordBytes = Encoding.GetEncoding(28591).GetBytes(password);
                int count = Math.Min(8, passwordBytes.Length);
                Buffer.BlockCopy(passwordBytes, 0, key, 0, count);
            }

            for (int i = 0; i < key.Length; i++) key[i] = ReverseBits(key[i]);

            using (DESCryptoServiceProvider des = new DESCryptoServiceProvider())
            {
                des.Mode = CipherMode.ECB;
                des.Padding = PaddingMode.None;
                des.Key = key;
                des.IV = new byte[8];
                using (ICryptoTransform encryptor = des.CreateEncryptor())
                {
                    return encryptor.TransformFinalBlock(challenge, 0, challenge.Length);
                }
            }
        }

        internal static byte ReverseBits(byte value)
        {
            int x = value;
            int result = 0;
            for (int i = 0; i < 8; i++)
            {
                result = (result << 1) | (x & 1);
                x >>= 1;
            }
            return (byte)result;
        }
    }
}
