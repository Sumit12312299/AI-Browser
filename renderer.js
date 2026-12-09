const { ipcRenderer, clipboard } = require("electron");
const path = require("path");

let tabCount = 0;
let activeTabId = null;
let urlInput;
let tabsBar;
let webviewsContainer;
let reloadBtn;

// AdBlocker State
let isAdBlockerActive = true;
let totalBlockedAds = 0;

// Downloads State
let downloads = [];
let isDownloadsTrayOpen = false;
let downloadsUiRaf = null;

// Picture-in-Picture State
let pipTabId = null;
const tabsPlayingMedia = new Set();
let pipInspectTimer = null;

// Wallpaper Theme Cache
let lastAppliedWallpaperUrl = null;
let dimSaveTimer = null;
let dimPreviewRaf = null;
let pendingDimVal = null;

function getActiveWebview() {
  return activeTabId ? document.getElementById(activeTabId) : null;
}

function getHomepagePath() {
  return `file://${path.join(__dirname, "homepage.html")}`;
}

function getHistoryPath() {
  return `file://${path.join(__dirname, "history.html")}`;
}

// ══════════════════════════════════════════════════════════════════
// 🔍 NAVIGATION CONTROLS
// ══════════════════════════════════════════════════════════════════
function go() {
  const activeWv = getActiveWebview();
  if (!activeWv) return;

  let url = urlInput.value.trim();
  if (!url) return;

  if (!url.startsWith("http://") && !url.startsWith("https://") && !url.startsWith("file://")) {
    if (/^[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}(\/.*)?$/.test(url)) {
      url = "https://" + url;
    } else {
      url = "https://www.google.com/search?q=" + encodeURIComponent(url);
    }
  }

  activeWv.loadURL(url);
}

function back() {
  const wv = getActiveWebview();
  if (wv && wv.canGoBack()) wv.goBack();
}

function forward() {
  const wv = getActiveWebview();
  if (wv && wv.canGoForward()) wv.goForward();
}

function reload() {
  const wv = getActiveWebview();
  if (!wv) return;

  if (typeof wv.isLoading === "function" && wv.isLoading()) {
    wv.stop();
  } else {
    wv.reload();
  }
}

function home() {
  const wv = getActiveWebview();
  if (wv) wv.loadURL(getHomepagePath());
}

function showHistory() {
  const wv = getActiveWebview();
  if (wv) wv.loadURL(getHistoryPath());
}

// ══════════════════════════════════════════════════════════════════
// 📸 USEFUL TOOL 1: SCREENSHOT TOOL
// ══════════════════════════════════════════════════════════════════
async function takePageScreenshot() {
  const wv = getActiveWebview();
  if (!wv) return;

  try {
    const image = await wv.capturePage();
    if (image.isEmpty()) {
      showToast("Could not capture screenshot", "error");
      return;
    }

    clipboard.writeImage(image);

    const base64Data = image.toPNG().toString("base64");
    const activeTitle = (document.getElementById("btn-" + activeTabId)?.querySelector(".tab-title")?.innerText || "page")
      .toLowerCase().replace(/[^a-z0-9]/g, "-").slice(0, 20);

    const defaultFilename = `screenshot-${activeTitle}-${Date.now()}.png`;

    showToast("📸 Screenshot copied to clipboard!", "success", [
      {
        label: "Save PNG",
        action: async () => {
          const res = await ipcRenderer.invoke("save-screenshot-dialog", { base64Data, defaultFilename });
          if (res.success) {
            showToast("Saved screenshot successfully!", "success");
          }
        }
      }
    ]);
  } catch (err) {
    console.error("Screenshot capture failed:", err);
    showToast("Failed to capture screenshot", "error");
  }
}

// ══════════════════════════════════════════════════════════════════
// 🛠️ USEFUL TOOL 2: DEVELOPER TOOLS (F12)
// ══════════════════════════════════════════════════════════════════
function toggleDevTools() {
  const wv = getActiveWebview();
  if (!wv) return;

  if (typeof wv.isDevToolsOpened === "function" && wv.isDevToolsOpened()) {
    wv.closeDevTools();
  } else if (typeof wv.openDevTools === "function") {
    wv.openDevTools();
  }
}

// ══════════════════════════════════════════════════════════════════
// 📺 PICTURE-IN-PICTURE (FLOATING VIDEO)
// ══════════════════════════════════════════════════════════════════
function refreshPipUI(hasVideoOverride) {
  const pipBtn = document.getElementById("pip-btn");
  if (pipBtn) {
    pipBtn.classList.toggle("pip-active", Boolean(pipTabId));
    const hasPlaying = activeTabId ? tabsPlayingMedia.has(activeTabId) : false;
    const hasVideo = typeof hasVideoOverride === "boolean" ? (hasVideoOverride || hasPlaying) : hasPlaying;
    pipBtn.classList.toggle("has-video", hasVideo);
    pipBtn.title = pipTabId
      ? "Exit Picture-in-Picture (Alt+P)"
      : "Picture-in-Picture / Floating Video (Alt+P)";
  }

  document.querySelectorAll(".vertical-tab").forEach((btn) => {
    btn.classList.toggle("in-pip", btn.id === `btn-${pipTabId}`);
  });

  document.querySelectorAll("#webviews webview").forEach((wv) => {
    wv.classList.toggle("pip-keepalive", wv.id === pipTabId);
  });
}

function setupPipSync() {
  ipcRenderer.on("pip-closed", () => {
    pipTabId = null;
    refreshPipUI();
    inspectTabVideoState(activeTabId);
  });

  ipcRenderer.on("pip-back-to-tab", (event, { webContentsId } = {}) => {
    if (pipTabId && document.getElementById(pipTabId)) {
      switchTab(pipTabId);
      return;
    }
    if (webContentsId) {
      const targetWv = Array.from(document.querySelectorAll("#webviews webview")).find(
        (wv) => typeof wv.getWebContentsId === "function" && wv.getWebContentsId() === webContentsId
      );
      if (targetWv) switchTab(targetWv.id);
    }
  });
}

function inspectTabVideoState(tabId) {
  if (!tabId || tabId !== activeTabId) return;
  clearTimeout(pipInspectTimer);
  pipInspectTimer = setTimeout(async () => {
    if (tabId !== activeTabId) return;
    const wv = document.getElementById(tabId);
    if (!wv || typeof wv.getWebContentsId !== "function") return;
    try {
      const wcId = wv.getWebContentsId();
      const res = await ipcRenderer.invoke("toggle-pip", { webContentsId: wcId, action: "inspect" });
      if (tabId === activeTabId) {
        refreshPipUI(Boolean(res && res.hasVideo));
      }
    } catch { }
  }, 80);
}

