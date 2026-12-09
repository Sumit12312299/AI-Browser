const { app, BrowserWindow, session, ipcMain, dialog, shell, webContents, screen } = require("electron");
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

  win.on("closed", () => {
    closeActivePipSession({ notifyMain: false });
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
let pipWindow = null;
let activePipSession = null; // { webContentsId, frame, videoIndex, compact, syncTimer }

function getMainBrowserWindow() {
  return BrowserWindow.getAllWindows().find((w) => !w.isDestroyed() && w !== pipWindow) || null;
}

async function closeActivePipSession({ notifyMain = true } = {}) {
  const sessionInfo = activePipSession;
  activePipSession = null;

  if (sessionInfo && sessionInfo.syncTimer) {
    clearInterval(sessionInfo.syncTimer);
  }

  if (sessionInfo && sessionInfo.webContentsId) {
    try {
      const wc = webContents.fromId(sessionInfo.webContentsId);
      if (wc && !wc.isDestroyed()) {
        wc.setBackgroundThrottling(true);
        const frames = wc.mainFrame?.framesInSubtree || (wc.mainFrame ? [wc.mainFrame] : []);
        for (const fr of frames) {
          fr.executeJavaScript(`
            try {
              if (typeof window.__mrskyPipCleanup === 'function') window.__mrskyPipCleanup();
              if (document.pictureInPictureElement) document.exitPictureInPicture().catch(() => {});
            } catch (e) {}
          `).catch(() => {});
        }
      }
    } catch {}
  }

  const win = pipWindow;
  pipWindow = null;
  if (win && !win.isDestroyed()) {
    try { win.destroy(); } catch {}
  }

  if (notifyMain && sessionInfo) {
    const mainWin = getMainBrowserWindow();
    if (mainWin) {
      mainWin.webContents.send("pip-closed", { webContentsId: sessionInfo.webContentsId });
    }
  }
}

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
          const hasPip = Boolean(document.pictureInPictureElement || window.__mrskyPipVideo);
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

function buildFramePipInjectorScript(videoIndex) {
  return `
    (async () => {
      const v = document.querySelectorAll("video")[${videoIndex}];
      if (!v) return { success: false, error: "Video element not found" };

      if (typeof window.__mrskyPipCleanup === "function") {
        try { window.__mrskyPipCleanup(); } catch (e) {}
      }

      window.__mrskyPipVideo = v;
      v.disablePictureInPicture = false;
      v.removeAttribute("disablepictureinpicture");

      const findAndClickControl = (selectors) => {
        for (const sel of selectors) {
          const el = document.querySelector(sel);
          if (!el) continue;
          const disabled = el.disabled || el.getAttribute("aria-disabled") === "true";
          if (!disabled) {
            el.click();
            return true;
          }
        }
        return false;
      };

      const doPrev = () => {
        const clicked = findAndClickControl([
          "a.ytp-prev-button",
          "button.ytp-prev-button",
          "[aria-label*='Previous video' i]",
          "[aria-label*='Previous track' i]",
          "[aria-label*='Prev episode' i]",
          ".btn-prev",
          ".prev-episode",
          "a[rel='prev']"
        ]);
        if (!clicked) {
          if (v.currentTime > 3) {
            v.currentTime = 0;
          } else {
            return false;
          }
        }
        return true;
      };

      const doNext = () => {
        const clicked = findAndClickControl([
          "a.ytp-next-button",
          "button.ytp-next-button",
          "[aria-label*='Next video' i]",
          "[aria-label*='Next track' i]",
          "[aria-label*='Next episode' i]",
          ".btn-next",
          ".next-episode",
          "a[rel='next']"
        ]);
        return clicked;
      };

      window.__mrskyPipCmd = (cmd, value) => {
        const vid = window.__mrskyPipVideo || document.querySelectorAll("video")[${videoIndex}];
        if (!vid) return { ok: false };
        if (cmd === "togglePlay") {
          if (vid.paused) vid.play().catch(() => {});
          else vid.pause();
          return { ok: true };
        }
        if (cmd === "toggleMute") {
          vid.muted = !vid.muted;
          return { ok: true };
        }
        if (cmd === "seekBackward") {
          const step = Number(value) || 10;
          vid.currentTime = Math.max(0, vid.currentTime - step);
          return { ok: true };
        }
        if (cmd === "seekForward") {
          const step = Number(value) || 10;
          const maxT = isFinite(vid.duration) ? vid.duration : vid.currentTime + step;
          vid.currentTime = Math.min(maxT, vid.currentTime + step);
          return { ok: true };
        }
        if (cmd === "seekTo") {
          const target = Number(value);
          if (isFinite(target)) vid.currentTime = Math.max(0, target);
          return { ok: true };
        }
        if (cmd === "prev") return { ok: true, handledInFrame: doPrev() };
        if (cmd === "next") return { ok: true, handledInFrame: doNext() };
        return { ok: false };
      };

      if ("mediaSession" in navigator) {
        const trySetHandler = (act, fn) => {
          try { navigator.mediaSession.setActionHandler(act, fn); } catch (e) {}
        };
        trySetHandler("play", () => v.play().catch(() => {}));
        trySetHandler("pause", () => v.pause());
        trySetHandler("seekbackward", (d) => window.__mrskyPipCmd("seekBackward", d?.seekOffset || 10));
        trySetHandler("seekforward", (d) => window.__mrskyPipCmd("seekForward", d?.seekOffset || 10));
        trySetHandler("previoustrack", () => window.__mrskyPipCmd("prev"));
        trySetHandler("nexttrack", () => window.__mrskyPipCmd("next"));
      }

      if (v.readyState === 0) {
        try { await v.play(); } catch (e) {}
      }

      const cleanupFns = [];
      window.__mrskyPipCleanup = () => {
        window.__mrskyPipVideo = null;
        window.__mrskyPipOnSignal = null;
        cleanupFns.forEach((fn) => { try { fn(); } catch (e) {} });
      };

      // Try live WebRTC captureStream into MR.SKY's custom floating window
      try {
        const stream = typeof v.captureStream === "function"
          ? v.captureStream(30)
          : (typeof v.mozCaptureStream === "function" ? v.mozCaptureStream(30) : null);

        const videoTracks = stream ? stream.getVideoTracks() : [];
        if (stream && videoTracks.length > 0) {
          const pc = new RTCPeerConnection({ iceServers: [] });
          videoTracks.forEach((track) => pc.addTrack(track, stream));

          pc.onicecandidate = (ev) => {
            if (ev.candidate) {
              console.log("MRSKY_PIP_SIG:" + JSON.stringify({ ice: JSON.stringify(ev.candidate) }));
            }
          };

          window.__mrskyPipOnSignal = async (msg) => {
            try {
              if (msg.sdp) await pc.setRemoteDescription(JSON.parse(msg.sdp));
              else if (msg.ice) await pc.addIceCandidate(JSON.parse(msg.ice));
            } catch (e) {}
          };

          cleanupFns.push(() => {
            pc.close();
            videoTracks.forEach((t) => t.stop());
          });

          const offer = await pc.createOffer();
          await pc.setLocalDescription(offer);
          console.log("MRSKY_PIP_SIG:" + JSON.stringify({ sdp: JSON.stringify(offer) }));
          return { success: true, mode: "custom-stream", width: v.videoWidth || 0, height: v.videoHeight || 0 };
        }
      } catch (captureErr) {
        // Cross-origin video blocked captureStream; fall back cleanly to Native PiP + MR.SKY Remote Pill
      }

      if (!v.dataset.mrskyPipBound) {
        v.dataset.mrskyPipBound = "1";
        v.addEventListener("leavepictureinpicture", () => console.log("MRSKY_PIP_STATE:LEAVE"));
      }
      await v.requestPictureInPicture();
      return { success: true, mode: "native-fallback", width: v.videoWidth || 0, height: v.videoHeight || 0 };
    })()
  `;
}

function getPipWindowBounds({ width = 440, height = 258 } = {}) {
  const area = screen.getPrimaryDisplay().workArea;
  const margin = 18;
  return {
    width,
    height,
    x: Math.round(area.x + area.width - width - margin),
    y: Math.round(area.y + area.height - height - margin)
  };
}

function startPipStateSync(wc, frame, videoIndex) {
  if (!activePipSession) return;
  if (activePipSession.syncTimer) clearInterval(activePipSession.syncTimer);

  activePipSession.syncTimer = setInterval(async () => {
    if (!pipWindow || pipWindow.isDestroyed() || !activePipSession || !wc || wc.isDestroyed()) {
      return;
    }
    try {
      const state = await frame.executeJavaScript(`
        (() => {
          const vid = window.__mrskyPipVideo || document.querySelectorAll("video")[${videoIndex}];
          if (!vid) return null;
          return {
            paused: Boolean(vid.paused),
            muted: Boolean(vid.muted),
            currentTime: Number(vid.currentTime) || 0,
            duration: Number(vid.duration) || 0
          };
        })()
      `);
      if (state && pipWindow && !pipWindow.isDestroyed()) {
        pipWindow.webContents.send("pip-state", {
          ...state,
          compact: activePipSession.compact,
          title: wc.getTitle() || "MR.SKY Player"
        });
      }
    } catch {}
  }, 450);
}

ipcMain.handle("toggle-pip", async (event, { webContentsId, action = "toggle" } = {}) => {
  try {
    const wc = webContentsId ? webContents.fromId(webContentsId) : null;
    if (!wc || wc.isDestroyed()) {
      return { success: false, reason: "no-webcontents" };
    }

    const isSamePipTab = activePipSession && activePipSession.webContentsId === webContentsId;
    if (isSamePipTab || (pipWindow && !pipWindow.isDestroyed() && action === "exit")) {
      if (action === "inspect") {
        return { success: true, hasVideo: true, inPip: isSamePipTab };
      }
      await closeActivePipSession({ notifyMain: true });
      return { success: true, action: "exited" };
    }

    const { pipFrame, best } = await inspectWebContentsVideos(wc);

    if (pipFrame) {
      if (action === "inspect") {
        return { success: true, hasVideo: true, inPip: true };
      }
      await closeActivePipSession({ notifyMain: true });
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

    // Close any previous PiP window before opening a new one
    await closeActivePipSession({ notifyMain: false });

    const bounds = getPipWindowBounds({ width: 440, height: 260 });
    pipWindow = new BrowserWindow({
      ...bounds,
      minWidth: 340,
      minHeight: 88,
      frame: false,
      transparent: true,
      alwaysOnTop: true,
      resizable: true,
      minimizable: false,
      maximizable: false,
      skipTaskbar: true,
      hasShadow: true,
      webPreferences: {
        nodeIntegration: true,
        contextIsolation: false
      }
    });
    pipWindow.setAlwaysOnTop(true, "floating");
    pipWindow.on("closed", () => {
      if (activePipSession) {
        closeActivePipSession({ notifyMain: true });
      } else {
        pipWindow = null;
      }
    });

    await pipWindow.loadFile(path.join(__dirname, "pip.html"));

    wc.setBackgroundThrottling(false);
    activePipSession = {
      webContentsId,
      frame: best.frame,
      videoIndex: best.index,
      compact: false,
      syncTimer: null
    };

    const pageTitle = wc.getTitle() || "MR.SKY Player";
    pipWindow.webContents.send("pip-init", { title: pageTitle, compact: false });

    const res = await best.frame.executeJavaScript(buildFramePipInjectorScript(best.index), true);
    if (!res || !res.success) {
      await closeActivePipSession({ notifyMain: true });
      return { success: false, reason: "failed", error: res?.error || "Could not start PiP" };
    }

    if (res.mode === "native-fallback") {
      activePipSession.compact = true;
      const pillBounds = getPipWindowBounds({ width: 372, height: 96 });
      if (pipWindow && !pipWindow.isDestroyed()) {
        pipWindow.setBounds(pillBounds);
        pipWindow.webContents.send("pip-init", { title: pageTitle, compact: true });
      }
    } else if (res.width > 0 && res.height > 0 && pipWindow && !pipWindow.isDestroyed()) {
      const targetW = 440;
      const targetH = Math.max(210, Math.min(360, Math.round(targetW * (res.height / res.width))));
      pipWindow.setBounds(getPipWindowBounds({ width: targetW, height: targetH }));
    }

    startPipStateSync(wc, best.frame, best.index);
    return {
      success: true,
      action: "entered",
      mode: res.mode,
      width: res.width,
      height: res.height
    };
  } catch (err) {
    await closeActivePipSession({ notifyMain: true });
    return { success: false, reason: "error", error: err.message };
  }
});

ipcMain.on("pip-signal-from-tab", (event, payload) => {
  if (pipWindow && !pipWindow.isDestroyed() && payload) {
    pipWindow.webContents.send("pip-signal", payload);
  }
});

ipcMain.on("pip-signal-to-tab", (event, payload) => {
  if (!activePipSession || !activePipSession.frame || !payload) return;
  try {
    activePipSession.frame.executeJavaScript(
      `if (typeof window.__mrskyPipOnSignal === 'function') window.__mrskyPipOnSignal(${JSON.stringify(payload)});`
    ).catch(() => {});
  } catch {}
});

ipcMain.on("pip-window-command", async (event, { cmd, value } = {}) => {
  const sessionInfo = activePipSession;
  if (!sessionInfo) return;

  if (cmd === "close") {
    await closeActivePipSession({ notifyMain: true });
    return;
  }

  if (cmd === "backToTab") {
    const mainWin = getMainBrowserWindow();
    if (mainWin && !mainWin.isDestroyed()) {
      if (mainWin.isMinimized()) mainWin.restore();
      mainWin.show();
      mainWin.focus();
      mainWin.webContents.send("pip-back-to-tab", { webContentsId: sessionInfo.webContentsId });
    }
    await closeActivePipSession({ notifyMain: true });
    return;
  }

  try {
    const wc = webContents.fromId(sessionInfo.webContentsId);
    const result = await sessionInfo.frame.executeJavaScript(
      `typeof window.__mrskyPipCmd === 'function' ? window.__mrskyPipCmd(${JSON.stringify(cmd)}, ${JSON.stringify(value)}) : { ok: false }`
    );

    // If prev/next video controls live outside an iframe (in wc.mainFrame), trigger them there too!
    if ((cmd === "prev" || cmd === "next") && result && !result.handledInFrame && wc && !wc.isDestroyed() && wc.mainFrame) {
      const targetSelectors = cmd === "prev"
        ? ["a.ytp-prev-button", "button.ytp-prev-button", "[aria-label*='Prev' i]", ".prev-episode", ".btn-prev", "a[rel='prev']"]
        : ["a.ytp-next-button", "button.ytp-next-button", "[aria-label*='Next' i]", ".next-episode", ".btn-next", "a[rel='next']"];
      await wc.mainFrame.executeJavaScript(`
        (() => {
          const sels = ${JSON.stringify(targetSelectors)};
          for (const sel of sels) {
            const el = document.querySelector(sel);
            if (el && !el.disabled && el.getAttribute("aria-disabled") !== "true") {
              el.click();
              return true;
            }
          }
          ${cmd === "prev" ? "if (history.length > 1) history.back();" : ""}
          return false;
        })()
      `).catch(() => {});
    }
  } catch {}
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
