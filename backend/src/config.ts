import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import "dotenv/config";

const EnvSchema = z.object({
  PORT: z.coerce.number().int().min(1).max(65535).default(4242),
  BIND_HOST: z.string().default("127.0.0.1"),
  PUBLIC_BASE_URL: z.string().optional(),
  SYNC_INTERVAL_SECONDS: z.coerce.number().int().min(10).max(3600).default(60),
  OPENAI_API_KEY: z.string().optional(),
  GOOGLE_OAUTH_CLIENT_ID: z.string().optional(),
  GOOGLE_OAUTH_CLIENT_SECRET: z.string().optional(),
  APP_ACCESS_PASSWORD: z.string().optional(),
  APP_ACCESS_SESSION_HOURS: z.coerce.number().int().min(1).max(24 * 365).optional(),
  USE_SIMPLE_SETUP: z.string().optional(),
  HUMAN_FILTER_AI_ENABLED: z.string().optional(),
  HUMAN_FILTER_AI_MODEL: z.string().optional(),
  HUMAN_FILTER_AI_TIMEOUT_MS: z.string().optional(),
  HUMAN_FILTER_AI_CONFIDENCE_MIN: z.string().optional(),
  HUMAN_FILTER_AI_MAX_PER_SYNC: z.string().optional(),
});

export type Env = z.infer<typeof EnvSchema>;

export function loadEnv(): Env {
  const parsed = EnvSchema.safeParse(process.env);
  if (!parsed.success) {
    // Keep errors readable for non-technical use.
    const msg = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("\n");
    throw new Error(`Invalid .env configuration:\n${msg}`);
  }
  return parsed.data;
}

const AccountsFileSchema = z.array(
  z.object({
    id: z.string().min(1),
    provider: z.enum(["gmail", "zoho", "imap"]),
    email: z.string().email(),
    imap: z.object({
      host: z.string().min(1),
      port: z.number().int().min(1),
      secure: z.boolean(),
    }),
    smtp: z.object({
      host: z.string().min(1),
      port: z.number().int().min(1),
      secure: z.boolean(),
    }),
    auth: z.union([
      z.object({
        type: z.literal("password"),
        user: z.string().min(1),
        pass: z.string().min(1),
      }),
      z.object({
        type: z.literal("google_oauth"),
        user: z.string().min(1),
        client_id: z.string().min(1),
        client_secret: z.string().min(1),
      }),
      z.object({
        type: z.literal("google_oauth_managed"),
        user: z.string().min(1),
      }),
    ]),
  }),
);

export type AccountConfig = z.infer<typeof AccountsFileSchema>[number];

function ensureConfigDir() {
  const dir = path.join(os.homedir(), "Library", "Application Support", "SnailMail");
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function accountsConfigPath(): string {
  // Stored outside the project folder so iCloud/Documents permissions don't block you.
  return process.env.SNAILMAIL_ACCOUNTS_PATH ?? process.env.RECRUIT_MAIL_ACCOUNTS_PATH ?? path.join(ensureConfigDir(), "accounts.json");
}

export function loadAccountsConfig(): AccountConfig[] {
  const accountsPath = accountsConfigPath();
  if (!fs.existsSync(accountsPath)) {
    throw new Error(
      `Missing accounts config at:\n${accountsPath}\n\nOpen http://127.0.0.1:4242/setup to create it in your browser.`,
    );
  }
  const raw = fs.readFileSync(accountsPath, "utf8");
  const json = JSON.parse(raw) as unknown;
  const parsed = AccountsFileSchema.safeParse(json);
  if (!parsed.success) {
    const msg = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("\n");
    throw new Error(`Invalid accounts.json:\n${msg}\n\nFile path:\n${accountsPath}`);
  }
  return parsed.data;
}

export function saveAccountsConfig(accounts: AccountConfig[]) {
  const accountsPath = accountsConfigPath();
  const parsed = AccountsFileSchema.safeParse(accounts);
  if (!parsed.success) {
    const msg = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("\n");
    throw new Error(`Refusing to write invalid accounts config:\n${msg}`);
  }
  fs.writeFileSync(accountsPath, JSON.stringify(parsed.data, null, 2), "utf8");
  // Keep secrets local/private (best-effort).
  try {
    fs.chmodSync(accountsPath, 0o600);
  } catch {}
  return accountsPath;
}
