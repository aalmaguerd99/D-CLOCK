const {
  app, BrowserWindow, Tray, Menu,
  ipcMain, nativeImage, shell, dialog,
} = require("electron");
const { autoUpdater } = require("electron-updater");
const path    = require("path");
const fs      = require("fs");
const os      = require("os");
const https   = require("https");
const NatAPI  = require("nat-api");
const server  = require("./server/local");
const config  = require("./config");

// ── Log persistente a archivo ─────────────────────────
// Sin esto, un incidente en produccion (ej. un auto-update que no vuelve a
// abrir la app) no deja ningun rastro que revisar despues: console.log no va
// a ningun lado cuando la app corre sin terminal attached. Un archivo por
// dia basta, se auto-limpia a los 14 dias.
function setupFileLogging() {
  try {
    const logDir = path.join(app.getPath("userData"), "logs");
    fs.mkdirSync(logDir, { recursive: true });
    const logPath = path.join(logDir, `app-${new Date().toISOString().slice(0, 10)}.log`);
    const stream = fs.createWriteStream(logPath, { flags: "a" });
    const wrap = (orig, level) => (...args) => {
      const line = `[${new Date().toISOString()}] [${level}] ${args.map(a => typeof a === "string" ? a : JSON.stringify(a)).join(" ")}\n`;
      try { stream.write(line); } catch {}
      orig(...args);
    };
    console.log   = wrap(console.log.bind(console), "LOG");
    console.error = wrap(console.error.bind(console), "ERR");
    console.warn  = wrap(console.warn.bind(console), "WARN");
    for (const f of fs.readdirSync(logDir)) {
      const m = f.match(/^app-(\d{4}-\d{2}-\d{2})\.log$/);
      if (m && (Date.now() - new Date(m[1]).getTime()) > 14 * 24 * 60 * 60 * 1000) {
        try { fs.unlinkSync(path.join(logDir, f)); } catch {}
      }
    }
  } catch (e) {
    console.error("No se pudo iniciar el log de archivo:", e.message);
  }
}
setupFileLogging();

// Reliable HTTPS POST using Node built-in (works in packaged Electron)
function httpsPost(url, data) {
  return new Promise((resolve, reject) => {
    const body   = JSON.stringify(data);
    const parsed = new URL(url);
    const opts   = {
      hostname: parsed.hostname,
      port:     parsed.port || 443,
      path:     parsed.pathname + parsed.search,
      method:   "POST",
      headers:  { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) },
    };
    const req = https.request(opts, (res) => {
      let raw = "";
      res.on("data", c => raw += c);
      res.on("end", () => {
        try { resolve({ status: res.statusCode, body: JSON.parse(raw) }); }
        catch { resolve({ status: res.statusCode, body: {} }); }
      });
    });
    req.on("error", reject);
    req.write(body);
    req.end();
  });
}

// ── Face recognition worker ───────────────────────────
let faceWorkerWin     = null;
const _faceRequests   = new Map();

function createFaceWorker(port) {
  faceWorkerWin = new BrowserWindow({
    show: false, width: 400, height: 300,
    webPreferences: {
      preload: path.join(__dirname, "face-worker-preload.js"),
      contextIsolation: true, nodeIntegration: false,
    },
  });
  faceWorkerWin.loadURL(`http://localhost:${port}/face-worker.html`);
}

ipcMain.on("face-result", (_, { requestId, descriptor }) => {
  const resolve = _faceRequests.get(requestId);
  if (resolve) { _faceRequests.delete(requestId); resolve(descriptor); }
});

global.processFaceImage = (imageBase64) => new Promise((resolve) => {
  if (!faceWorkerWin) return resolve(null);
  const id = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  _faceRequests.set(id, resolve);
  faceWorkerWin.webContents.send("process-face", { requestId: id, imageBase64 });
  setTimeout(() => { if (_faceRequests.has(id)) { _faceRequests.delete(id); resolve(null); } }, 15000);
});

let _reportSchedulerStarted = false;
function startReportScheduler() {
  if (_reportSchedulerStarted) return;
  _reportSchedulerStarted = true;
  setInterval(() => { server.checkDueReportSchedules().catch(e => console.error("checkDueReportSchedules:", e.message)); }, 60000);
  setInterval(() => { server.flushAuditOutbox().catch(() => {}); }, 60000); // reintenta subir auditoria si no hubo internet
  setInterval(() => { server.refreshLicenseInfo().catch(() => {}); }, 60000); // se auto-limita a 1 vez/dia
  setInterval(() => { server.purgeOldCheckinPhotos().catch(e => console.error("purgeOldCheckinPhotos:", e.message)); }, 60000); // se auto-limita a 1 vez/dia
}

