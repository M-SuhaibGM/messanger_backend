import nodemailer from 'nodemailer';
import { env } from '../config/env';

const transporter = env.SMTP_HOST
  ? nodemailer.createTransport({
      host: env.SMTP_HOST,
      port: env.SMTP_PORT,
      secure: env.SMTP_PORT === 465,
      auth: env.SMTP_USER ? { user: env.SMTP_USER, pass: env.SMTP_PASS } : undefined,
    })
  : null;

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export async function sendPasswordResetEmail(to: string, name: string | null, link: string) {
  if (!transporter) {
    // Dev fallback so the flow can be tested without an SMTP account.
    console.log(`[mail] SMTP not configured. Password reset link for ${to}: ${link}`);
    return;
  }
  const minutes = env.RESET_TOKEN_TTL_MINUTES;
  await transporter.sendMail({
    from: env.MAIL_FROM ?? env.SMTP_USER,
    to,
    subject: 'Reset your Messenger password',
    text: `Hi ${name ?? 'there'},\n\nUse this link to choose a new password (valid for ${minutes} minutes):\n${link}\n\nIf you didn't ask for this, you can ignore this email.`,
    html: `<div style="font-family:Arial,sans-serif;max-width:480px;margin:auto">
      <h2>Reset your password</h2>
      <p>Hi ${escapeHtml(name ?? 'there')}, use the button below to choose a new password. The link is valid for ${minutes} minutes.</p>
      <p><a href="${link}" style="display:inline-block;background:#0866ff;color:#fff;padding:12px 24px;border-radius:24px;text-decoration:none;font-weight:bold">Reset password</a></p>
      <p style="color:#666;font-size:13px">If you didn't ask for this, you can safely ignore this email.</p></div>`,
  });
}
