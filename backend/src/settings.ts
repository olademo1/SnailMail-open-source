import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export type Settings = {
  openai_api_key?: string;
  global_calendar_link?: string;
  voice_style?: "warm_professional" | "very_casual" | "short_executive";
  voice_notes?: string;
  shortcut_keys?: Record<string, string>;
};

function settingsPath() {
  const override = String(process.env.SNAILMAIL_SETTINGS_PATH ?? process.env.RECRUIT_MAIL_SETTINGS_PATH ?? "").trim();
  if (override) {
    const resolved = path.resolve(override);
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
    return resolved;
  }
  const dir = path.join(os.homedir(), "Library", "Application Support", "SnailMail");
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, "settings.json");
}

export function readSettings(): Settings {
  const p = settingsPath();
  if (!fs.existsSync(p)) return {};
  try {
    return JSON.parse(fs.readFileSync(p, "utf8")) as Settings;
  } catch {
    return {};
  }
}

export function writeSettings(next: Settings) {
  const p = settingsPath();
  fs.writeFileSync(p, JSON.stringify(next, null, 2), "utf8");
  try {
    fs.chmodSync(p, 0o600);
  } catch {}
  return p;
}
