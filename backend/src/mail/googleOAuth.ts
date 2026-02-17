import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { OAuth2Client } from "google-auth-library";

type StoredTokens = {
  refresh_token: string;
};

type TokenFile = Record<string, StoredTokens | undefined>;
type GoogleAuthConfig =
  | { type: "google_oauth"; user: string; client_id: string; client_secret: string }
  | { type: "google_oauth_managed"; user: string };

function tokenFilePath() {
  // Keep secrets/tokens out of the project folder (which might be in iCloud Documents).
  const dir = path.join(os.homedir(), "Library", "Application Support", "SnailMail");
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, "google_tokens.json");
}

function readTokenFile(): TokenFile {
  const p = tokenFilePath();
  if (!fs.existsSync(p)) return {};
  try {
    return JSON.parse(fs.readFileSync(p, "utf8")) as TokenFile;
  } catch {
    return {};
  }
}

function writeTokenFile(obj: TokenFile) {
  const p = tokenFilePath();
  fs.writeFileSync(p, JSON.stringify(obj, null, 2), "utf8");
  // Best-effort: keep token file private.
  try {
    fs.chmodSync(p, 0o600);
  } catch {}
}

export function makeGoogleOAuthClient(input: {
  client_id: string;
  client_secret: string;
  redirect_uri: string;
}): OAuth2Client {
  // google-auth-library does not expose google.auth.OAuth2 (that's the googleapis package).
  // Use OAuth2Client directly.
  return new OAuth2Client(input.client_id, input.client_secret, input.redirect_uri);
}

export function getGoogleOAuthAppConfig():
  | {
      client_id: string;
      client_secret: string;
    }
  | null {
  const client_id = String(process.env.GOOGLE_OAUTH_CLIENT_ID ?? "").trim();
  const client_secret = String(process.env.GOOGLE_OAUTH_CLIENT_SECRET ?? "").trim();
  if (!client_id || !client_secret) return null;
  return { client_id, client_secret };
}

export function requireGoogleOAuthAppConfig(): {
  client_id: string;
  client_secret: string;
} {
  const cfg = getGoogleOAuthAppConfig();
  if (!cfg) {
    throw new Error(
      "Google sign-in is not configured yet by app owner. Set GOOGLE_OAUTH_CLIENT_ID and GOOGLE_OAUTH_CLIENT_SECRET in .env.",
    );
  }
  return cfg;
}

export function getGoogleOAuthClientConfigForAuth(auth: GoogleAuthConfig): {
  client_id: string;
  client_secret: string;
} {
  if (auth.type === "google_oauth") return { client_id: auth.client_id, client_secret: auth.client_secret };
  return requireGoogleOAuthAppConfig();
}

export function makeGoogleOAuthClientForAuth(input: {
  auth: GoogleAuthConfig;
  redirect_uri: string;
}): OAuth2Client {
  const cfg = getGoogleOAuthClientConfigForAuth(input.auth);
  return makeGoogleOAuthClient({
    client_id: cfg.client_id,
    client_secret: cfg.client_secret,
    redirect_uri: input.redirect_uri,
  });
}

export function googleAuthUrl(params: {
  oauth: OAuth2Client;
  accountId: string;
  stateNonce: string;
}) {
  // Include profile scopes so callback can reliably identify account email.
  const scope = ["openid", "email", "profile", "https://mail.google.com/"];
  const state = `${params.accountId}:${params.stateNonce}`;
  return params.oauth.generateAuthUrl({
    access_type: "offline",
    prompt: "consent",
    scope,
    state,
  });
}

export function newStateNonce() {
  return crypto.randomBytes(16).toString("hex");
}

export function storeGoogleRefreshToken(input: {
  accountId: string;
  refresh_token: string;
}) {
  const all = readTokenFile();
  all[input.accountId] = { refresh_token: input.refresh_token };
  writeTokenFile(all);
}

export function hasGoogleRefreshToken(accountId: string) {
  const all = readTokenFile();
  return !!all[accountId]?.refresh_token;
}

export function getGoogleRefreshToken(accountId: string): string | undefined {
  const all = readTokenFile();
  return all[accountId]?.refresh_token;
}

export function deleteGoogleRefreshToken(accountId: string) {
  const all = readTokenFile();
  if (all[accountId]) {
    delete all[accountId];
    writeTokenFile(all);
  }
}

export async function getGoogleAccessToken(input: {
  accountId: string;
  oauth: OAuth2Client;
}): Promise<string> {
  const all = readTokenFile();
  const stored = all[input.accountId];
  if (!stored?.refresh_token) {
    throw new Error(
      `Google account ${input.accountId} is not connected yet. Start OAuth by opening /auth/google/start?account_id=${encodeURIComponent(
        input.accountId,
      )}`,
    );
  }
  input.oauth.setCredentials({ refresh_token: stored.refresh_token });
  const r = await input.oauth.getAccessToken();
  const token = r?.token ?? "";
  if (!token) throw new Error("Failed to obtain Google access token");
  return token;
}

function parseEmailFromIdToken(idToken: string | null | undefined): string | null {
  const raw = String(idToken ?? "").trim();
  if (!raw) return null;
  const parts = raw.split(".");
  if (parts.length < 2) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")) as { email?: unknown };
    const email = typeof payload.email === "string" ? payload.email.trim().toLowerCase() : "";
    return email && email.includes("@") ? email : null;
  } catch {
    return null;
  }
}

export async function fetchGoogleAccountEmail(input: {
  access_token?: string | null;
  id_token?: string | null;
}): Promise<string> {
  const fromIdToken = parseEmailFromIdToken(input.id_token);
  if (fromIdToken) return fromIdToken;

  const access = String(input.access_token ?? "").trim();
  if (!access) throw new Error("Google sign-in did not return enough profile information (missing access token)");

  const r = await fetch("https://www.googleapis.com/oauth2/v3/userinfo", {
    method: "GET",
    headers: { authorization: `Bearer ${access}` },
  });
  if (!r.ok) throw new Error(`Failed to fetch Google profile (${r.status})`);
  const data = (await r.json()) as { email?: unknown };
  const email = typeof data.email === "string" ? data.email.trim().toLowerCase() : "";
  if (!email || !email.includes("@")) {
    throw new Error("Google profile did not include a valid email address");
  }
  return email;
}
