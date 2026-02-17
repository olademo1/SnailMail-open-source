const { app, BrowserWindow, shell, nativeTheme } = require("electron");
const { execFile } = require("node:child_process");
const path = require("node:path");
const fs = require("node:fs");

const HEALTH_URL = "http://127.0.0.1:4242/health";
const UI_URL = "http://127.0.0.1:4242/ui";
const SETUP_URL = "http://127.0.0.1:4242/setup";

function resolveAppIconPath() {
  const candidates = [
    path.join(__dirname, "..", "assets", "snailmail.icns"),
    path.join(__dirname, "..", "..", "assets", "snailmail-icon.png"),
    path.join(__dirname, "..", "..", "assets", "Snail Mail Icon.png"),
  ];
  return candidates.find((p) => fs.existsSync(p)) || null;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function checkHealth() {
  try {
    const r = await fetch(HEALTH_URL, { method: "GET" });
    return r.ok;
  } catch {
    return false;
  }
}

function kickstartBackend() {
  // Best-effort: ask launchd to start the local backend if it's stopped.
  // This works without admin permissions for a per-user LaunchAgent.
  const uid = process.getuid();
  const args = ["kickstart", "-k", `gui/${uid}/com.recruitmail.local`];
  execFile("/bin/launchctl", args, { timeout: 8000 }, () => {});
}

async function ensureBackendUp() {
  if (await checkHealth()) return true;
  kickstartBackend();
  for (let i = 0; i < 20; i++) {
    await sleep(300);
    if (await checkHealth()) return true;
  }
  return false;
}

function createWindow(startUrl) {
  nativeTheme.themeSource = "dark";
  const iconPath = resolveAppIconPath();

  const win = new BrowserWindow({
    width: 1200,
    height: 780,
    minWidth: 900,
    minHeight: 600,
    backgroundColor: "#0b1020",
    title: "Snail Mail",
    icon: iconPath || undefined,
    webPreferences: {
      contextIsolation: true,
    },
  });

  win.webContents.setWindowOpenHandler(({ url }) => {
    // Open external links in the real browser.
    if (!url.startsWith("http://127.0.0.1:4242/")) {
      shell.openExternal(url);
      return { action: "deny" };
    }
    return { action: "allow" };
  });

  win.loadURL(startUrl);
  return win;
}

app.whenReady().then(async () => {
  const iconPath = resolveAppIconPath();
  if (iconPath && app.dock && typeof app.dock.setIcon === "function") {
    try {
      app.dock.setIcon(iconPath);
    } catch {}
  }
  const ok = await ensureBackendUp();
  createWindow(ok ? UI_URL : SETUP_URL);
});

app.on("window-all-closed", () => {
  // Quit on macOS like most single-window apps.
  app.quit();
});
