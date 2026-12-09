const { app, BrowserWindow, session, ipcMain, dialog, shell, webContents } = require("electron");
const path = require("path");
const fs = require("fs");

// Allow file:// URLs to load local images from any drive (e.g. D:\, C:\)
app.commandLine.appendSwitch("allow-file-access-from-files");
// Smooth scrolling, GPU rasterization, and zero-copy compositing for 60/120fps UI & pages
app.commandLine.appendSwitch("enable-smooth-scrolling");
app.commandLine.appendSwitch("enable-gpu-rasterization");
app.commandLine.appendSwitch("enable-zero-copy");

let blockedAdsCount = 0;
let adBlockerEnabled = true;
let adUpdateTimer = null;
const adBlockSessions = new WeakSet();

// Custom download location: D:\Downloads
function getDownloadsDirectory() {
  const customPath = "D:\\Downloads";
  try {
    if (!fs.existsSync(customPath)) {
      fs.mkdirSync(customPath, { recursive: true });
    }
    return customPath;
  } catch (err) {
    console.warn("Could not create/access D:\\Downloads, falling back to default:", err);
    return app.getPath("downloads");
  }
}

// Valid Chromium Match Patterns for ad and tracker blocking
const AD_DOMAINS = [
  "*://*.doubleclick.net/*",
  "*://*.googleadservices.com/*",
  "*://*.googlesyndication.com/*",
  "*://*.google-analytics.com/*",
  "*://*.adservice.google.com/*",
  "*://*.pagead2.googlesyndication.com/*",
  "*://creative.ak.fbcdn.net/*",
  "*://*.adbrite.com/*",
  "*://*.exponential.com/*",
  "*://*.quantserve.com/*",
  "*://*.scorecardresearch.com/*",
  "*://*.zedo.com/*",
  "*://*.taboola.com/*",
  "*://*.outbrain.com/*",
  "*://*.criteo.com/*",
  "*://*.criteo.net/*",
  "*://*.adroll.com/*",
  "*://*.popads.net/*",
  "*://*.adsterra.com/*",
  "*://*.propellerads.com/*",
  "*://*.adnxs.com/*",
  "*://*.rubiconproject.com/*",
  "*://*.pubmatic.com/*",
  "*://*.advertising.com/*"
];

function scheduleAdBlockedBroadcast(lastUrl) {
  if (adUpdateTimer) return;
  adUpdateTimer = setTimeout(() => {
    adUpdateTimer = null;
    BrowserWindow.getAllWindows().forEach((win) => {
      if (!win.isDestroyed()) {
        win.webContents.send("ad-blocked-update", {
          count: blockedAdsCount,
          url: lastUrl
        });
      }
    });
  }, 250);
}

function setupAdBlocker(targetSession) {
  const sess = targetSession || session.defaultSession;
  if (adBlockSessions.has(sess)) return;
  adBlockSessions.add(sess);

  const filter = { urls: AD_DOMAINS };

  sess.webRequest.onBeforeRequest(filter, (details, callback) => {
    if (adBlockerEnabled) {
      blockedAdsCount++;
      scheduleAdBlockedBroadcast(details.url);
      callback({ cancel: true });
    } else {
      callback({ cancel: false });
    }
  });
}

const attachedSessions = new WeakSet();

function attachDownloadManager(targetSession) {
  const sess = targetSession || session.defaultSession;
  if (attachedSessions.has(sess)) return;
  attachedSessions.add(sess);

  sess.on("will-download", (event, item) => {
    const downloadId = Date.now().toString() + Math.random().toString(36).substr(2, 4);
    const fileName = item.getFilename();
    const downloadsFolder = getDownloadsDirectory();

    const ext = path.extname(fileName);
    const baseName = path.basename(fileName, ext);
    let targetPath = path.join(downloadsFolder, fileName);
    let counter = 1;

    while (fs.existsSync(targetPath)) {
      targetPath = path.join(downloadsFolder, `${baseName} (${counter})${ext}`);
      counter++;
    }

    item.setSavePath(targetPath);

    function broadcast(channel, payload) {
      BrowserWindow.getAllWindows().forEach((win) => {
        if (!win.isDestroyed()) {
          win.webContents.send(channel, payload);
        }
      });
    }

    broadcast("download-started", {
      id: downloadId,
      fileName,
      totalBytes: item.getTotalBytes(),
      startTime: Date.now()
    });

    let lastProgressSent = 0;
    item.on("updated", (e, state) => {
      if (state === "progressing") {
        const now = Date.now();
        if (now - lastProgressSent >= 100) {
          lastProgressSent = now;
          broadcast("download-progress", {
            id: downloadId,
            receivedBytes: item.getReceivedBytes(),
            totalBytes: item.getTotalBytes()
          });
        }
      }
    });

    item.once("done", (e, state) => {
      broadcast("download-done", {
        id: downloadId,
        state,
        savePath: targetPath,
        fileName
      });
    });
  });
}

