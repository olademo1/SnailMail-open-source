import nodemailer from "nodemailer";
import type { AccountConfig } from "../config";
import { getGoogleRefreshToken, getGoogleOAuthClientConfigForAuth, makeGoogleOAuthClientForAuth } from "./googleOAuth";

export async function sendMailFromDraft(input: {
  account: AccountConfig;
  to: { address: string; name?: string }[];
  subject: string;
  body_text: string;
  attachments?: Array<{ filename: string; content: Buffer; contentType?: string }>;
  redirectUri: string;
}) {
  if (input.account.provider === "gmail") {
    if (input.account.auth.type === "password") {
      // Allow password auth for non-Workspace Gmail users if needed.
      const transporter = nodemailer.createTransport({
        host: input.account.smtp.host,
        port: input.account.smtp.port,
        secure: input.account.smtp.secure,
        auth: { user: input.account.auth.user, pass: input.account.auth.pass },
      });
      await transporter.sendMail({
        from: input.account.email,
        to: input.to.map((t) => (t.name ? `${t.name} <${t.address}>` : t.address)).join(", "),
        subject: input.subject,
        text: input.body_text,
        attachments: input.attachments,
      });
      return;
    }

    if (input.account.auth.type === "google_oauth" || input.account.auth.type === "google_oauth_managed") {
      const refresh = getGoogleRefreshToken(input.account.id);
      if (!refresh) throw new Error("Gmail is not connected (missing refresh token). Re-run Setup.");

      const oauth = makeGoogleOAuthClientForAuth({
        auth: input.account.auth,
        redirect_uri: input.redirectUri,
      });
      oauth.setCredentials({ refresh_token: refresh });
      const token = (await oauth.getAccessToken())?.token;
      if (!token) throw new Error("Failed to obtain Gmail access token for sending");
      const oauthCfg = getGoogleOAuthClientConfigForAuth(input.account.auth);

      const transporter = nodemailer.createTransport({
        service: "gmail",
        auth: {
          type: "OAuth2",
          user: input.account.email,
          clientId: oauthCfg.client_id,
          clientSecret: oauthCfg.client_secret,
          refreshToken: refresh,
          accessToken: token,
        },
      } as any);

      await transporter.sendMail({
        from: input.account.email,
        to: input.to.map((t) => (t.name ? `${t.name} <${t.address}>` : t.address)).join(", "),
        subject: input.subject,
        text: input.body_text,
        attachments: input.attachments,
      });
      return;
    }
  }

  if (input.account.provider === "zoho" || input.account.provider === "imap") {
    if (input.account.auth.type !== "password") throw new Error("Zoho/IMAP sending currently requires password auth");
    const transporter = nodemailer.createTransport({
      host: input.account.smtp.host,
      port: input.account.smtp.port,
      secure: input.account.smtp.secure,
      auth: { user: input.account.auth.user, pass: input.account.auth.pass },
    });
    await transporter.sendMail({
      from: input.account.email,
      to: input.to.map((t) => (t.name ? `${t.name} <${t.address}>` : t.address)).join(", "),
      subject: input.subject,
      text: input.body_text,
      attachments: input.attachments,
    });
    return;
  }

  throw new Error("Unsupported account/provider for sending");
}