// ── Network state (populated after server starts) ────
let cachedPublicIP  = null;
let cachedUpnpOk    = false;
let natClient       = null;

async function getPublicIP() {
  return new Promise((resolve) => {
    https.get("https://api.ipify.org?format=json", (res) => {
      let raw = "";
      res.on("data", c => raw += c);
      res.on("end", () => {
        try { resolve(JSON.parse(raw).ip || null); }
        catch { resolve(null); }
      });
    }).on("error", () => resolve(null));
  });
}

async function openUPnPPort() {
  return new Promise((resolve) => {
    try {
      natClient = new NatAPI({ ttl: 0, description: "D-CLOCK Server" });
      natClient.map(config.LOCAL_PORT, config.LOCAL_PORT, (err) => {
        if (err) {
          console.log("  UPnP: no disponible —", err.message);
          resolve(false);
        } else {
          console.log(`  UPnP: puerto ${config.LOCAL_PORT} abierto en el router`);
          resolve(true);
        }
      });
      // También el puerto HTTPS (checador con cámara desde otras ubicaciones) —
      // el navegador solo da acceso a la cámara en conexión segura.
      natClient.map(config.HTTPS_PORT, config.HTTPS_PORT, (err) => {
        if (err) console.log("  UPnP: no se pudo abrir puerto https", config.HTTPS_PORT, "—", err.message);
        else console.log(`  UPnP: puerto ${config.HTTPS_PORT} (https) abierto en el router`);
      });
    } catch (e) {
      console.log("  UPnP error:", e.message);
      resolve(false);
    }
  });
}

async function startNetworkServices() {
  const [publicIP, upnpOk] = await Promise.all([getPublicIP(), openUPnPPort()]);
  cachedPublicIP = publicIP;
  cachedUpnpOk   = upnpOk;
  // Push update to renderer if window is open
  mainWindow?.webContents.send("status-update", { publicIP, upnpOk });
}

// ── Machine ID (stable identifier from MAC address) ──
function getMachineId() {
  const nets = os.networkInterfaces();
  for (const ifaces of Object.values(nets)) {
    for (const iface of ifaces) {
      if (!iface.internal && iface.mac && iface.mac !== "00:00:00:00:00:00") {
        return iface.mac.replace(/:/g, "").toUpperCase();
      }
    }
  }
  return os.hostname().replace(/[^a-zA-Z0-9]/g, "").toUpperCase().slice(0, 16);
}

// ── License file in AppData ───────────────────────────
const licensePath = () => path.join(app.getPath("userData"), "license.json");

function loadLicense() {
  try {
    if (fs.existsSync(licensePath()))
      return JSON.parse(fs.readFileSync(licensePath(), "utf8"));
  } catch {}
  return null;
}

function saveLicense(data) {
  fs.writeFileSync(licensePath(), JSON.stringify(data, null, 2), "utf8");
}

function clearLicense() {
  try { fs.unlinkSync(licensePath()); } catch {}
}

// ── Local IP addresses ────────────────────────────────
function getLocalIPs() {
  const nets = os.networkInterfaces();
  const ips  = [];
  for (const ifaces of Object.values(nets)) {
    for (const iface of ifaces) {
      if (iface.family === "IPv4" && !iface.internal) ips.push(iface.address);
    }
  }
  return ips;
}

// ── Window ────────────────────────────────────────────
let mainWindow = null;
let tray       = null;

const SIZES = {
  activation: { width: 460, height: 640, resizable: false },
  dashboard:  { width: 900, height: 600, resizable: true  },
};

function createWindow(screen = "activation") {
  const { width, height, resizable } = SIZES[screen];

  mainWindow = new BrowserWindow({
    width, height,
    minWidth:  screen === "dashboard" ? 780 : width,
    minHeight: screen === "dashboard" ? 520 : height,
    resizable,
    center:    true,
    show:      false,
    backgroundColor: "#F5F1EB",
    title:     "D-CLOCK",
    icon:      path.join(__dirname, "assets", "icon.png"),
    webPreferences: {
      preload:          path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration:  false,
    },
  });

  mainWindow.loadFile(path.join(__dirname, "renderer", "index.html"));

  mainWindow.once("ready-to-show", () => mainWindow.show());

  // Minimize to tray instead of closing if license is active (skip during quit/update)
  mainWindow.on("close", (e) => {
    if (!_isQuitting && tray && loadLicense()) {
      e.preventDefault();
      mainWindow.hide();
      tray.displayBalloon?.({
        title:   "D-CLOCK sigue activo",
        content: `El servidor local sigue corriendo en el puerto ${server.getPort()}.`,
        iconType: "info",
      });
    }
  });

  // Open external links in default browser
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: "deny" };
  });
}