function createWindow() {
  const win = new BrowserWindow({
    width: 1360,
    height: 880,
    minWidth: 900,
    minHeight: 600,
    autoHideMenuBar: true,
    show: false,
    title: "MR.SKY Browser",
    icon: path.join(__dirname, "icon.ico"),
    backgroundColor: "#0b0d13",
    webPreferences: {
      nodeIntegration: true,
      contextIsolation: false,
      webviewTag: true
    }
  });

  win.loadFile("index.html");

  win.once("ready-to-show", () => {
    win.show();
    win.focus();
  });
}

app.whenReady().then(() => {
  setupAdBlocker(session.defaultSession);
  attachDownloadManager(session.defaultSession);
  createWindow();
});

app.on("web-contents-created", (event, contents) => {
  if (contents.session) {
    attachDownloadManager(contents.session);
    setupAdBlocker(contents.session);
  }
});

// IPC handlers for AdBlocker
ipcMain.on("toggle-adblocker", (event, enabled) => {
  adBlockerEnabled = enabled;
});

// IPC handlers for File Operations & Screenshots
ipcMain.handle("save-screenshot-dialog", async (event, { base64Data, defaultFilename }) => {
  const win = BrowserWindow.getFocusedWindow();
  const downloadsFolder = getDownloadsDirectory();
  const { canceled, filePath } = await dialog.showSaveDialog(win, {
    title: "Save Webpage Screenshot",
    defaultPath: path.join(downloadsFolder, defaultFilename || `screenshot-${Date.now()}.png`),
    filters: [{ name: "PNG Images", extensions: ["png"] }]
  });

  if (!canceled && filePath) {
    const buffer = Buffer.from(base64Data, "base64");
    fs.writeFileSync(filePath, buffer);
    return { success: true, filePath };
  }
  return { success: false };
});

ipcMain.on("open-path", (event, filePath) => {
  if (filePath && fs.existsSync(filePath)) {
    shell.openPath(filePath);
  }
});

ipcMain.on("show-item-in-folder", (event, filePath) => {
  if (filePath && fs.existsSync(filePath)) {
    shell.showItemInFolder(filePath);
  }
});

ipcMain.on("open-downloads-folder", () => {
  const folder = getDownloadsDirectory();
  shell.openPath(folder);
});

ipcMain.on("open-customize-sidebar", () => {
  BrowserWindow.getAllWindows().forEach((win) => {
    if (!win.isDestroyed()) {
      win.webContents.send("open-customize-sidebar");
    }
  });
});

// ── Picture-in-Picture (Floating Video) Cross-Frame Controller ──────────
async function inspectWebContentsVideos(wc) {
  if (!wc || wc.isDestroyed() || !wc.mainFrame) {
    return { pipFrame: null, best: null };
  }

  const frames = wc.mainFrame.framesInSubtree || [wc.mainFrame];
  let pipFrame = null;
  let best = null;
  let bestScore = -1;

  for (const frame of frames) {
    try {
      const info = await frame.executeJavaScript(`
        (() => {
          const hasPip = Boolean(document.pictureInPictureElement);
          const videos = Array.from(document.querySelectorAll("video")).map((v, index) => {
            const rect = v.getBoundingClientRect();
            const area = Math.max(0, rect.width) * Math.max(0, rect.height);
            const hasSource = Boolean(v.currentSrc || v.src || v.srcObject || v.querySelector("source"));
            return {
              index,
              playing: !v.paused && !v.ended && v.readyState >= 2,
              readyState: v.readyState,
              hasSource,
              area
            };
          }).filter(v => v.area > 400 || v.hasSource || v.readyState >= 1);
          return { hasPip, videos };
        })()
      `);

      if (info && info.hasPip) {
        pipFrame = frame;
        break;
      }

      if (info && Array.isArray(info.videos)) {
        for (const vid of info.videos) {
          const score =
            (vid.playing ? 100000000 : 0) +
            (vid.readyState >= 2 ? 1000000 : 0) +
            (vid.hasSource ? 10000 : 0) +
            vid.area;
          if (score > bestScore) {
            bestScore = score;
            best = { frame, ...vid };
          }
        }
      }
    } catch {
      // Cross-origin or detached frame that cannot execute script yet; skip safely
    }
  }

  return { pipFrame, best };
}

