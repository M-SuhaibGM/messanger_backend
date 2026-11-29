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

export async function sendInviteEmail(to: string, inviterName: string | null, link: string) {
  const who = inviterName ?? 'Someone';
  if (!transporter) {
    console.log(`[mail] SMTP not configured. Invite for ${to} from ${who}: ${link}`);
    return;
  }
  await transporter.sendMail({
    from: env.MAIL_FROM ?? env.SMTP_USER,
    to,
    subject: `${who} invited you to Messenger`,
    text: `${who} invited you to chat on Messenger.\n\nSign in (or create an account with this email) and accept the invite:\n${link}`,
    html: `<div style="font-family:Arial,sans-serif;max-width:480px;margin:auto">
      <h2>You're invited to Messenger</h2>
      <p><b>${escapeHtml(who)}</b> invited you to chat. Sign in, or create an account with this email address, then accept the invite.</p>
      <p><a href="${link}" style="display:inline-block;background:#0866ff;color:#fff;padding:12px 24px;border-radius:24px;text-decoration:none;font-weight:bold">Open Messenger</a></p>
      <p style="color:#666;font-size:13px">If you don't know this person, you can ignore this email.</p></div>`,
  });
}