async function togglePictureInPicture() {
  const activeWv = getActiveWebview();
  if (!activeWv) return;

  // 1. If a tab currently has PiP open: exit it (or switch if active tab has playing video)
  if (pipTabId) {
    const pipWv = document.getElementById(pipTabId);
    if (pipTabId !== activeTabId && typeof activeWv.getWebContentsId === "function") {
      try {
        const inspectActive = await ipcRenderer.invoke("toggle-pip", {
          webContentsId: activeWv.getWebContentsId(),
          action: "inspect"
        });
        if (inspectActive && inspectActive.playing) {
          if (pipWv && typeof pipWv.getWebContentsId === "function") {
            await ipcRenderer.invoke("toggle-pip", { webContentsId: pipWv.getWebContentsId(), action: "exit" });
          }
          const enterRes = await ipcRenderer.invoke("toggle-pip", {
            webContentsId: activeWv.getWebContentsId(),
            action: "toggle"
          });
          if (enterRes && enterRes.success && enterRes.action === "entered") {
            pipTabId = activeTabId;
            refreshPipUI(true);
            showToast("Switched Floating Video to current tab", "success");
            return;
          }
        }
      } catch { }
    }

    if (pipWv && typeof pipWv.getWebContentsId === "function") {
      await ipcRenderer.invoke("toggle-pip", { webContentsId: pipWv.getWebContentsId(), action: "exit" });
    }
    pipTabId = null;
    refreshPipUI();
    inspectTabVideoState(activeTabId);
    showToast("Picture-in-Picture closed", "info");
    return;
  }

  // 2. Try entering PiP on the active tab
  try {
    const wcId = typeof activeWv.getWebContentsId === "function" ? activeWv.getWebContentsId() : null;
    if (wcId) {
      const res = await ipcRenderer.invoke("toggle-pip", { webContentsId: wcId, action: "toggle" });
      if (res && res.success) {
        if (res.action === "entered") {
          pipTabId = activeTabId;
          refreshPipUI(true);
          showToast("Floating video started (Picture-in-Picture)", "success");
        } else if (res.action === "exited") {
          pipTabId = null;
          refreshPipUI();
        }
        return;
      }

      // 3. No video on active tab -> check background tabs with playing media or videos
      if (res && res.reason === "no-video") {
        const allWebviews = Array.from(document.querySelectorAll("#webviews webview"));
        for (const wv of allWebviews) {
          if (wv.id === activeTabId || typeof wv.getWebContentsId !== "function") continue;
          const bgRes = await ipcRenderer.invoke("toggle-pip", {
            webContentsId: wv.getWebContentsId(),
            action: "inspect"
          });
          if (bgRes && bgRes.hasVideo) {
            const enterBg = await ipcRenderer.invoke("toggle-pip", {
              webContentsId: wv.getWebContentsId(),
              action: "toggle"
            });
            if (enterBg && enterBg.success && enterBg.action === "entered") {
              pipTabId = wv.id;
              refreshPipUI();
              const title = document.getElementById("btn-" + wv.id)?.title || "background tab";
              showToast(`Floating video from: ${title}`, "success");
              return;
            }
          }
        }
        showToast("Play a video first to use Picture-in-Picture", "info");
        return;
      }

      showToast(res?.error || "Could not start Picture-in-Picture", "error");
    }
  } catch (err) {
    console.error("PiP error:", err);
    showToast("Could not start Picture-in-Picture", "error");
  }
}

// ══════════════════════════════════════════════════════════════════
// ⬇️ USEFUL TOOL 3: DOWNLOAD MANAGER TRAY
// ══════════════════════════════════════════════════════════════════
function toggleDownloadsTray() {
  isDownloadsTrayOpen = !isDownloadsTrayOpen;
  const tray = document.getElementById("downloads-tray");
  if (tray) {
    tray.classList.toggle("open", isDownloadsTrayOpen);
  }
  if (isDownloadsTrayOpen) {
    renderDownloadsListNow();
  }
}

function setupDownloadsListener() {
  ipcRenderer.on("download-started", (event, item) => {
    downloads.unshift({
      id: item.id,
      fileName: item.fileName,
      totalBytes: item.totalBytes,
      receivedBytes: 0,
      state: "progressing",
      startTime: item.startTime
    });
    updateDownloadsUI();
    showToast(`⬇ Download started: ${item.fileName}`, "info");
  });

  ipcRenderer.on("download-progress", (event, data) => {
    const item = downloads.find(d => d.id === data.id);
    if (item) {
      item.receivedBytes = data.receivedBytes;
      item.totalBytes = data.totalBytes || item.totalBytes;
      updateDownloadsUI();
    }
  });

  ipcRenderer.on("download-done", (event, data) => {
    const item = downloads.find(d => d.id === data.id);
    if (item) {
      item.state = data.state;
      item.savePath = data.savePath;
      updateDownloadsUI();

      if (data.state === "completed") {
        showToast(`✅ Downloaded: ${data.fileName}`, "success", [
          {
            label: "Open File",
            action: () => ipcRenderer.send("open-path", data.savePath)
          },
          {
            label: "Folder",
            action: () => ipcRenderer.send("show-item-in-folder", data.savePath)
          }
        ]);
      } else {
        showToast(`❌ Download ${data.state}: ${data.fileName}`, "error");
      }
    }
  });
}

function updateDownloadsUI() {
  if (downloadsUiRaf) return;
  downloadsUiRaf = requestAnimationFrame(() => {
    downloadsUiRaf = null;
    const badge = document.getElementById("download-badge");
    const activeCount = downloads.filter(d => d.state === "progressing").length;
    if (badge) {
      if (activeCount > 0) {
        badge.style.display = "inline-flex";
        badge.innerText = activeCount;
      } else {
        badge.style.display = "none";
      }
    }

    if (isDownloadsTrayOpen) {
      renderDownloadsListNow();
    }
  });
}

function renderDownloadsListNow() {
  const list = document.getElementById("downloads-list");
  if (!list) return;

  if (downloads.length === 0) {
    list.innerHTML = `<div class="empty-downloads">No recent downloads</div>`;
    return;
  }

  list.innerHTML = downloads.map(item => {
    const pct = item.totalBytes > 0 ? Math.round((item.receivedBytes / item.totalBytes) * 100) : 0;
    const sizeStr = item.totalBytes > 0
      ? `${formatBytes(item.receivedBytes)} / ${formatBytes(item.totalBytes)}`
      : formatBytes(item.receivedBytes);

    let statusText = `${pct}% • ${sizeStr}`;
    if (item.state === "completed") statusText = `Completed • ${formatBytes(item.receivedBytes || item.totalBytes)}`;
    if (item.state === "interrupted" || item.state === "cancelled") statusText = `Cancelled`;

    const actionsHtml = item.state === "completed" && item.savePath ? `
      <div class="download-item-actions">
        <button class="download-action-btn" onclick="openDownloadedFile('${encodeURIComponent(item.savePath)}')">Open</button>
        <button class="download-action-btn" onclick="showDownloadedFolder('${encodeURIComponent(item.savePath)}')">Show in Folder</button>
      </div>
    ` : "";

    return `
      <div class="download-item">
        <div class="download-item-top">
          <span class="download-item-name" title="${escapeHTML(item.fileName)}">${escapeHTML(item.fileName)}</span>
          <span class="download-item-status">${item.state}</span>
        </div>
        ${item.state === "progressing" ? `
          <div class="download-progress-bar">
            <div class="download-progress-fill" style="width: ${pct}%"></div>
          </div>
        ` : ""}
        <div class="download-item-meta">${statusText}</div>
        ${actionsHtml}
      </div>
    `;
  }).join("");
}

function formatBytes(bytes, decimals = 1) {
  if (!bytes || bytes === 0) return "0 B";
  const k = 1024;
  const dm = decimals < 0 ? 0 : decimals;
  const sizes = ["B", "KB", "MB", "GB", "TB"];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(dm)) + " " + sizes[i];
}

function openDownloadedFile(encodedPath) {
  ipcRenderer.send("open-path", decodeURIComponent(encodedPath));
}

function showDownloadedFolder(encodedPath) {
  ipcRenderer.send("show-item-in-folder", decodeURIComponent(encodedPath));
}

function clearDownloadsHistory() {
  downloads = downloads.filter(d => d.state === "progressing");
  updateDownloadsUI();
}

function openDownloadsFolder() {
  ipcRenderer.send("open-downloads-folder");
}