ipcMain.handle("toggle-pip", async (event, { webContentsId, action = "toggle" } = {}) => {
  try {
    const wc = webContentsId ? webContents.fromId(webContentsId) : null;
    if (!wc || wc.isDestroyed()) {
      return { success: false, reason: "no-webcontents" };
    }

    const { pipFrame, best } = await inspectWebContentsVideos(wc);

    if (pipFrame) {
      if (action === "inspect") {
        return { success: true, hasVideo: true, inPip: true };
      }
      await pipFrame.executeJavaScript(
        `document.pictureInPictureElement ? document.exitPictureInPicture() : Promise.resolve()`,
        true
      );
      return { success: true, action: "exited" };
    }

    if (action === "exit") {
      return { success: true, action: "none" };
    }

    if (!best) {
      return { success: false, hasVideo: false, reason: "no-video" };
    }

    if (action === "inspect") {
      return { success: true, hasVideo: true, inPip: false, playing: best.playing };
    }

    const res = await best.frame.executeJavaScript(`
      (async () => {
        const v = document.querySelectorAll("video")[${best.index}];
        if (!v) return { success: false, error: "Video element not found" };
        v.disablePictureInPicture = false;
        v.removeAttribute("disablepictureinpicture");
        if (!v.dataset.mrskyPipBound) {
          v.dataset.mrskyPipBound = "1";
          v.addEventListener("enterpictureinpicture", () => console.log("MRSKY_PIP_STATE:ENTER"));
          v.addEventListener("leavepictureinpicture", () => console.log("MRSKY_PIP_STATE:LEAVE"));
        }
        if (v.readyState === 0) {
          try { await v.play(); } catch (e) {}
        }
        await v.requestPictureInPicture();
        return { success: true, width: v.videoWidth || 0, height: v.videoHeight || 0 };
      })()
    `, true);

    if (res && res.success) {
      return { success: true, action: "entered", width: res.width, height: res.height };
    }
    return { success: false, reason: "failed", error: res?.error || "Could not start PiP" };
  } catch (err) {
    return { success: false, reason: "error", error: err.message };
  }
});

// ── Shortcuts Persistence (JSON file in userData) ─────────────────────────
const SHORTCUTS_CONFIG_PATH = path.join(app.getPath("userData"), "shortcuts-config.json");

