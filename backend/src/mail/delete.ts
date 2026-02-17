import { ImapFlow } from "imapflow";
import type { AccountConfig } from "../config";
import { getGoogleAccessToken, makeGoogleOAuthClientForAuth } from "./googleOAuth";

export async function deleteMessageImap(input: {
  account: AccountConfig;
  mailbox: string;
  uid: number;
  redirectUri: string;
}) {
  const a = input.account;

  const auth =
    a.auth.type === "password"
      ? { user: a.auth.user, pass: a.auth.pass }
      : {
          user: a.auth.user,
          accessToken: await getGoogleAccessToken({
            accountId: a.id,
            oauth: makeGoogleOAuthClientForAuth({
              auth: a.auth,
              redirect_uri: input.redirectUri,
            }),
          }),
        };

  const client = new ImapFlow({
    host: a.imap.host,
    port: a.imap.port,
    secure: a.imap.secure,
    auth,
    logger: false,
  });

  await client.connect();
  const lock = await client.getMailboxLock(input.mailbox);
  try {
    // Most IMAP servers treat \Deleted + EXPUNGE as delete.
    // Use ImapFlow's built-in delete helper (it handles UIDPLUS when available).
    await client.messageDelete(String(input.uid), { uid: true });
  } finally {
    lock.release();
    await client.logout().catch(() => {});
  }
}