// ══════════════════════════════════════════════════════════════════
// 🍞 TOAST NOTIFICATION SYSTEM
// ══════════════════════════════════════════════════════════════════
function showToast(message, type = "info", actions = []) {
  const container = document.getElementById("toast-container");
  if (!container) return;

  const toast = document.createElement("div");
  toast.className = `toast toast-${type}`;

  const textSpan = document.createElement("span");
  textSpan.className = "toast-text";
  textSpan.innerHTML = message;
  toast.appendChild(textSpan);

  if (actions && actions.length > 0) {
    const actionWrap = document.createElement("div");
    actionWrap.className = "toast-actions";
    actions.forEach(act => {
      const btn = document.createElement("button");
      btn.className = "toast-btn";
      btn.innerText = act.label;
      btn.onclick = () => {
        act.action();
        toast.remove();
      };
      actionWrap.appendChild(btn);
    });
    toast.appendChild(actionWrap);
  }

  container.appendChild(toast);

  setTimeout(() => {
    toast.classList.add("toast-fade-out");
    setTimeout(() => toast.remove(), 250);
  }, 4500);
}

// ══════════════════════════════════════════════════════════════════
// 🗂️ MULTI-TAB MANAGEMENT (EDGE-STYLE VERTICAL TABS)
// ══════════════════════════════════════════════════════════════════
function createTab(startURL = getHomepagePath()) {
  tabCount++;
  const tabId = "tab-" + tabCount;

  // Vertical Tab Row
  const tabBtn = document.createElement("div");
  tabBtn.className = "vertical-tab";
  tabBtn.id = "btn-" + tabId;
  tabBtn.title = "New tab";
  tabBtn.onclick = () => switchTab(tabId);

  // Tab Icon
  const iconSpan = document.createElement("span");
  iconSpan.className = "vtab-icon";
  // Default document icon (matching the image)
  iconSpan.innerHTML = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"></path><polyline points="14 2 14 8 20 8"></polyline><circle cx="8.5" cy="15" r="0.75" fill="currentColor"></circle><circle cx="12" cy="15" r="0.75" fill="currentColor"></circle><circle cx="15.5" cy="15" r="0.75" fill="currentColor"></circle></svg>`;

  // Tab Close (corner hover button)
  const closeBtn = document.createElement("span");
  closeBtn.className = "vtab-close";
  closeBtn.innerHTML = "&times;";
  closeBtn.title = "Close tab (Ctrl+W)";
  closeBtn.onclick = (e) => {
    e.stopPropagation();
    closeTab(tabId);
  };

  tabBtn.appendChild(iconSpan);
  tabBtn.appendChild(closeBtn);
  tabsBar.appendChild(tabBtn);

  // Tab Webview
  const webview = document.createElement("webview");
  webview.id = tabId;
  webview.className = "tab-webview";
  webview.setAttribute("partition", "persist:main"); // ✅ Share persistent session for downloads & cookies
  webview.setAttribute("allowpopups", "true"); // ✅ Allow popup download dialogs
  webview.setAttribute("nodeintegration", "true");

  const initialUrl = (startURL.startsWith("http://") || startURL.startsWith("https://") || startURL.startsWith("file://"))
    ? startURL
    : `file://${path.join(__dirname, startURL)}`;

  webview.src = initialUrl;

  // Title update
  webview.addEventListener("page-title-updated", (e) => {
    const pageTitle = e.title || "Untitled";
    tabBtn.title = pageTitle;
  });

  // Favicon update
  webview.addEventListener("page-favicon-updated", (e) => {
    if (e.favicons && e.favicons.length > 0) {
      iconSpan.innerHTML = `<img src="${e.favicons[0]}" class="vtab-fav-img" onerror="this.remove()" />`;
    }
  });

  // Navigation sync with URL bar, Favicon & History
  const onNavigate = (e, isFullNavigation = false) => {
    const isLocal = e.url.startsWith("file://");
    if (isFullNavigation) {
      tabsPlayingMedia.delete(tabId);
      if (pipTabId === tabId) {
        pipTabId = null;
      }
    }

    if (!isLocal) {
      try {
        const domain = new URL(e.url).hostname;
        iconSpan.innerHTML = `<img src="https://www.google.com/s2/favicons?domain=${domain}&sz=64" class="vtab-fav-img" onerror="this.remove()" />`;
      } catch (err) { }
    } else {
      iconSpan.innerHTML = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"></path><polyline points="14 2 14 8 20 8"></polyline><circle cx="8.5" cy="15" r="0.75" fill="currentColor"></circle><circle cx="12" cy="15" r="0.75" fill="currentColor"></circle><circle cx="15.5" cy="15" r="0.75" fill="currentColor"></circle></svg>`;
    }

    if (activeTabId === tabId) {
      urlInput.value = isLocal ? "" : e.url;
      if (!isLocal) {
        saveHistory(e.url);
      }
      refreshPipUI();
    }
  };

  webview.addEventListener("did-navigate", (e) => onNavigate(e, true));
  webview.addEventListener("did-navigate-in-page", (e) => onNavigate(e, false));

  // Sync wallpaper directly from homepage webview to top navbar & theme (only if changed)
  webview.addEventListener("dom-ready", async () => {
    try {
      const url = await webview.executeJavaScript("localStorage.getItem('wallpaper_url')");
      if (url && url.replace(/\\/g, "/") !== lastAppliedWallpaperUrl) {
        applyWallpaperTheme(url);
      }
    } catch (e) { }
  });

  webview.addEventListener("console-message", (e) => {
    if (e.message === "MRSKY_OPEN_CUSTOMIZE") {
      toggleCustomizeSidebar(true);
      return;
    }
    if (e.message === "MRSKY_PIP_STATE:ENTER") {
      pipTabId = tabId;
      refreshPipUI(true);
      return;
    }
    if (e.message === "MRSKY_PIP_STATE:LEAVE") {
      if (pipTabId === tabId) {
        pipTabId = null;
        if (typeof webview.getWebContentsId === "function") {
          ipcRenderer.invoke("toggle-pip", { webContentsId: webview.getWebContentsId(), action: "exit" }).catch(() => {});
        }
        refreshPipUI();
        inspectTabVideoState(activeTabId);
      }
      return;
    }
    if (e.message && e.message.startsWith("MRSKY_PIP_SIG:")) {
      try {
        const sig = JSON.parse(e.message.slice("MRSKY_PIP_SIG:".length));
        ipcRenderer.send("pip-signal-from-tab", sig);
      } catch { }
      return;
    }
    if (e.message && e.message.startsWith("MRSKY_WALLPAPER:")) {
      const val = e.message.slice("MRSKY_WALLPAPER:".length).trim();
      if (val === "CLEAR") {
        applyWallpaperTheme(null);
        ipcRenderer.invoke("clear-wallpaper-config");
      } else if (val) {
        applyWallpaperTheme(val);
        ipcRenderer.invoke("save-wallpaper-config", { url: val, fit: "smart", dim: "50" });
      }
    }
  });

  webview.addEventListener("media-started-playing", () => {
    tabsPlayingMedia.add(tabId);
    if (activeTabId === tabId) refreshPipUI(true);
  });

  webview.addEventListener("media-paused", () => {
    tabsPlayingMedia.delete(tabId);
    if (activeTabId === tabId) inspectTabVideoState(tabId);
  });

  // Loading animation indicator
  webview.addEventListener("did-start-loading", () => {
    if (activeTabId === tabId && reloadBtn) {
      reloadBtn.classList.add("is-loading");
      reloadBtn.title = "Stop";
    }
  });

  webview.addEventListener("did-stop-loading", () => {
    if (activeTabId === tabId && reloadBtn) {
      reloadBtn.classList.remove("is-loading");
      reloadBtn.title = "Reload";
    }
    inspectTabVideoState(tabId);
  });

  // Open links with target="_blank" in a new tab
  webview.addEventListener("new-window", (e) => {
    createTab(e.url);
  });

  webviewsContainer.appendChild(webview);
  switchTab(tabId);
}