function resizeForDashboard() {
  if (!mainWindow) return;
  const { width, height } = SIZES.dashboard;
  mainWindow.setResizable(true);
  mainWindow.setMinimumSize(780, 520);
  mainWindow.setSize(width, height);
  mainWindow.center();
}

function resizeForActivation() {
  if (!mainWindow) return;
  const { width, height } = SIZES.activation;
  mainWindow.setResizable(false);
  mainWindow.setMinimumSize(width, height);
  mainWindow.setSize(width, height);
  mainWindow.center();
}

// ── Tray ──────────────────────────────────────────────
function createTray() {
  const iconPath = path.join(__dirname, "assets", "icon.png");
  const icon = nativeImage.createFromPath(iconPath).resize({ width: 16, height: 16 });
  tray = new Tray(icon);
  tray.setToolTip("D-CLOCK — Sistema Checador");
  tray.on("double-click", () => mainWindow?.show());

  const menu = Menu.buildFromTemplate([
    { label: "Mostrar D-CLOCK",  click: () => mainWindow?.show() },
    { label: "Servidor local",   click: () => shell.openExternal(`http://localhost:${server.getPort()}/api/status`) },
    { type:  "separator" },
    { label: "Salir",            click: () => { tray = null; app.quit(); } },
  ]);
  tray.setContextMenu(menu);
}

// ── App lifecycle ─────────────────────────────────────
app.whenReady().then(async () => {
  const license = loadLicense();
  createWindow(license ? "dashboard" : "activation");
  createTray();
  setupAutoUpdater();

  if (license) {
    try {
      server.configure(app.getPath("userData"));
      await server.start();
      createFaceWorker(server.getPort());
      startReportScheduler();
      startNetworkServices(); // non-blocking
    } catch (e) { console.error("Server start failed:", e.message); }
  }
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin" && !tray) app.quit();
});

// Ensure server is fully stopped before the app exits.
// Electron does NOT await async before-quit handlers, so we prevent-default
// the first call, stop the server, then re-issue quit.
// _isQuitting lets the window close handler skip minimize-to-tray during quit.
let _cleanupDone = false;
let _isQuitting  = false;
app.on("before-quit", (event) => {
  _isQuitting = true;
  if (_cleanupDone) return; // second call — allow quit
  event.preventDefault();
  _cleanupDone = true;
  // Fallback: force-quit after 2s even if server hangs (e.g. open browser connections)
  const forceQuit = setTimeout(() => app.quit(), 2000);
  server.stop()
    .catch(() => {})
    .finally(() => { clearTimeout(forceQuit); setTimeout(() => app.quit(), 200); });
});

// ── IPC: get saved license ────────────────────────────
ipcMain.handle("get-license", () => loadLicense());

// ── IPC: activate license ─────────────────────────────
ipcMain.handle("activate", async (_, licenseKey) => {
  const machineId = getMachineId();
  const key       = licenseKey.trim().toUpperCase();

  try {
    const { status, body: data } = await httpsPost(
      `${config.API_URL}/api/license/validate`,
      { license_key: key, machine_id: machineId },
    );

    if (status !== 200 || !data.valid) {
      return { ok: false, error: data.error || "Licencia inválida o ya activada en otro equipo." };
    }

    const licenseData = {
      ...data,
      license_key:  key,
      machine_id:   machineId,
      activated_at: new Date().toISOString(),
    };
    saveLicense(licenseData);

    resizeForDashboard();

    try {
      server.configure(app.getPath("userData"));
      await server.start();
      createFaceWorker(server.getPort());
      startReportScheduler();
    } catch (e) { console.error("Server:", e.message); }

    return { ok: true, license: licenseData };
  } catch (e) {
    return { ok: false, error: `Error de conexión [${e.code || e.constructor?.name || "?"}]: ${e.message}` };
  }
});

// ── IPC: get local server info ────────────────────────
ipcMain.handle("get-server-info", () => ({
  ips:           getLocalIPs(),
  port:          server.getPort(),
  httpsPort:     server.getHttpsPort(),
  hostname:      os.hostname(),
  publicIP:      cachedPublicIP,
  upnpOk:        cachedUpnpOk,
  adminPassword:  server.getAdminPassword(),
  nominaPassword: server.getNominaPassword(),
  version:        app.getVersion(),
}));

ipcMain.handle("get-stats", () => {
  try { return server.getStats(); } catch { return { employees: 0, todayRecords: 0, devices: 0 }; }
});