ipcMain.handle("save-shortcuts", (event, shortcuts) => {
  try {
    fs.writeFileSync(SHORTCUTS_CONFIG_PATH, JSON.stringify(shortcuts, null, 2), "utf8");
    return { success: true };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

ipcMain.handle("get-shortcuts", () => {
  try {
    if (fs.existsSync(SHORTCUTS_CONFIG_PATH)) {
      const data = fs.readFileSync(SHORTCUTS_CONFIG_PATH, "utf8");
      return JSON.parse(data);
    }
    return null;
  } catch (err) {
    return null;
  }
});

// ── Wallpaper Config Persistence (JSON file in userData) ──────────────────
const WALLPAPER_CONFIG_PATH = path.join(app.getPath("userData"), "wallpaper-config.json");

ipcMain.handle("save-wallpaper-config", (event, config) => {
  try {
    fs.writeFileSync(WALLPAPER_CONFIG_PATH, JSON.stringify(config, null, 2), "utf8");
    BrowserWindow.getAllWindows().forEach((win) => {
      if (!win.isDestroyed()) {
        win.webContents.send("wallpaper-updated", config);
      }
    });
    return { success: true };
  } catch (err) {
    console.error("Failed to save wallpaper config:", err);
    return { success: false, error: err.message };
  }
});

ipcMain.handle("get-wallpaper-config", (event) => {
  try {
    if (fs.existsSync(WALLPAPER_CONFIG_PATH)) {
      const data = fs.readFileSync(WALLPAPER_CONFIG_PATH, "utf8");
      return JSON.parse(data);
    }
    return null;
  } catch (err) {
    console.error("Failed to read wallpaper config:", err);
    return null;
  }
});

ipcMain.handle("clear-wallpaper-config", (event) => {
  try {
    if (fs.existsSync(WALLPAPER_CONFIG_PATH)) {
      fs.unlinkSync(WALLPAPER_CONFIG_PATH);
    }
    BrowserWindow.getAllWindows().forEach((win) => {
      if (!win.isDestroyed()) {
        win.webContents.send("wallpaper-updated", null);
      }
    });
    return { success: true };
  } catch (err) {
    return { success: false };
  }
});

// ── Google Chrome Theme Reader & Importer ───────────────────────────────
function argbIntToHex(val) {
  if (typeof val !== "number") return null;
  const rgb = (val >>> 0) & 0xffffff;
  return "#" + rgb.toString(16).padStart(6, "0");
}

function findChromeThemeInfo() {
  const localAppData = process.env.LOCALAPPDATA;
  if (!localAppData) return { available: false };

  const userDataDir = path.join(localAppData, "Google", "Chrome", "User Data");
  if (!fs.existsSync(userDataDir)) return { available: false };

  const profiles = ["Default", "Profile 1", "Profile 2", "Profile 3"];
  for (const prof of profiles) {
    const profDir = path.join(userDataDir, prof);
    if (!fs.existsSync(profDir)) continue;

    const bgFile = path.join(profDir, "background.jpg");
    const prefFile = path.join(profDir, "Preferences");
    const hasLocalBg = fs.existsSync(bgFile);
    let remoteUrl = null;
    let title = hasLocalBg ? "Chrome Active Theme" : null;
    let subtitle = hasLocalBg ? "Imported from Google Chrome" : "";
    let accentColor = null;

    if (fs.existsSync(prefFile)) {
      try {
        const prefs = JSON.parse(fs.readFileSync(prefFile, "utf8"));
        const bgDict = prefs?.ntp?.custom_background_dict2;
        if (bgDict) {
          if (bgDict.background_url) remoteUrl = bgDict.background_url;
          if (!hasLocalBg && bgDict.attribution_line_1) {
            title = bgDict.attribution_line_1;
            subtitle = bgDict.attribution_line_2 || "Google Chrome Theme";
          }
        }
        const userColor = prefs?.browser?.theme?.user_color2;
        if (typeof userColor === "number") {
          accentColor = argbIntToHex(userColor);
        } else if (bgDict && typeof bgDict.background_main_color === "number") {
          accentColor = argbIntToHex(bgDict.background_main_color);
        }
      } catch {}
    }

    if (hasLocalBg || remoteUrl) {
      return {
        available: true,
        profile: prof,
        bgFilePath: hasLocalBg ? bgFile : null,
        previewUrl: hasLocalBg ? "file:///" + bgFile.replace(/\\/g, "/") : remoteUrl,
        remoteUrl,
        title: title || "Google Chrome Theme",
        subtitle,
        accentColor
      };
    }
  }

  return { available: false };
}

ipcMain.handle("get-chrome-theme", () => {
  try {
    return findChromeThemeInfo();
  } catch (err) {
    return { available: false, error: err.message };
  }
});

ipcMain.handle("import-chrome-theme", () => {
  try {
    const info = findChromeThemeInfo();
    if (!info.available) {
      return { success: false, error: "No Google Chrome theme found on this PC" };
    }

    let finalUrl = info.remoteUrl;
    if (info.bgFilePath && fs.existsSync(info.bgFilePath)) {
      const destPath = path.join(app.getPath("userData"), "chrome-imported-wallpaper.jpg");
      fs.copyFileSync(info.bgFilePath, destPath);
      finalUrl = "file:///" + destPath.replace(/\\/g, "/");
    }

    return {
      success: true,
      url: finalUrl,
      accentColor: info.accentColor,
      title: info.title
    };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit();
  }
});

app.on("activate", () => {
  if (BrowserWindow.getAllWindows().length === 0) {
    createWindow();
  }
});