function switchTab(tabId) {
  if (activeTabId === tabId) return;

  if (activeTabId) {
    document.getElementById(activeTabId)?.classList.remove("active-view");
    document.getElementById("btn-" + activeTabId)?.classList.remove("active");
  }

  const activeWebview = document.getElementById(tabId);
  const activeBtn = document.getElementById("btn-" + tabId);
  if (!activeWebview) return;

  activeWebview.classList.add("active-view");
  activeTabId = tabId;
  if (activeBtn) {
    activeBtn.classList.add("active");
    activeBtn.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }

  try {
    const curUrl = (typeof activeWebview.getURL === "function") ? activeWebview.getURL() : activeWebview.src;
    urlInput.value = (curUrl && !curUrl.startsWith("file://")) ? curUrl : "";
  } catch {
    urlInput.value = "";
  }

  if (reloadBtn && typeof activeWebview.isLoading === "function") {
    if (activeWebview.isLoading()) {
      reloadBtn.classList.add("is-loading");
    } else {
      reloadBtn.classList.remove("is-loading");
    }
  }

  refreshPipUI();
  inspectTabVideoState(tabId);
}

function toggleVerticalTabsCollapse() {
  const sidebar = document.getElementById("verticalTabsSidebar");
  if (!sidebar) return;
  sidebar.classList.toggle("collapsed");
  localStorage.setItem("vertical_tabs_collapsed", sidebar.classList.contains("collapsed") ? "true" : "false");
}

function closeTab(tabId) {
  const tabBtn = document.getElementById("btn-" + tabId);
  const webview = document.getElementById(tabId);
  if (!tabBtn || !webview) return;

  const wasActive = activeTabId === tabId;
  tabsPlayingMedia.delete(tabId);
  if (pipTabId === tabId) {
    pipTabId = null;
    if (typeof webview.getWebContentsId === "function") {
      ipcRenderer.invoke("toggle-pip", { webContentsId: webview.getWebContentsId(), action: "exit" }).catch(() => {});
    }
  }
  tabBtn.remove();
  webview.remove();
  refreshPipUI();

  if (wasActive) {
    const remaining = document.querySelector("#webviews webview");
    if (remaining) {
      switchTab(remaining.id);
    } else {
      createTab();
    }
  }
}

// ══════════════════════════════════════════════════════════════════
// 🛡️ BUILT-IN ADBLOCKER INTEGRATION
// ══════════════════════════════════════════════════════════════════
function toggleAdBlocker() {
  isAdBlockerActive = !isAdBlockerActive;
  ipcRenderer.send("toggle-adblocker", isAdBlockerActive);

  const btn = document.getElementById("adblock-toggle");
  if (isAdBlockerActive) {
    btn.classList.remove("disabled");
    btn.classList.add("active");
    btn.title = `AdBlocker Active (${totalBlockedAds} ads blocked)`;
  } else {
    btn.classList.remove("active");
    btn.classList.add("disabled");
    btn.title = "AdBlocker Paused: Click to enable";
  }
}

ipcRenderer.on("ad-blocked-update", (event, data) => {
  totalBlockedAds = data.count;
  const countBadge = document.getElementById("adblock-count");
  if (countBadge) {
    countBadge.innerText = totalBlockedAds > 999 ? "999+" : totalBlockedAds;
  }
});

// ══════════════════════════════════════════════════════════════════
// 🕘 HISTORY
// ══════════════════════════════════════════════════════════════════
function saveHistory(url) {
  if (!url || url.startsWith("file://")) return;
  let history = JSON.parse(localStorage.getItem("history")) || [];
  if (history.length && history[0].url === url) return;

  history.unshift({
    url,
    time: new Date().toLocaleString()
  });

  if (history.length > 200) {
    history = history.slice(0, 200);
  }

  localStorage.setItem("history", JSON.stringify(history));
}

// ══════════════════════════════════════════════════════════════════
// 🎨 DYNAMIC WALLPAPER THEME SYNC
// ══════════════════════════════════════════════════════════════════
function setupWallpaperSync() {
  ipcRenderer.on("wallpaper-updated", (event, config) => {
    applyWallpaperTheme(config ? config.url : null);
  });

  ipcRenderer.on("open-customize-sidebar", () => {
    toggleCustomizeSidebar(true);
  });

  // Initial load on launch
  ipcRenderer.invoke("get-wallpaper-config").then(config => {
    if (config && config.url) {
      applyWallpaperTheme(config.url);
    }
  }).catch(() => { });
}

function applyWallpaperTheme(imageUrl) {
  const ambient = document.getElementById("topWallpaperAmbient");
  if (!ambient) return;

  if (!imageUrl) {
    lastAppliedWallpaperUrl = null;
    ambient.style.display = "none";
    ambient.style.backgroundImage = "none";
    ambient.style.backgroundColor = "";
    document.documentElement.style.removeProperty("--theme-accent");
    document.documentElement.style.removeProperty("--theme-glow");
    document.documentElement.style.removeProperty("--theme-tint");
    return;
  }

  if (imageUrl.startsWith("solid:")) {
    const solidHex = imageUrl.slice(6);
    if (imageUrl === lastAppliedWallpaperUrl) return;
    lastAppliedWallpaperUrl = imageUrl;
    ambient.style.backgroundImage = "none";
    ambient.style.backgroundColor = solidHex;
    ambient.style.display = "block";
    document.documentElement.style.setProperty("--theme-accent", solidHex);
    document.documentElement.style.setProperty("--theme-glow", `${solidHex}55`);
    document.documentElement.style.setProperty("--theme-tint", `${solidHex}28`);
    return;
  }

  ambient.style.backgroundColor = "";
  // 1. Format URL cleanly with forward slashes for CSS compatibility
  const cleanUrl = imageUrl.replace(/\\/g, "/");
  if (cleanUrl === lastAppliedWallpaperUrl) {
    return;
  }
  lastAppliedWallpaperUrl = cleanUrl;
  ambient.style.backgroundImage = `url("${cleanUrl}")`;
  ambient.style.display = "block";

  // 2. Extract top dominant color to sync UI accents (active tab line, focus ring, buttons)
  const img = new Image();
  img.crossOrigin = "anonymous";
  img.onload = () => {
    try {
      const canvas = document.createElement("canvas");
      canvas.width = 40;
      canvas.height = 40;
      const ctx = canvas.getContext("2d");
      // Sample the top 20% slice of the image (closest to the navbar)
      ctx.drawImage(img, 0, 0, img.naturalWidth, img.naturalHeight * 0.22, 0, 0, 40, 40);
      const data = ctx.getImageData(0, 0, 40, 40).data;
      let r = 0, g = 0, b = 0, count = 0;
      for (let i = 0; i < data.length; i += 4) {
        if (data[i] + data[i + 1] + data[i + 2] > 20) {
          r += data[i];
          g += data[i + 1];
          b += data[i + 2];
          count++;
        }
      }
      if (count === 0) count = 1;
      r = Math.round(r / count);
      g = Math.round(g / count);
      b = Math.round(b / count);

      // Boost luminance so accent highlights pop vibrantly
      const maxVal = Math.max(r, g, b);
      let accentR = r;
      let accentG = g;
      let accentB = b;
      if (maxVal < 140) {
        const factor = 175 / (maxVal || 1);
        accentR = Math.min(255, Math.round(r * factor));
        accentG = Math.min(255, Math.round(g * factor));
        accentB = Math.min(255, Math.round(b * factor));
      }

      document.documentElement.style.setProperty("--theme-accent", `rgb(${accentR}, ${accentG}, ${accentB})`);
      document.documentElement.style.setProperty("--theme-glow", `rgba(${accentR}, ${accentG}, ${accentB}, 0.35)`);
      document.documentElement.style.setProperty("--theme-tint", `rgba(${r}, ${g}, ${b}, 0.3)`);
    } catch (err) {
      console.warn("Theme accent extraction failed:", err);
    }
  };
  img.src = cleanUrl;
}