// ── IPC: generar nueva contraseña (admin del panel / nomina) ─────
ipcMain.handle("reset-admin-password", () => {
  try { return { ok: true, password: server.resetAdminPassword() }; }
  catch (e) { return { error: e.message }; }
});
ipcMain.handle("reset-nomina-password", () => {
  try { return { ok: true, password: server.resetNominaPassword() }; }
  catch (e) { return { error: e.message }; }
});

ipcMain.handle("trigger-update", async () => {
  if (typeof global.triggerUpdate !== "function") return { error: "No disponible" };
  return global.triggerUpdate();
});

// ── IPC: exportar PDF (ventana oculta renderiza el HTML, printToPDF, guarda) ──
// Requerido por la ley de registro electronico de jornada (DOF 16/12/2026,
// Disposicion Septima fraccion V): el sistema debe poder exportar el registro
// en JSON, CSV y PDF, no solo Excel.
ipcMain.handle("export-pdf", async (_, html, defaultName) => {
  let win = null;
  try {
    const { filePath, canceled } = await dialog.showSaveDialog(mainWindow, {
      defaultPath: defaultName || "reporte.pdf",
      filters: [{ name: "PDF", extensions: ["pdf"] }],
    });
    if (canceled || !filePath) return { canceled: true };
    win = new BrowserWindow({ show: false, webPreferences: { offscreen: true } });
    await win.loadURL("data:text/html;charset=utf-8," + encodeURIComponent(html));
    const buffer = await win.webContents.printToPDF({ printBackground: true, landscape: true, pageSize: "Letter" });
    fs.writeFileSync(filePath, buffer);
    return { ok: true, filePath };
  } catch (e) {
    return { error: e.message };
  } finally {
    if (win) win.destroy();
  }
});

// ── IPC: deactivate ───────────────────────────────────
ipcMain.handle("deactivate", async () => {
  clearLicense();
  await server.stop();
  resizeForActivation();
  return { ok: true };
});

// ── Auto-updater ──────────────────────────────────────
// Shared update state — readable by Express via global.updateState
global.updateState = { status: "idle", progress: 0, version: null, error: null };

function setupAutoUpdater() {
  if (!app.isPackaged) return;

  autoUpdater.autoDownload         = false;
  autoUpdater.autoInstallOnAppQuit = true;

  const sendUpdateState = (state) => {
    global.updateState = state;
    mainWindow?.webContents.send("update-state", state);
  };

  autoUpdater.on("update-available", (info) => {
    sendUpdateState({ status: "downloading", progress: 0, version: info.version, error: null });
    autoUpdater.downloadUpdate().catch((e) => {
      sendUpdateState({ status: "error", progress: 0, version: info.version, error: e.message });
    });
  });

  autoUpdater.on("update-not-available", (info) => {
    sendUpdateState({ status: "up-to-date", progress: 0, version: info.version, error: null });
  });

  autoUpdater.on("download-progress", (progress) => {
    const pct = Math.round(progress.percent || 0);
    global.updateState.progress = pct;
    mainWindow?.webContents.send("update-state", { ...global.updateState, progress: pct });
  });

  autoUpdater.on("update-downloaded", (info) => {
    sendUpdateState({ status: "installing", progress: 100, version: info.version, error: null });
    // quitAndInstall(silent=true, forceRunAfter=true) — installs silently and restarts the app
    setTimeout(() => autoUpdater.quitAndInstall(true, true), 3000);
  });

  autoUpdater.on("error", (err) => {
    sendUpdateState({ status: "error", progress: 0, version: null, error: err.message });
    console.error("AutoUpdater:", err.message);
  });

  // Periodic check every 6 hours (no auto-download)
  setTimeout(() => autoUpdater.checkForUpdates().catch(() => {}), 15000);
  setInterval(() => autoUpdater.checkForUpdates().catch(() => {}), 6 * 60 * 60 * 1000);
}

// Called from web panel via POST /api/system/update
global.triggerUpdate = async () => {
  if (!app.isPackaged) return { error: "No disponible en desarrollo" };
  try {
    global.updateState = { status: "checking", progress: 0, version: null, error: null };
    const result = await autoUpdater.checkForUpdates();
    if (!result?.updateInfo) {
      global.updateState = { status: "up-to-date", progress: 0, version: null, error: null };
      return { error: "No hay actualización disponible" };
    }
    return { ok: true, version: result.updateInfo.version };
  } catch (e) {
    global.updateState = { status: "error", progress: 0, version: null, error: e.message };
    return { error: e.message };
  }
};

ipcMain.handle("check-for-update", async () => {
  if (!app.isPackaged) return { dev: true };
  try {
    const result = await autoUpdater.checkForUpdates();
    return { ok: true, version: result?.updateInfo?.version };
  } catch (e) {
    return { error: e.message };
  }
});