// ══════════════════════════════════════════════════════════════════
// 🎨 CHROME-STYLE CUSTOMIZE RIGHT SIDEBAR & THEME ENGINE
// ══════════════════════════════════════════════════════════════════
let isCustomizeOpen = false;
let currentSidebarFit = "smart";
let currentSidebarDim = 50;

function toggleCustomizeSidebar(forceState) {
  const sidebar = document.getElementById("customizeSidebar");
  if (!sidebar) return;
  isCustomizeOpen = typeof forceState === "boolean" ? forceState : !isCustomizeOpen;
  if (isCustomizeOpen) {
    sidebar.classList.add("open");
  } else {
    sidebar.classList.remove("open");
  }
}

function triggerWallpaperUpload() {
  document.getElementById("sidebarWallpaperInput")?.click();
}

function applyWallpaperAcrossBrowser(wallpaperUrl, options = {}) {
  const fit = options.fit || currentSidebarFit || "cover";
  const dim = options.dim !== undefined ? String(options.dim) : String(currentSidebarDim || 35);

  currentSidebarFit = fit;
  currentSidebarDim = parseInt(dim);

  document.querySelectorAll(".fit-pill").forEach(p => p.classList.remove("active"));
  document.getElementById("sidebar-fit-" + fit)?.classList.add("active");
  const sliderEl = document.getElementById("sidebarDimSlider");
  const textEl = document.getElementById("sidebarDimText");
  if (sliderEl) sliderEl.value = dim;
  if (textEl) textEl.innerText = `${dim}%`;

  applyWallpaperTheme(wallpaperUrl);
  if (options.accentColor) {
    applyThemePalette(options.accentColor);
  }

  ipcRenderer.invoke("save-wallpaper-config", {
    url: wallpaperUrl,
    fit,
    dim
  });

  const safeUrl = wallpaperUrl.replace(/'/g, "\\'");
  document.querySelectorAll("#webviews webview").forEach((wv) => {
    wv.executeJavaScript(`
      try {
        localStorage.setItem('wallpaper_url', '${safeUrl}');
        localStorage.setItem('wallpaper_fit', '${fit}');
        localStorage.setItem('wallpaper_dim', '${dim}');
        if (typeof setFitMode === 'function') currentFitMode = '${fit}';
        if (typeof updateDimness === 'function') currentDimness = '${dim}';
        if (typeof renderWallpaper === 'function') renderWallpaper('${safeUrl}');
      } catch(e) {}
    `);
  });
}

function handleSidebarWallpaperFile(event) {
  const file = event.target.files[0];
  if (!file) return;

  let fileUrl = "";
  if (file.path) {
    fileUrl = "file:///" + file.path.replace(/\\/g, "/");
  } else {
    fileUrl = URL.createObjectURL(file);
  }

  localStorage.removeItem("active_chrome_preset");
  refreshActiveCollectionHighlights("");
  applyWallpaperAcrossBrowser(fileUrl);
  showCustomizeView("main");
  showToast("Wallpaper updated successfully", "success");
}

function setSidebarFitMode(mode) {
  currentSidebarFit = mode;
  document.querySelectorAll(".fit-pill").forEach(p => p.classList.remove("active"));
  document.getElementById("sidebar-fit-" + mode)?.classList.add("active");

  document.querySelectorAll("#webviews webview").forEach((wv) => {
    wv.executeJavaScript(`
      try {
        if (typeof setFitMode === 'function') setFitMode('${mode}');
      } catch(e) {}
    `);
  });

  ipcRenderer.invoke("get-wallpaper-config").then(cfg => {
    if (cfg && cfg.url) {
      cfg.fit = mode;
      ipcRenderer.invoke("save-wallpaper-config", cfg);
    }
  });
}

function handleSidebarDimChange(val) {
  currentSidebarDim = parseInt(val);
  pendingDimVal = val;
  const textEl = document.getElementById("sidebarDimText");
  if (textEl) textEl.innerText = `${val}%`;

  if (!dimPreviewRaf) {
    dimPreviewRaf = requestAnimationFrame(() => {
      dimPreviewRaf = null;
      const latestVal = pendingDimVal;
      document.querySelectorAll("#webviews webview").forEach((wv) => {
        wv.executeJavaScript(`
          try {
            if (typeof updateDimness === 'function') updateDimness('${latestVal}');
          } catch(e) {}
        `);
      });
    });
  }

  clearTimeout(dimSaveTimer);
  dimSaveTimer = setTimeout(() => {
    ipcRenderer.invoke("get-wallpaper-config").then(cfg => {
      if (cfg && cfg.url) {
        cfg.dim = val.toString();
        ipcRenderer.invoke("save-wallpaper-config", cfg);
      }
    });
  }, 300);
}

// Complete Google Chrome Theme Collections (100% Offline-Ready)
const CHROME_SOLID_COLORS = [
  { id: "solid-lavender", name: "Soft Lavender", color: "#b39ddb", accent: "#a855f7" },
  { id: "solid-obsidian", name: "Midnight Slate", color: "#141824", accent: "#3b82f6" },
  { id: "solid-indigo", name: "Deep Indigo", color: "#312e81", accent: "#6366f1" },
  { id: "solid-ocean", name: "Ocean Navy", color: "#1e3a5f", accent: "#0ea5e9" },
  { id: "solid-sage", name: "Forest Sage", color: "#2d5a4c", accent: "#10b981" },
  { id: "solid-terracotta", name: "Warm Terracotta", color: "#9a3412", accent: "#f97316" },
  { id: "solid-plum", name: "Royal Plum", color: "#581c87", accent: "#c084fc" },
  { id: "solid-graphite", name: "Dark Graphite", color: "#262933", accent: "#94a3b8" },
  { id: "solid-crimson", name: "Crimson Velvet", color: "#7f1d1d", accent: "#ef4444" },
  { id: "solid-teal", name: "Teal Lagoon", color: "#115e59", accent: "#14b8a6" },
  { id: "solid-espresso", name: "Espresso Bronze", color: "#451a03", accent: "#f59e0b" },
  { id: "solid-steel", name: "Steel Blue", color: "#334155", accent: "#60a5fa" }
];

const CHROME_FEATURED_COLLECTIONS = [
  {
    id: "solid-colors",
    name: "Solid colors",
    type: "solid",
    coverColor: "#b39ddb",
    subtitle: "Clean Chrome solid color backdrops",
    items: CHROME_SOLID_COLORS
  },
  {
    id: "rising-artists",
    name: "Rising Artists",
    type: "images",
    cover: "assets/themes/collections/rising-coastal-sunset.jpg",
    subtitle: "Vibrant illustrated artist backdrops",
    items: [
      { id: "rising-coastal-sunset", name: "Coastal Sunset", file: "assets/themes/collections/rising-coastal-sunset.jpg", accent: "#ec4899" },
      { id: "rising-pastel-waves", name: "Pastel Dusk", file: "assets/themes/collections/rising-pastel-waves.jpg", accent: "#f97316" },
      { id: "rising-horizon-glow", name: "Amber Horizon", file: "assets/themes/chrome-sunset-horizon.jpg", accent: "#f59e0b" }
    ]
  }
];

const CHROME_COLLECTIONS = [
  {
    id: "asian-pacific-artists",
    name: "Asian & Pacific Islander Artists",
    cover: "assets/themes/collections/asian-celestial-silk.jpg",
    subtitle: "Celestial silk ribbons & twilight horizons",
    items: [
      { id: "asian-celestial-silk", name: "Celestial Silk", file: "assets/themes/collections/asian-celestial-silk.jpg", accent: "#a855f7" },
      { id: "asian-sakura-moon", name: "Sakura Moon", file: "assets/themes/collections/asian-sakura-moon.jpg", accent: "#ec4899" }
    ]
  },
  {
    id: "native-american-artists",
    name: "Native American Artists",
    cover: "assets/themes/collections/native-totem-crest.jpg",
    subtitle: "Heritage formline crests & geometric weaves",
    items: [
      { id: "native-totem-crest", name: "Formline Crest", file: "assets/themes/collections/native-totem-crest.jpg", accent: "#dc2626" },
      { id: "native-canyon-weave", name: "Canyon Weave", file: "assets/themes/collections/native-canyon-weave.jpg", accent: "#14b8a6" }
    ]
  },
  {
    id: "lgbtq-artists",
    name: "LGBTQ+ Artists",
    cover: "assets/themes/collections/lgbtq-warm-prism.jpg",
    subtitle: "Warm pastel silhouettes & luminous spectrums",
    items: [
      { id: "lgbtq-warm-prism", name: "Starlight Coral", file: "assets/themes/collections/lgbtq-warm-prism.jpg", accent: "#fb7185" },
      { id: "lgbtq-aurora-pride", name: "Prism Aurora", file: "assets/themes/collections/lgbtq-aurora-pride.jpg", accent: "#c084fc" }
    ]
  },
  {
    id: "latino-artists",
    name: "Latino Artists",
    cover: "assets/themes/collections/latino-marigold-folk.jpg",
    subtitle: "Marigold folk blooms & terracotta sunshine",
    items: [
      { id: "latino-marigold-folk", name: "Marigold Folk", file: "assets/themes/collections/latino-marigold-folk.jpg", accent: "#eab308" },
      { id: "latino-terracotta-sun", name: "Terracotta Sun", file: "assets/themes/collections/latino-terracotta-sun.jpg", accent: "#ea580c" }
    ]
  },
  {
    id: "black-artists",
    name: "Black Artists",
    cover: "assets/themes/collections/black-botanical-pop.jpg",
    subtitle: "Expressive botanicals & Afrofuturist gold",
    items: [
      { id: "black-botanical-pop", name: "Botanical Pop", file: "assets/themes/collections/black-botanical-pop.jpg", accent: "#10b981" },
      { id: "black-afro-cosmos", name: "Royal Cosmos", file: "assets/themes/collections/black-afro-cosmos.jpg", accent: "#f59e0b" }
    ]
  },
  {
    id: "landscapes",
    name: "Landscapes",
    cover: "assets/themes/collections/landscapes-desert-arch.jpg",
    subtitle: "Sandstone arches, alpine lakes & auroras",
    items: [
      { id: "landscapes-desert-arch", name: "Desert Arch", file: "assets/themes/collections/landscapes-desert-arch.jpg", accent: "#ea580c" },
      { id: "landscapes-alpine-fjord", name: "Alpine Mirror", file: "assets/themes/collections/landscapes-alpine-fjord.jpg", accent: "#38bdf8" },
      { id: "landscapes-aurora", name: "Midnight Aurora", file: "assets/themes/chrome-midnight-aurora.jpg", accent: "#10b981" },
      { id: "landscapes-sunset", name: "Sunset Horizon", file: "assets/themes/chrome-sunset-horizon.jpg", accent: "#f97316" }
    ]
  },
  {
    id: "textures",
    name: "Textures",
    cover: "assets/themes/collections/textures-cyan-lattice.jpg",
    subtitle: "Architectural glass, carbon & slate surfaces",
    items: [
      { id: "textures-cyan-lattice", name: "Glass Lattice", file: "assets/themes/collections/textures-cyan-lattice.jpg", accent: "#06b6d4" },
      { id: "textures-obsidian-weave", name: "Obsidian Weave", file: "assets/themes/collections/textures-obsidian-weave.jpg", accent: "#64748b" },
      { id: "textures-ocean-slate", name: "Ocean Slate", file: "assets/themes/chrome-ocean-slate.jpg", accent: "#475569" }
    ]
  },
  {
    id: "life",
    name: "Life",
    cover: "assets/themes/collections/life-amber-honeycomb.jpg",
    subtitle: "Organic macro textures & natural glow",
    items: [
      { id: "life-amber-honeycomb", name: "Golden Honeycomb", file: "assets/themes/collections/life-amber-honeycomb.jpg", accent: "#f59e0b" },
      { id: "life-biolume-reef", name: "Biolume Reef", file: "assets/themes/collections/life-biolume-reef.jpg", accent: "#2dd4bf" },
      { id: "life-emerald-flora", name: "Emerald Flora", file: "assets/themes/chrome-emerald-flora.jpg", accent: "#059669" }
    ]
  },
  {
    id: "earth",
    name: "Earth",
    cover: "assets/themes/collections/earth-orbital-sunrise.jpg",
    subtitle: "Orbital horizons & planetary vistas",
    items: [
      { id: "earth-orbital-sunrise", name: "Orbital Sunrise", file: "assets/themes/collections/earth-orbital-sunrise.jpg", accent: "#f97316" },
      { id: "earth-blue-marble", name: "Blue Horizon", file: "assets/themes/collections/earth-blue-marble.jpg", accent: "#38bdf8" },
      { id: "earth-polar-aurora", name: "Polar Lights", file: "assets/themes/chrome-midnight-aurora.jpg", accent: "#10b981" }
    ]
  },
  {
    id: "art",
    name: "Art",
    cover: "assets/themes/collections/art-amber-cobalt.jpg",
    subtitle: "Painterly abstracts & expressive gradients",
    items: [
      { id: "art-amber-cobalt", name: "Amber & Cobalt", file: "assets/themes/collections/art-amber-cobalt.jpg", accent: "#f59e0b" },
      { id: "art-kinetic-ink", name: "Kinetic Ink", file: "assets/themes/collections/art-kinetic-ink.jpg", accent: "#ec4899" },
      { id: "art-rose-nebula", name: "Rose Nebula", file: "assets/themes/chrome-rose-nebula.jpg", accent: "#ec4899" },
      { id: "art-material-waves", name: "Material Waves", file: "assets/themes/chrome-material-waves.jpg", accent: "#3b82f6" }
    ]
  },
  {
    id: "cityscapes",
    name: "Cityscapes",
    cover: "assets/themes/collections/cityscapes-twilight-bokeh.jpg",
    subtitle: "Twilight skylines & neon avenues",
    items: [
      { id: "cityscapes-twilight-bokeh", name: "Twilight Bokeh", file: "assets/themes/collections/cityscapes-twilight-bokeh.jpg", accent: "#f59e0b" },
      { id: "cityscapes-neon-avenue", name: "Neon Avenue", file: "assets/themes/collections/cityscapes-neon-avenue.jpg", accent: "#38bdf8" },
      { id: "cityscapes-cyber-neon", name: "Cyber Neon", file: "assets/themes/chrome-cyber-neon.jpg", accent: "#a855f7" }
    ]
  },
  {
    id: "geometric-shapes",
    name: "Geometric shapes",
    cover: "assets/themes/collections/geometric-mint-facets.jpg",
    subtitle: "Low-poly facets & architectural shards",
    items: [
      { id: "geometric-mint-facets", name: "Sage Facets", file: "assets/themes/collections/geometric-mint-facets.jpg", accent: "#10b981" },
      { id: "geometric-cobalt-shards", name: "Cobalt Shards", file: "assets/themes/collections/geometric-cobalt-shards.jpg", accent: "#6366f1" },
      { id: "geometric-prism", name: "Geometric Prism", file: "assets/themes/chrome-geometric-prism.jpg", accent: "#7c3aed" }
    ]
  }
];

let activeCollectionId = null;

function getThemeAssetUrl(relPath) {
  return "file:///" + path.join(__dirname, relPath).replace(/\\/g, "/");
}

function getAllCollections() {
  return [...CHROME_FEATURED_COLLECTIONS, ...CHROME_COLLECTIONS];
}

function showCustomizeView(viewName) {
  const views = {
    main: document.getElementById("customizeMainView"),
    themes: document.getElementById("customizeThemesView"),
    detail: document.getElementById("customizeCollectionDetailView")
  };
  Object.entries(views).forEach(([key, el]) => {
    if (el) el.classList.toggle("active", key === viewName);
  });
}

function renderQuickThemesStrip() {
  const strip = document.getElementById("quickThemesStrip");
  if (!strip) return;
  strip.innerHTML = "";
  const quickPicks = ["rising-artists", "landscapes", "earth", "geometric-shapes"];
  const allCols = getAllCollections();
  quickPicks.forEach((cid) => {
    const col = allCols.find(c => c.id === cid);
    if (!col || !col.cover) return;
    const item = document.createElement("div");
    item.className = "quick-theme-mini";
    item.title = `Browse ${col.name}`;
    item.innerHTML = `<img src="${getThemeAssetUrl(col.cover)}" alt="${col.name}" loading="lazy" />`;
    item.onclick = () => openCollectionDetail(col.id);
    strip.appendChild(item);
  });
}

function initChromeThemesGallery() {
  renderQuickThemesStrip();

  const featuredGrid = document.getElementById("chromeFeaturedGrid");
  const collectionsGrid = document.getElementById("chromeCollectionsGrid");
  const activePresetId = localStorage.getItem("active_chrome_preset") || "";

  if (featuredGrid) {
    featuredGrid.innerHTML = "";
    CHROME_FEATURED_COLLECTIONS.forEach((col) => {
      const card = document.createElement("div");
      const hasActive = col.items.some(item => item.id === activePresetId);
      card.className = "chrome-featured-card" + (hasActive ? " active" : "");
      card.dataset.collectionId = col.id;
      card.title = `Open ${col.name}`;

      const thumbHtml = col.type === "solid"
        ? `<div class="chrome-featured-thumb-box" style="background: ${col.coverColor};"></div>`
        : `<div class="chrome-featured-thumb-box"><img src="${getThemeAssetUrl(col.cover)}" alt="${col.name}" loading="lazy" /></div>`;

      card.innerHTML = `${thumbHtml}<div class="chrome-featured-label">${col.name}</div>`;
      card.onclick = () => openCollectionDetail(col.id);
      featuredGrid.appendChild(card);
    });
  }

  if (collectionsGrid) {
    collectionsGrid.innerHTML = "";
    CHROME_COLLECTIONS.forEach((col) => {
      const card = document.createElement("div");
      const hasActive = col.items.some(item => item.id === activePresetId);
      card.className = "chrome-collection-card" + (hasActive ? " active" : "");
      card.dataset.collectionId = col.id;
      card.title = `Open ${col.name}`;

      card.innerHTML = `
        <div class="chrome-collection-thumb-box">
          <img src="${getThemeAssetUrl(col.cover)}" alt="${col.name}" loading="lazy" />
        </div>
        <div class="chrome-collection-label">${col.name}</div>
      `;
      card.onclick = () => openCollectionDetail(col.id);
      collectionsGrid.appendChild(card);
    });
  }
}

function openCollectionDetail(collectionId) {
  const col = getAllCollections().find(c => c.id === collectionId);
  if (!col) return;
  activeCollectionId = collectionId;

  const titleEl = document.getElementById("collectionDetailTitle");
  const subEl = document.getElementById("collectionDetailSubtitle");
  const itemsGrid = document.getElementById("chromeCollectionItemsGrid");
  if (titleEl) titleEl.innerText = col.name;
  if (subEl) subEl.innerText = col.subtitle || "Select a wallpaper to apply";
  if (!itemsGrid) return;

  const isSolid = col.type === "solid";
  itemsGrid.className = "chrome-collection-items-grid" + (isSolid ? " solid-grid" : "");
  itemsGrid.innerHTML = "";

  const activePresetId = localStorage.getItem("active_chrome_preset") || "";

  col.items.forEach((item) => {
    const card = document.createElement("div");
    card.className = "chrome-item-card" + (activePresetId === item.id ? " active" : "");
    card.dataset.themeId = item.id;
    card.title = `Apply ${item.name}`;

    if (isSolid) {
      card.style.background = item.color;
      card.innerHTML = `
        <span class="chrome-item-dot" style="background: ${item.accent};"></span>
        <div class="chrome-item-label">${item.name}</div>
      `;
      card.onclick = () => applySolidColorTheme(item);
    } else {
      card.innerHTML = `
        <img src="${getThemeAssetUrl(item.file)}" alt="${item.name}" loading="lazy" />
        <span class="chrome-item-dot" style="background: ${item.accent};"></span>
        <div class="chrome-item-label">${item.name}</div>
      `;
      card.onclick = () => applyChromeThemePreset(item);
    }

    itemsGrid.appendChild(card);
  });

  showCustomizeView("detail");
}

function applyChromeThemePreset(theme) {
  const fullUrl = getThemeAssetUrl(theme.file);
  localStorage.setItem("active_chrome_preset", theme.id);
  refreshActiveCollectionHighlights(theme.id);

  applyWallpaperAcrossBrowser(fullUrl, {
    accentColor: theme.accent,
    fit: "cover",
    dim: "35"
  });
  showToast(`Applied Theme: ${theme.name}`, "success");
}

function applySolidColorTheme(solidItem) {
  const solidSource = `solid:${solidItem.color}`;
  localStorage.setItem("active_chrome_preset", solidItem.id);
  refreshActiveCollectionHighlights(solidItem.id);

  applyWallpaperAcrossBrowser(solidSource, {
    accentColor: solidItem.accent,
    fit: "cover",
    dim: "18"
  });
  showToast(`Applied Color: ${solidItem.name}`, "success");
}

function refreshActiveCollectionHighlights(activeId) {
  document.querySelectorAll(".chrome-item-card").forEach((el) => {
    el.classList.toggle("active", el.dataset.themeId === activeId);
  });
  const allCols = getAllCollections();
  document.querySelectorAll(".chrome-featured-card, .chrome-collection-card").forEach((el) => {
    const col = allCols.find(c => c.id === el.dataset.collectionId);
    const hasMatch = !!(col && col.items.some(i => i.id === activeId));
    el.classList.toggle("active", hasMatch);
  });
}

async function loadDetectedChromeTheme() {
  try {
    const info = await ipcRenderer.invoke("get-chrome-theme");
    const card = document.getElementById("chromeThemeImportCard");
    if (!card || !info || !info.available) return;

    const previewImg = document.getElementById("chromePreviewImg");
    const subEl = document.getElementById("chromeImportSub");
    if (previewImg && info.previewUrl) previewImg.src = info.previewUrl;
    if (subEl) subEl.innerText = info.title || "Active Google Chrome theme";
    card.style.display = "block";
  } catch (e) { }
}

async function importGoogleChromeTheme() {
  try {
    const res = await ipcRenderer.invoke("import-chrome-theme");
    if (!res || !res.success || !res.url) {
      showToast(res?.error || "Could not import Chrome theme", "error");
      return;
    }

    localStorage.removeItem("active_chrome_preset");
    refreshActiveCollectionHighlights("");

    applyWallpaperAcrossBrowser(res.url, {
      accentColor: res.accentColor || undefined,
      fit: "cover",
      dim: "35"
    });
    showToast(`Imported Google Chrome theme: ${res.title || "Active Theme"}`, "success");
  } catch (err) {
    showToast("Failed to import Chrome theme", "error");
  }
}

// 16 Classic Chrome Two-Tone Color Swatches
const CHROME_PALETTES = [
  { name: "Default Blue", color1: "#2563eb", color2: "#93c5fd" },
  { name: "Ocean Cyan", color1: "#0284c7", color2: "#7dd3fc" },
  { name: "Teal Aqua", color1: "#0d9488", color2: "#5eead4" },
  { name: "Emerald Green", color1: "#059669", color2: "#6ee7b7" },
  { name: "Forest Green", color1: "#16a34a", color2: "#86efac" },
  { name: "Sunny Gold", color1: "#d97706", color2: "#fde047" },
  { name: "Amber Bronze", color1: "#b45309", color2: "#fcd34d" },
  { name: "Sunset Orange", color1: "#ea580c", color2: "#fdba74" },
  { name: "Crimson Red", color1: "#dc2626", color2: "#fca5a5" },
  { name: "Rose Pink", color1: "#db2777", color2: "#f9a8d4" },
  { name: "Fuchsia", color1: "#c026d3", color2: "#f0abfc" },
  { name: "Purple Violet", color1: "#7c3aed", color2: "#c4b5fd" },
  { name: "Deep Indigo", color1: "#4f46e5", color2: "#a5b4fc" },
  { name: "Midnight", color1: "#1e293b", color2: "#475569" },
  { name: "Slate Grey", color1: "#475569", color2: "#94a3b8" },
  { name: "Cyberpunk Duo", color1: "#ec4899", color2: "#8b5cf6" }
];

function initColorPalettes() {
  const grid = document.getElementById("colorPaletteGrid");
  if (!grid) return;
  grid.innerHTML = "";

  const savedColor = localStorage.getItem("theme_custom_accent") || "#2563eb";

  CHROME_PALETTES.forEach((p) => {
    const circle = document.createElement("div");
    circle.className = "color-swatch-circle";
    circle.style.background = `linear-gradient(135deg, ${p.color1} 50%, ${p.color2} 50%)`;
    circle.title = p.name;
    if (p.color1.toLowerCase() === savedColor.toLowerCase()) {
      circle.classList.add("active");
    }

    circle.onclick = () => {
      document.querySelectorAll(".color-swatch-circle").forEach(c => c.classList.remove("active"));
      circle.classList.add("active");
      applyThemePalette(p.color1);
    };

    grid.appendChild(circle);
  });
}

function applyThemePalette(accentColor) {
  document.documentElement.style.setProperty("--theme-accent", accentColor);
  document.documentElement.style.setProperty("--theme-glow", `${accentColor}55`);
  document.documentElement.style.setProperty("--theme-tint", `${accentColor}28`);
  localStorage.setItem("theme_custom_accent", accentColor);
}

function setThemeMode(mode) {
  document.querySelectorAll(".mode-tab-btn").forEach(b => b.classList.remove("active"));
  document.getElementById("theme-mode-" + mode)?.classList.add("active");
  localStorage.setItem("theme_mode_pref", mode);
}

function resetToDefaultTheme(skipConfirm = false) {
  if (skipConfirm || confirm("Reset theme and wallpaper to default?")) {
    ipcRenderer.invoke("clear-wallpaper-config");
    localStorage.removeItem("wallpaper_url");
    localStorage.removeItem("theme_custom_accent");
    localStorage.removeItem("active_chrome_preset");
    refreshActiveCollectionHighlights("");
    applyWallpaperTheme(null);
    document.querySelectorAll("#webviews webview").forEach(wv => {
      wv.executeJavaScript(`
        try {
          if (typeof resetWallpaper === 'function') resetWallpaper(true);
        } catch(e) {}
      `);
    });
    showCustomizeView("main");
    if (!skipConfirm) toggleCustomizeSidebar(false);
    showToast("Theme reset to default", "info");
  }
}

// ══════════════════════════════════════════════════════════════════
// INITIAL SETUP & GLOBAL SHORTCUTS
// ══════════════════════════════════════════════════════════════════
window.addEventListener("DOMContentLoaded", () => {
  urlInput = document.getElementById("url");
  tabsBar = document.getElementById("tabs");
  webviewsContainer = document.getElementById("webviews");
  reloadBtn = document.getElementById("reload-btn");

  // Restore vertical tabs collapsed state
  if (localStorage.getItem("vertical_tabs_collapsed") === "true") {
    document.getElementById("verticalTabsSidebar")?.classList.add("collapsed");
  }

  // Restore custom accent color if saved
  const customAccent = localStorage.getItem("theme_custom_accent");
  if (customAccent) {
    applyThemePalette(customAccent);
  }

  // Initialize Chrome Themes gallery, Chrome local theme detector & color swatches
  initChromeThemesGallery();
  loadDetectedChromeTheme();
  initColorPalettes();

  urlInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      go();
    }
  });

  urlInput.addEventListener("focus", () => {
    urlInput.select();
  });

  document.addEventListener("click", (e) => {
    const tray = document.getElementById("downloads-tray");
    const btn = document.getElementById("downloads-btn");
    if (isDownloadsTrayOpen && tray && !tray.contains(e.target) && !btn.contains(e.target)) {
      toggleDownloadsTray();
    }
  });

  setupDownloadsListener();
  setupWallpaperSync();
  setupPipSync();

  window.addEventListener("keydown", (e) => {
    if (e.key === "F12" || (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === "i")) {
      e.preventDefault();
      toggleDevTools();
    }
    if (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === "s") {
      e.preventDefault();
      takePageScreenshot();
    }
    if (e.ctrlKey && e.key.toLowerCase() === "j") {
      e.preventDefault();
      toggleDownloadsTray();
    }
    if (e.key === "Escape") {
      if (isDownloadsTrayOpen) toggleDownloadsTray();
      if (isCustomizeOpen) toggleCustomizeSidebar(false);
    }
    if (e.ctrlKey && e.key.toLowerCase() === "t") {
      e.preventDefault();
      createTab();
    }
    if (e.ctrlKey && e.key.toLowerCase() === "w") {
      e.preventDefault();
      if (activeTabId) closeTab(activeTabId);
    }
    if ((e.ctrlKey && e.key.toLowerCase() === "r") || e.key === "F5") {
      e.preventDefault();
      reload();
    }
    if (e.ctrlKey && e.key.toLowerCase() === "h") {
      e.preventDefault();
      showHistory();
    }
    if (e.ctrlKey && e.key.toLowerCase() === "l") {
      e.preventDefault();
      urlInput.focus();
    }
    if (e.altKey && e.key.toLowerCase() === "p") {
      e.preventDefault();
      togglePictureInPicture();
    }
    if (e.altKey && e.key === "ArrowLeft") {
      e.preventDefault();
      back();
    }
    if (e.altKey && e.key === "ArrowRight") {
      e.preventDefault();
      forward();
    }
  });

  createTab();
});
