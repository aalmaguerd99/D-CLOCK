const express    = require("express");
const https      = require("https");
const selfsigned = require("selfsigned");
const path       = require("path");
const fs         = require("fs");
const bcrypt     = require("bcryptjs");
const crypto     = require("crypto");
const XLSX       = require("xlsx");
const { LOCAL_PORT, HTTPS_PORT } = require("../config");
const DB         = require("./db");
const PhysicalSync = require("./physicalClockSync");

const app = express();
let serverInstance = null;
let httpsInstance  = null;
let dataDir        = null;
let sseClients     = new Set();

app.use(express.json({ limit: "10mb" })); // allow base64 image uploads
// Serve index.html with no-cache so browser always picks up new version after update
app.get("/", (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.sendFile(path.join(__dirname, "public", "index.html"));
});
app.use(express.static(path.join(__dirname, "public")));
// Serve app icon at /assets/icon.png
app.use("/assets", express.static(path.join(__dirname, "..", "assets")));

app.use((req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,PUT,PATCH,DELETE,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type,x-auth-token,x-device-id,x-nomina-token,x-api-key");
  if (req.method === "OPTIONS") return res.sendStatus(200);
  next();
});

function auth(req, res, next) {
  if (!DB.validateSession(req.headers["x-auth-token"])) {
    return res.status(401).json({ error: "No autorizado" });
  }
  req.username = DB.getSessionUser(req.headers["x-auth-token"]) || "admin";
  next();
}

// Nombre de quien hizo la accion, para la auditoria legal (recordAudit). Si la
// sesion no trae usuario (clave maestra en instalaciones viejas) cae en "admin".
function actorFromReq(req) {
  return req.username || "admin";
}

// Solo la clave maestra puede crear/editar/desactivar otros usuarios.
function masterAuth(req, res, next) {
  const storedUser = DB.getDb().prepare("SELECT value FROM config WHERE key='admin_username'").get()?.value;
  if (req.username !== storedUser) {
    return res.status(403).json({ error: "Solo la clave maestra puede administrar usuarios" });
  }
  next();
}

function broadcast(event, data) {
  const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  sseClients.forEach(c => c.write(msg));
}

// ── Auditoría legal (borrados/ediciones) ──────────────
// Cada borrado deja copia local (nunca se borra de la base, solo se oculta) y se
// intenta subir de inmediato al servidor de licencias (inalterable desde este
// equipo, ver /api/audit/ingest). Si no hay internet, el intervalo de main.js
// (flushAuditOutbox cada minuto) reintenta hasta que se suba.
function recordAudit(entityType, entityId, action, snapshot, performedBy) {
  // La foto de una checada no es lo que exige guardar la ley (solo hora/fecha/estado)
  // y es, por mucho, lo más pesado del registro — se excluye para no inflar el audit_log
  // local ni el del servidor central (compartido entre todos los clientes) con fotos.
  let clean = snapshot;
  if (entityType === "check_in" && snapshot && snapshot.photo) {
    clean = { ...snapshot, photo: undefined };
  }
  try {
    DB.getDb().prepare(
      "INSERT INTO audit_log (entity_type, entity_id, action, snapshot, performed_by) VALUES (?,?,?,?,?)"
    ).run(entityType, entityId, action, JSON.stringify(clean || {}), performedBy || null);
  } catch (e) { console.error("recordAudit:", e.message); }
  flushAuditOutbox().catch(() => {}); // intento inmediato, no bloquea la respuesta
}

async function flushAuditOutbox() {
  const db = DB.getDb();
  const rows = db.prepare("SELECT * FROM audit_log WHERE synced_at IS NULL ORDER BY id LIMIT 50").all();
  if (!rows.length) return;
  const licenseKey = db.prepare("SELECT value FROM config WHERE key='license_key'").get()?.value;
  if (!licenseKey) return;
  const { API_URL } = require("../config");
  const events = rows.map(r => ({
    entity_type: r.entity_type, entity_id: r.entity_id, action: r.action,
    snapshot: JSON.parse(r.snapshot || "{}"), performed_by: r.performed_by, performed_at: r.performed_at,
  }));
  const payload = JSON.stringify({ events });
  await new Promise((resolve, reject) => {
    const req = https.request(`${API_URL}/api/audit/ingest`, {
      method: "POST",
      headers: { "x-license-key": licenseKey, "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) },
    }, (res) => {
      let raw = "";
      res.on("data", d => raw += d);
      res.on("end", () => {
        if (res.statusCode === 200) resolve(); else reject(new Error(`HTTP ${res.statusCode}`));
      });
    });
    req.on("error", reject);
    req.write(payload);
    req.end();
  });
  const now = new Date().toISOString();
  const stmt = db.prepare("UPDATE audit_log SET synced_at=? WHERE id=?");
  const tx = db.transaction(() => { for (const r of rows) stmt.run(now, r.id); });
  tx();
}

// Refresca company_name/razon_social contra el servidor (solo lectura, no activa
// ni toca machine_id) — se llama en cada arranque porque la razón social suele
// configurarse despues de la activación inicial, cuando license.json ya quedó cacheado.
let _lastLicenseRefresh = 0;
async function refreshLicenseInfo() {
  if (Date.now() - _lastLicenseRefresh < 23 * 60 * 60 * 1000) return; // maximo 1 vez al dia
  _lastLicenseRefresh = Date.now();
  const db = DB.getDb();
  const licenseKey = db.prepare("SELECT value FROM config WHERE key='license_key'").get()?.value;
  if (!licenseKey) return;
  const { API_URL } = require("../config");
  const data = await new Promise((resolve, reject) => {
    const req = https.request(`${API_URL}/api/license/info`, {
      method: "GET",
      headers: { "x-license-key": licenseKey },
    }, (res) => {
      let raw = "";
      res.on("data", d => raw += d);
      res.on("end", () => {
        try {
          const parsed = JSON.parse(raw);
          if (res.statusCode !== 200) reject(new Error(parsed.error || `HTTP ${res.statusCode}`));
          else resolve(parsed);
        } catch { reject(new Error("Respuesta inválida del servidor de licencias")); }
      });
    });
    req.on("error", reject);
    req.end();
  });
  const set = (k, v) => db.prepare("INSERT OR REPLACE INTO config VALUES (?,?)").run(k, v ?? "");
  if (data.company_name) set("company_name", data.company_name);
  set("razon_social", data.razon_social || "");
  // Mantiene license.json al dia tambien, para que si la app se reinstala/actualiza
  // sin internet en ese momento, el cache local ya traiga lo mas reciente que se pudo.
  try {
    const licPath = path.join(dataDir, "license.json");
    const lic = JSON.parse(fs.readFileSync(licPath, "utf8"));
    fs.writeFileSync(licPath, JSON.stringify({ ...lic, company_name: data.company_name, razon_social: data.razon_social }, null, 2));
  } catch {}
}

// Retencion de fotos de checada: la ley exige guardar el registro (hora/fecha/estado)
// por años, pero NO la foto — se purga despues de este plazo para no acumular
// decenas/cientos de GB en clientes grandes. El registro en si nunca se toca.
const CHECKIN_PHOTO_RETENTION_DAYS = 180;
let _lastPhotoPurge = 0;
async function purgeOldCheckinPhotos() {
  if (Date.now() - _lastPhotoPurge < 23 * 60 * 60 * 1000) return; // maximo 1 vez al dia
  _lastPhotoPurge = Date.now();
  DB.getDb().prepare(
    "UPDATE check_ins SET photo=NULL WHERE photo IS NOT NULL AND date(timestamp) < date('now', ?)"
  ).run(`-${CHECKIN_PHOTO_RETENTION_DAYS} days`);
}

PhysicalSync.init({ broadcast, computeAttendanceStatus: (...a) => computeAttendanceStatus(...a), nextValidTypes: (...a) => nextValidTypes(...a) });

// Zona horaria efectiva del servidor: usa el override guardado en config si existe,
// si no detecta la del sistema operativo. Antes se asumia siempre America/Mexico_City,
// lo que hacia que clientes en otra zona horaria vieran la hora de CDMX sin importar
// donde estuviera su equipo.
function getTimezone() {
  try {
    const override = DB.getDb()?.prepare("SELECT value FROM config WHERE key='timezone'").get()?.value;
    if (override && override !== 'auto') return override;
  } catch {}
  try {
    const detected = Intl.DateTimeFormat().resolvedOptions().timeZone;
    // 'UTC' casi nunca es la zona real de un cliente (todos en Mexico): si el sistema
    // no detecto bien, UTC descuadra el dia (date() corta 6h antes de medianoche real)
    // y una salida de tarde/noche se registra como entrada por no encontrar "hoy".
    if (detected && detected !== 'UTC') return detected;
  } catch {}
  return 'America/Mexico_City';
}

function nowMX() {
  return new Date().toLocaleString('sv', { timeZone: getTimezone() });
}

// Checada offline: usa la hora del celular al momento de checar, no la de llegada al servidor.
// Se acepta dentro de una ventana razonable (7 dias atras, 10 min adelante por desfase de reloj)
// para evitar que un reloj roto o manipulado genere registros absurdos.
function resolveCheckinTimestamp(clientTimestampIso) {
  if (!clientTimestampIso) return { ts: nowMX(), offline: false };
  const clientDate = new Date(clientTimestampIso);
  if (isNaN(clientDate.getTime())) return { ts: nowMX(), offline: false };
  const diffMs = Date.now() - clientDate.getTime();
  const SEVEN_DAYS = 7 * 24 * 60 * 60 * 1000;
  const TEN_MIN = 10 * 60 * 1000;
  if (diffMs > SEVEN_DAYS || diffMs < -TEN_MIN) return { ts: nowMX(), offline: false };
  return { ts: clientDate.toLocaleString('sv', { timeZone: getTimezone() }), offline: true };
}

// ── Status ────────────────────────────────────────────
app.get("/",           (req, res) => res.redirect("/api/status"));
const APP_VERSION = require('../package.json').version;
app.get("/api/status", (req, res) => res.json({ app: "D-CLOCK", version: APP_VERSION, status: "active", timestamp: new Date().toISOString() }));

// ── Auto-update (triggered desde panel web) ───────────
app.post("/api/system/update", auth, async (req, res) => {
  if (typeof global.triggerUpdate !== "function") {
    return res.status(503).json({ error: "Auto-updater no disponible (modo desarrollo)" });
  }
  const result = await global.triggerUpdate();
  res.json(result);
});

app.get("/api/system/update-status", auth, (req, res) => {
  res.json(global.updateState || { status: "idle", progress: 0, version: null, error: null });
});

// ── Nómina ────────────────────────────────────────────
app.post("/api/nomina/unlock", auth, (req, res) => {
  const { password } = req.body;
  const hash = DB.getDb().prepare("SELECT value FROM config WHERE key='nomina_password_hash'").get()?.value;
  if (!hash || !bcrypt.compareSync(password, hash)) {
    return res.status(401).json({ error: "Contraseña incorrecta" });
  }
  const token = crypto.randomBytes(24).toString("hex");
  DB.getDb().prepare("INSERT OR REPLACE INTO config VALUES ('nomina_session',?)").run(token);
  res.json({ token });
});

function nominaAuth(req, res, next) {
  const token = req.headers["x-nomina-token"];
  if (!token) return res.status(401).json({ error: "Se requiere acceso a nómina" });
  const stored = DB.getDb().prepare("SELECT value FROM config WHERE key='nomina_session'").get()?.value;
  if (token !== stored) return res.status(401).json({ error: "Token de nómina inválido" });
  next();
}

app.post("/api/nomina/reset-password", auth, (req, res) => {
  const plain = DB.resetNominaPassword();
  // Invalidate existing nomina sessions
  DB.getDb().prepare("DELETE FROM config WHERE key='nomina_session'").run();
  res.json({ ok: true, password: plain });
});

app.get("/api/nomina/password", auth, (req, res) => {
  res.json({ password: DB.getNominaPassword() });
});

// Genera una nueva contraseña de admin del panel. Cierra todas las sesiones activas
// (incluida la de quien la genera), asi que el frontend debe mandar al login despues.
app.post("/api/admin/reset-password", auth, (req, res) => {
  const plain = DB.resetAdminPassword();
  res.json({ ok: true, password: plain });
});

// ── Usuarios del sistema (ademas de la clave maestra) ──
// Solo para saber quien hizo cada cambio en la auditoria; solo la clave
// maestra puede crear/desactivar/resetear estos usuarios.
app.get("/api/users", auth, masterAuth, (req, res) => {
  const rows = DB.getDb().prepare("SELECT id, username, display_name, active, created_at, created_by FROM system_users ORDER BY created_at DESC").all();
  res.json(rows);
});

app.post("/api/users", auth, masterAuth, (req, res) => {
  const { username, password, display_name } = req.body;
  if (!username || !password) return res.status(400).json({ error: "username y password requeridos" });
  const db = DB.getDb();
  const storedMaster = db.prepare("SELECT value FROM config WHERE key='admin_username'").get()?.value;
  if (username === storedMaster) return res.status(400).json({ error: "Ese nombre de usuario ya es la clave maestra" });
  try {
    const hash = bcrypt.hashSync(password, 10);
    const r = db.prepare("INSERT INTO system_users (username, password_hash, display_name, created_by) VALUES (?,?,?,?)")
      .run(username, hash, display_name || null, actorFromReq(req));
    res.json({ ok: true, id: r.lastInsertRowid });
  } catch (e) {
    res.status(400).json({ error: e.message.includes("UNIQUE") ? "Ese nombre de usuario ya existe" : e.message });
  }
});

app.put("/api/users/:id", auth, masterAuth, (req, res) => {
  const { password, display_name, active } = req.body;
  const db = DB.getDb();
  const user = db.prepare("SELECT * FROM system_users WHERE id=?").get(req.params.id);
  if (!user) return res.status(404).json({ error: "Usuario no encontrado" });
  if (password) db.prepare("UPDATE system_users SET password_hash=? WHERE id=?").run(bcrypt.hashSync(password, 10), req.params.id);
  if (display_name !== undefined) db.prepare("UPDATE system_users SET display_name=? WHERE id=?").run(display_name || null, req.params.id);
  if (active !== undefined) db.prepare("UPDATE system_users SET active=? WHERE id=?").run(active ? 1 : 0, req.params.id);
  res.json({ ok: true });
});

app.get("/api/nomina/employees", auth, nominaAuth, (req, res) => {
  const db = DB.getDb();
  const rows = db.prepare(`
    SELECT e.id, e.employee_number, e.name, e.last_name, e.department_id, e.photo,
           d.name as department_name,
           COALESCE(pc.monthly_salary, 0) as monthly_salary,
           COALESCE(pc.payment_freq, 'monthly') as payment_freq
    FROM employees e
    LEFT JOIN departments d ON e.department_id = d.id
    LEFT JOIN payroll_config pc ON pc.employee_id = e.id
    WHERE e.active = 1
    ORDER BY e.name, e.last_name
  `).all();
  res.json(rows);
});

app.put("/api/nomina/employees/:id", auth, nominaAuth, (req, res) => {
  const { monthly_salary, payment_freq } = req.body;
  const db = DB.getDb();
  db.prepare(`INSERT INTO payroll_config (employee_id, monthly_salary, payment_freq, updated_at)
    VALUES (?, ?, ?, datetime('now','localtime'))
    ON CONFLICT(employee_id) DO UPDATE SET monthly_salary=excluded.monthly_salary, payment_freq=excluded.payment_freq, updated_at=excluded.updated_at
  `).run(req.params.id, monthly_salary || 0, payment_freq || 'monthly');
  res.json({ ok: true });
});

function computeNominaReport(from, to, freq) {
  const db = DB.getDb();
  let empQuery = `
    SELECT e.id, e.employee_number, e.name, e.last_name,
           e.department_id, d.name as department_name,
           COALESCE(pc.monthly_salary, 0) as monthly_salary,
           COALESCE(pc.payment_freq, 'monthly') as payment_freq
    FROM employees e
    LEFT JOIN departments d ON e.department_id = d.id
    LEFT JOIN payroll_config pc ON pc.employee_id = e.id
    WHERE e.active = 1`;
  if (freq) { empQuery += ` AND COALESCE(pc.payment_freq,'monthly')=?`; }
  empQuery += ` ORDER BY e.name, e.last_name`;
  const employees = freq ? db.prepare(empQuery).all(freq) : db.prepare(empQuery).all();

  // Paid-absent from approved vacation_requests (days in period, excl. worked days)
  const vacPaidStmt = db.prepare(`
    SELECT COALESCE(SUM(
      CAST(MIN(julianday(?), julianday(end_date)) - MAX(julianday(?), julianday(start_date)) + 1 AS INTEGER)
    ), 0) as n
    FROM vacation_requests
    WHERE employee_id=? AND status='approved' AND start_date<=? AND end_date>=?
  `);
  // Paid-absent from schedule assignments (descanso/incapacidad/vacaciones) that had no check-in
  const schedPaidStmt = db.prepare(`
    SELECT COUNT(DISTINCT sa.date) as n
    FROM schedule_assignments sa
    JOIN schedules s ON sa.schedule_id=s.id
    WHERE sa.employee_id=? AND sa.date BETWEEN ? AND ?
    AND s.type IN ('descanso','incapacidad','vacaciones')
    AND NOT EXISTS (
      SELECT 1 FROM check_ins ci
      WHERE ci.employee_id=sa.employee_id AND date(ci.timestamp)=sa.date
    )
  `);

  const rows = employees.map(emp => {
    // Total calendar days in period — must be defined first
    const d1 = new Date(from + 'T12:00:00');
    const d2 = new Date(to + 'T12:00:00');
    const totalDays = Math.round((d2 - d1) / (24 * 3600 * 1000)) + 1;

    // Days with at least one check-in
    const workedDays = db.prepare(`
      SELECT COUNT(DISTINCT date(timestamp)) as n FROM check_ins
      WHERE employee_id=? AND date(timestamp) BETWEEN ? AND ?
    `).get(emp.id, from, to)?.n || 0;

    // Paid absent days: vacation_requests + schedule (descanso/incapacidad/vacaciones)
    const vacDays  = vacPaidStmt.get(to, from, emp.id, to, from)?.n || 0;
    const schedDays = schedPaidStmt.get(emp.id, from, to)?.n || 0;
    // Cap at actual absent days to prevent double-counting
    const paidLeaveDays = Math.min(vacDays + schedDays, totalDays - workedDays);

    // Effective paid days = worked + approved leave (capped at totalDays)
    const paidDays = Math.min(workedDays + paidLeaveDays, totalDays);
    const absences = totalDays - paidDays;

    // Art.89 LFT: salario diario = mensual/30. El pago del período se prorratea por
    // los días calendario reales del rango (from..to), sin importar la frecuencia de
    // pago declarada — así un rango que abarca varios ciclos (ej. un mes completo
    // para alguien semanal) paga todos los días, no un ciclo fijo de más/de menos.
    const dailySalary = parseFloat((emp.monthly_salary / 30).toFixed(2));
    const periodBase = parseFloat((dailySalary * totalDays).toFixed(2));
    const earnedSalary = Math.max(0, parseFloat((periodBase - dailySalary * absences).toFixed(2)));
    const periodSalary = periodBase;
    const deductions = parseFloat((periodSalary - earnedSalary).toFixed(2));

    return {
      ...emp,
      worked_days: workedDays,
      leave_days: paidLeaveDays,
      total_days: totalDays,
      absences,
      daily_salary: parseFloat(dailySalary.toFixed(2)),
      period_salary: periodSalary,
      earned_salary: earnedSalary,
      deductions,
      net_salary: earnedSalary,
    };
  });
  return { from, to, rows, total_net: rows.reduce((s, r) => s + r.net_salary, 0) };
}

app.get("/api/nomina/report", auth, nominaAuth, (req, res) => {
  const { from, to, freq } = req.query;
  if (!from || !to) return res.status(400).json({ error: "from y to requeridos" });
  res.json(computeNominaReport(from, to, freq));
});

// ── Payroll payments ──────────────────────────────────
app.get("/api/payroll/payments", auth, nominaAuth, (req, res) => {
  const { from, to } = req.query;
  if (!from || !to) return res.status(400).json({ error: "from y to requeridos" });
  const rows = DB.getDb().prepare(
    "SELECT pp.*, e.name, e.last_name FROM payroll_payments pp JOIN employees e ON e.id=pp.employee_id WHERE pp.deleted_at IS NULL AND pp.period_from <= ? AND pp.period_to >= ? ORDER BY pp.payment_date ASC"
  ).all(to, from);
  res.json(rows);
});

app.post("/api/payroll/payments", auth, nominaAuth, (req, res) => {
  const { payments } = req.body;
  if (!Array.isArray(payments) || !payments.length) return res.status(400).json({ error: "payments[] requerido" });
  const today = nowMX().slice(0, 10);
  const db = DB.getDb();
  const stmt = db.prepare("INSERT INTO payroll_payments (employee_id,period_from,period_to,payment_date,amount,payment_freq) VALUES (?,?,?,?,?,?)");
  const ids = [];
  db.transaction(() => {
    for (const p of payments) {
      const exists = db.prepare("SELECT id FROM payroll_payments WHERE employee_id=? AND period_from=? AND period_to=? AND deleted_at IS NULL").get(p.employee_id, p.period_from, p.period_to);
      if (!exists) {
        const r = stmt.run(p.employee_id, p.period_from, p.period_to, today, p.amount || 0, p.payment_freq || null);
        ids.push(r.lastInsertRowid);
      }
    }
  })();
  res.json({ ok: true, inserted: ids.length });
});

app.delete("/api/payroll/payments/:id", auth, nominaAuth, (req, res) => {
  const db = DB.getDb();
  const row = db.prepare("SELECT * FROM payroll_payments WHERE id=? AND deleted_at IS NULL").get(req.params.id);
  if (!row) return res.status(404).json({ error: "Registro no encontrado" });
  db.prepare("UPDATE payroll_payments SET deleted_at=datetime('now','localtime'), deleted_by=? WHERE id=?").run(actorFromReq(req), req.params.id);
  recordAudit("payroll_payment", row.id, "delete", row, actorFromReq(req));
  res.json({ ok: true });
});

app.post("/api/standby", auth, (req, res) => {
  const { employee_id, date, status, notes } = req.body;
  if (!employee_id || !date) return res.status(400).json({ error: "employee_id y date requeridos" });
  const db = DB.getDb();
  if (status === 'disponible') {
    db.prepare("DELETE FROM standby_records WHERE employee_id=? AND date=?").run(employee_id, date);
  } else {
    db.prepare("INSERT OR REPLACE INTO standby_records (employee_id,date,status,notes) VALUES (?,?,?,?)").run(employee_id, date, 'no_disponible', notes || null);
  }
  res.json({ ok: true });
});

app.get("/api/config/payroll", auth, (req, res) => {
  const period_type = DB.getDb().prepare("SELECT value FROM config WHERE key='payroll_period_type'").get()?.value || 'calendar';
  res.json({ period_type });
});

app.post("/api/config/payroll", auth, (req, res) => {
  const { period_type } = req.body;
  if (!['calendar', 'friday'].includes(period_type)) return res.status(400).json({ error: 'Tipo inválido' });
  DB.getDb().prepare("INSERT OR REPLACE INTO config VALUES ('payroll_period_type',?)").run(period_type);
  res.json({ ok: true });
});

// ── Día en que empieza la semana laboral (configurable por empresa) ──
// La mayoria de clientes usa semana Lun-Dom (CDC), pero algunos (Testal) manejan
// Dom-Sab. Afecta como se agrupan los reportes/horarios "de esta semana".
function getWeekStart() {
  const v = DB.getDb().prepare("SELECT value FROM config WHERE key='week_start'").get()?.value;
  return v === 'domingo' ? 0 : 1; // 0=Domingo, 1=Lunes (default)
}

app.get("/api/config/week-start", auth, (req, res) => {
  const stored = DB.getDb().prepare("SELECT value FROM config WHERE key='week_start'").get()?.value || 'lunes';
  res.json({ week_start: stored });
});

app.post("/api/config/week-start", auth, (req, res) => {
  const { week_start } = req.body;
  if (!['lunes', 'domingo'].includes(week_start)) return res.status(400).json({ error: 'Valor inválido' });
  DB.getDb().prepare("INSERT OR REPLACE INTO config VALUES ('week_start',?)").run(week_start);
  res.json({ ok: true });
});

// ── Jornada maxima legal (horas/dia) — bloquea marcar otra entrada si ya se cubrio ──
app.get("/api/config/max-daily-hours", auth, (req, res) => {
  res.json({ max_daily_hours: getMaxDailyHours(DB.getDb()) });
});

app.post("/api/config/max-daily-hours", auth, (req, res) => {
  const hours = Number(req.body.max_daily_hours);
  if (!(hours > 0 && hours <= 24)) return res.status(400).json({ error: "Valor inválido (1-24)" });
  DB.getDb().prepare("INSERT OR REPLACE INTO config VALUES ('max_daily_hours',?)").run(String(hours));
  res.json({ ok: true });
});

// ── RFC o registro patronal del empleador (Cuarta, fraccion II de la ley de
// registro electronico de jornada): se exige en el registro, ademas de
// razon_social/company_name que ya vienen del servidor de licencias.
app.get("/api/config/company-rfc", auth, (req, res) => {
  res.json({ company_rfc: DB.getDb().prepare("SELECT value FROM config WHERE key='company_rfc'").get()?.value || "" });
});
app.post("/api/config/company-rfc", auth, (req, res) => {
  const value = String(req.body.company_rfc || "").trim().toUpperCase();
  DB.getDb().prepare("INSERT OR REPLACE INTO config VALUES ('company_rfc',?)").run(value);
  res.json({ ok: true });
});

// ── Vale de despensa (opcional): dias trabajados x tarifa diaria ──
app.get("/api/config/vale-despensa", auth, (req, res) => {
  const db = DB.getDb();
  const enabled = db.prepare("SELECT value FROM config WHERE key='vale_despensa_enabled'").get()?.value === '1';
  const rate = Number(db.prepare("SELECT value FROM config WHERE key='vale_despensa_rate'").get()?.value || 0);
  res.json({ enabled, rate });
});
app.post("/api/config/vale-despensa", auth, (req, res) => {
  const { enabled, rate } = req.body;
  const db = DB.getDb();
  db.prepare("INSERT OR REPLACE INTO config VALUES ('vale_despensa_enabled',?)").run(enabled ? '1' : '0');
  db.prepare("INSERT OR REPLACE INTO config VALUES ('vale_despensa_rate',?)").run(String(Number(rate) || 0));
  res.json({ ok: true });
});

// ── Zona horaria del servidor ─────────────────────────
// 'auto' (default) usa la del sistema operativo del equipo donde corre D-CLOCK;
// un override explicito sirve para los casos raros donde el equipo esta mal configurado,
// o donde el servidor esta instalado en un lugar distinto a donde trabaja la gente.
app.get("/api/config/timezone", auth, (req, res) => {
  const stored = DB.getDb().prepare("SELECT value FROM config WHERE key='timezone'").get()?.value || 'auto';
  res.json({ timezone: stored, effective: getTimezone() });
});

// Diferencia en minutos entre una zona horaria y UTC, en un instante dado.
function tzOffsetMinutes(tz, atDate = new Date()) {
  const utcDate = new Date(atDate.toLocaleString('en-US', { timeZone: 'UTC' }));
  const tzDate  = new Date(atDate.toLocaleString('en-US', { timeZone: tz }));
  return Math.round((tzDate - utcDate) / 60000);
}

app.post("/api/config/timezone", auth, (req, res) => {
  const { timezone, recalculate } = req.body;
  const db = DB.getDb();
  const previousEffective = getTimezone();
  db.prepare("INSERT OR REPLACE INTO config VALUES ('timezone',?)").run(timezone || 'auto');
  const newEffective = getTimezone();

  let recalculated = null;
  if (recalculate && previousEffective !== newEffective) {
    const deltaMin = tzOffsetMinutes(newEffective) - tzOffsetMinutes(previousEffective);
    if (deltaMin !== 0) {
      const cutoff = nowMX();
      const modifier = `${deltaMin >= 0 ? '+' : ''}${deltaMin} minutes`;
      const affected = db.prepare("SELECT id, type, timestamp, employee_id FROM check_ins WHERE timestamp < ?").all(cutoff);
      const shift = db.prepare("UPDATE check_ins SET timestamp = datetime(timestamp, ?) WHERE id = ?");
      const allScheds = db.prepare("SELECT * FROM schedules").all();
      const updateStatus = db.prepare("UPDATE check_ins SET attendance_status=?, detected_schedule_id=? WHERE id=?");
      for (const row of affected) {
        shift.run(modifier, row.id);
        if (row.type === 'entrada') {
          const newTs = db.prepare("SELECT timestamp FROM check_ins WHERE id=?").get(row.id).timestamp;
          const { scheds } = detectionScopeFor(db, row.employee_id, newTs.slice(0, 10), allScheds);
          const detected = detectShift(newTs, scheds);
          if (detected) {
            const status = calcAttendanceStatus(detected.delta, detected.shift.tolerance_minutes, detected.shift.falta_minutes);
            updateStatus.run(status, detected.shift.id, row.id);
          }
        }
      }
      recalculated = { count: affected.length, delta_minutes: deltaMin };
    }
  }

  res.json({ ok: true, effective: newEffective, recalculated });
});

// ── Team transfers ────────────────────────────────────
app.get("/api/transfers", auth, (req, res) => {
  const { status, employee_id } = req.query;
  let sql = `SELECT t.*, e.name as emp_name, e.last_name as emp_last,
    ft.name as from_team_name, tt.name as to_team_name,
    rb.name as req_by_name, rb.last_name as req_by_last
    FROM team_transfers t
    JOIN employees e ON t.employee_id = e.id
    LEFT JOIN teams ft ON t.from_team_id = ft.id
    JOIN teams tt ON t.to_team_id = tt.id
    LEFT JOIN employees rb ON t.requested_by = rb.id
    WHERE 1=1`;
  const params = [];
  if (status) { sql += " AND t.status=?"; params.push(status); }
  if (employee_id) { sql += " AND t.employee_id=?"; params.push(employee_id); }
  sql += " ORDER BY t.requested_at DESC LIMIT 100";
  res.json(DB.getDb().prepare(sql).all(...params));
});

app.post("/api/transfers", auth, (req, res) => {
  const { employee_id, to_team_id, notes, force } = req.body;
  const db = DB.getDb();
  if (!db.prepare("SELECT id FROM employees WHERE id=?").get(employee_id))
    return res.status(404).json({ error: "Empleado no encontrado" });

  const fromTeam = db.prepare("SELECT team_id FROM team_members WHERE employee_id=? LIMIT 1").get(employee_id);
  const from_team_id = fromTeam?.team_id || null;
  const status = force ? 'forced' : 'pending';

  const r = db.prepare(`INSERT INTO team_transfers (employee_id, from_team_id, to_team_id, requested_by, status, notes)
    VALUES (?,?,?,?,?,?)`).run(employee_id, from_team_id, to_team_id, req.body.requested_by || null, status, notes || null);

  if (force) {
    if (from_team_id) db.prepare("DELETE FROM team_members WHERE employee_id=? AND team_id=?").run(employee_id, from_team_id);
    db.prepare("INSERT OR IGNORE INTO team_members (team_id, employee_id) VALUES (?,?)").run(to_team_id, employee_id);
    db.prepare("UPDATE team_transfers SET resolved_at=datetime('now','localtime') WHERE id=?").run(r.lastInsertRowid);
  }
  res.json({ id: r.lastInsertRowid, status });
});

app.put("/api/transfers/:id/:action", auth, (req, res) => {
  const { action } = req.params;
  const db = DB.getDb();
  const t = db.prepare("SELECT * FROM team_transfers WHERE id=?").get(req.params.id);
  if (!t) return res.status(404).json({ error: "Transferencia no encontrada" });
  if (action === 'confirm') {
    db.prepare("UPDATE team_transfers SET status='confirmed', confirmed_by=?, resolved_at=datetime('now','localtime') WHERE id=?")
      .run(req.body.confirmed_by || null, t.id);
    if (t.from_team_id) db.prepare("DELETE FROM team_members WHERE employee_id=? AND team_id=?").run(t.employee_id, t.from_team_id);
    db.prepare("INSERT OR IGNORE INTO team_members (team_id, employee_id) VALUES (?,?)").run(t.to_team_id, t.employee_id);
  } else if (action === 'reject') {
    db.prepare("UPDATE team_transfers SET status='rejected', resolved_at=datetime('now','localtime') WHERE id=?").run(t.id);
  }
  res.json({ ok: true });
});

// ── Absence notes ─────────────────────────────────────
app.get("/api/absence-notes", auth, (req, res) => {
  const { employee_id, date, from, to } = req.query;
  let sql = `SELECT n.*, e.name as emp_name, e.last_name as emp_last,
    a.name as added_by_name, a.last_name as added_by_last
    FROM absence_notes n
    JOIN employees e ON n.employee_id = e.id
    LEFT JOIN employees a ON n.added_by = a.id
    WHERE n.deleted_at IS NULL`;
  const params = [];
  if (employee_id) { sql += " AND n.employee_id=?"; params.push(employee_id); }
  if (date) { sql += " AND n.date=?"; params.push(date); }
  if (from && to) { sql += " AND n.date BETWEEN ? AND ?"; params.push(from, to); }
  sql += " ORDER BY n.date DESC, n.created_at DESC LIMIT 200";
  res.json(DB.getDb().prepare(sql).all(...params));
});

app.post("/api/absence-notes", auth, (req, res) => {
  const { employee_id, date, note, added_by } = req.body;
  if (!employee_id || !date || !note) return res.status(400).json({ error: "employee_id, date y note requeridos" });
  const r = DB.getDb().prepare("INSERT INTO absence_notes (employee_id,date,note,added_by) VALUES (?,?,?,?)")
    .run(employee_id, date, note, added_by || null);
  res.json({ id: r.lastInsertRowid });
});

app.put("/api/absence-notes/:id/status", auth, (req, res) => {
  const { status } = req.body;
  if (!['pending','accepted','rejected'].includes(status))
    return res.status(400).json({ error: "status inválido" });
  DB.getDb().prepare("UPDATE absence_notes SET status=? WHERE id=?").run(status, req.params.id);
  res.json({ ok: true });
});

app.delete("/api/absence-notes/:id", auth, (req, res) => {
  const db = DB.getDb();
  const row = db.prepare("SELECT * FROM absence_notes WHERE id=? AND deleted_at IS NULL").get(req.params.id);
  if (!row) return res.status(404).json({ error: "Registro no encontrado" });
  db.prepare("UPDATE absence_notes SET deleted_at=datetime('now','localtime'), deleted_by=? WHERE id=?").run(actorFromReq(req), req.params.id);
  recordAudit("absence_note", row.id, "delete", row, actorFromReq(req));
  res.json({ ok: true });
});

// ── Info pública (para app móvil) ─────────────────────
app.get("/api/info", (req, res) => {
  const db = DB.getDb();
  const company_name = db.prepare("SELECT value FROM config WHERE key='company_name'").get()?.value || "D-CLOCK";
  const razon_social = db.prepare("SELECT value FROM config WHERE key='razon_social'").get()?.value || null;
  const company_rfc  = db.prepare("SELECT value FROM config WHERE key='company_rfc'").get()?.value || null;
  const logo         = db.prepare("SELECT value FROM config WHERE key='company_logo'").get()?.value || null;
  const historyLimitRaw = db.prepare("SELECT value FROM config WHERE key='employee_history_limit_days'").get()?.value;
  const history_limit_days = historyLimitRaw ? Number(historyLimitRaw) : null; // null = sin límite
  res.json({ company_name, razon_social, company_rfc, logo, version: APP_VERSION, port: LOCAL_PORT, https_port: HTTPS_PORT, history_limit_days });
});

app.get("/api/config/history-limit", auth, (req, res) => {
  const v = DB.getDb().prepare("SELECT value FROM config WHERE key='employee_history_limit_days'").get()?.value;
  res.json({ history_limit_days: v ? Number(v) : null });
});

app.post("/api/config/history-limit", auth, (req, res) => {
  const { history_limit_days } = req.body;
  const db = DB.getDb();
  if (history_limit_days == null || history_limit_days === '') {
    db.prepare("DELETE FROM config WHERE key='employee_history_limit_days'").run();
  } else {
    const n = Number(history_limit_days);
    if (!Number.isInteger(n) || n < 1) return res.status(400).json({ error: "Debe ser un número entero mayor a 0" });
    db.prepare("INSERT OR REPLACE INTO config VALUES ('employee_history_limit_days',?)").run(String(n));
  }
  res.json({ ok: true });
});

app.get("/api/logo/app", (req, res) => {
  try {
    const data = fs.readFileSync(path.join(__dirname, '../assets/icon.png'));
    res.json({ base64: 'data:image/png;base64,' + data.toString('base64') });
  } catch { res.json({ base64: null }); }
});

// Sirve logos como imagen binaria (para Excel que no renderiza data URIs)
app.get("/logo/dclock", (req, res) => {
  try {
    const data = fs.readFileSync(path.join(__dirname, '../assets/icon.png'));
    res.setHeader('Content-Type','image/png');
    res.setHeader('Access-Control-Allow-Origin','*');
    res.send(data);
  } catch { res.status(404).end(); }
});

app.get("/logo/company", (req, res) => {
  try {
    const raw = DB.getDb().prepare("SELECT value FROM config WHERE key='company_logo'").get()?.value;
    if (!raw) return res.status(404).end();
    const m = raw.match(/^data:(image\/[a-z+]+);base64,(.+)$/);
    if (!m) return res.status(404).end();
    res.setHeader('Content-Type', m[1]);
    res.setHeader('Access-Control-Allow-Origin','*');
    res.send(Buffer.from(m[2], 'base64'));
  } catch { res.status(404).end(); }
});

// ── Auth móvil (empleado: número + PIN) ───────────────
app.post("/api/mobile/auth", (req, res) => {
  const { employee_number, pin } = req.body;
  if (!employee_number || !pin) return res.status(400).json({ error: "Datos requeridos" });
  const emp = DB.getDb().prepare(`
    SELECT e.id, e.employee_number, e.name, e.last_name, e.photo, e.active,
           e.email, e.phone, e.rfc, e.curp, e.nss, e.birth_date, e.gender, e.address,
           e.department_id, e.area_id, e.job_title_id, e.schedule_id, e.geofence_id,
           e.is_admin, e.face_descriptor,
           d.name AS department_name, a.name AS area_name, j.name AS job_title_name,
           s.name AS schedule_name
    FROM employees e
    LEFT JOIN departments  d ON e.department_id  = d.id
    LEFT JOIN areas        a ON e.area_id         = a.id
    LEFT JOIN job_titles   j ON e.job_title_id    = j.id
    LEFT JOIN schedules    s ON e.schedule_id     = s.id
    WHERE e.employee_number = ? AND e.pin = ? AND e.active = 1
  `).get(employee_number.trim(), pin.trim());
  if (!emp) return res.status(401).json({ error: "Número de empleado o PIN incorrecto" });
  const today = new Date().toLocaleDateString('en-CA', { timeZone: getTimezone() });
  const last  = DB.getDb().prepare(
    "SELECT type, timestamp FROM check_ins WHERE employee_id=? AND date(timestamp)=? ORDER BY timestamp DESC LIMIT 1"
  ).get(emp.id, today);
  const isTeamAdmin = !!(DB.getDb().prepare("SELECT 1 FROM teams WHERE admin_id=?").get(emp.id));
  const { face_descriptor, ...empData } = emp;
  res.json({ ok: true, employee: { ...empData, has_face: !!face_descriptor, is_team_admin: isTeamAdmin }, last_checkin: last || null });
});

// ── Tipos de checada: la base guarda en español (entrada/salida/inicio_descanso/
// fin_descanso), la app movil habla en ingles corto (in/out/break_start/break_end) ──
const CHECKIN_TYPE_TO_CLIENT = { entrada: "in", salida: "out", inicio_descanso: "break_start", fin_descanso: "break_end" };
const CHECKIN_TYPE_FROM_CLIENT = { in: "entrada", out: "salida", break_start: "inicio_descanso", break_end: "fin_descanso" };
function toClientType(dbType) { return CHECKIN_TYPE_TO_CLIENT[dbType] || dbType; }
function toDbType(clientType) { return CHECKIN_TYPE_FROM_CLIENT[clientType] || clientType; }

// ── Checkins de hoy para empleado (móvil) ────────────
app.get("/api/mobile/checkins/today", (req, res) => {
  const { employee_id, date } = req.query;
  if (!employee_id) return res.status(400).json({ error: "employee_id requerido" });
  const targetDate = date || new Date().toLocaleDateString('en-CA', { timeZone: getTimezone() });
  // Limite de historial configurable por el admin: un empleado no debe poder navegar
  // mas atras de lo que la empresa decide (ej. 30 dias), aunque pida la fecha directo.
  const limitRaw = DB.getDb().prepare("SELECT value FROM config WHERE key='employee_history_limit_days'").get()?.value;
  if (limitRaw && date) {
    const oldestAllowed = new Date(nowMX().replace(' ', 'T'));
    oldestAllowed.setDate(oldestAllowed.getDate() - Number(limitRaw));
    const oldestStr = `${oldestAllowed.getFullYear()}-${String(oldestAllowed.getMonth()+1).padStart(2,'0')}-${String(oldestAllowed.getDate()).padStart(2,'0')}`;
    if (date < oldestStr) return res.status(403).json({ error: "fuera_de_limite_historial", limit_days: Number(limitRaw) });
  }
  const rows = DB.getDb().prepare(`
    SELECT ci.id, ci.type, ci.timestamp, ci.latitude, ci.longitude, ci.photo, ci.face_verified,
           g.name AS geofence_name
    FROM check_ins ci
    LEFT JOIN geofences g ON g.id = ci.geofence_id
    WHERE ci.employee_id = ? AND date(ci.timestamp) = ?
    ORDER BY ci.timestamp ASC
  `).all(employee_id, targetDate);
  res.json(rows.map(r => ({ ...r, type: toClientType(r.type) })));
});

function faceDistance(d1, d2) {
  if (!d1 || !d2 || d1.length !== d2.length) return Infinity;
  return Math.sqrt(d1.reduce((sum, v, i) => sum + (v - d2[i]) ** 2, 0));
}

function haversineM(lat1, lon1, lat2, lon2) {
  const R = 6371000, toRad = x => x * Math.PI / 180;
  const dLat = toRad(lat2 - lat1), dLon = toRad(lon2 - lon1);
  const a = Math.sin(dLat/2)**2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon/2)**2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function timeToMins(t) {
  if (!t || t === '00:00') return null;
  const [h, m] = t.split(':').map(Number);
  return h * 60 + m;
}

function detectShift(checkinTimestamp, allSchedules) {
  const d = new Date(checkinTimestamp.replace(' ', 'T'));
  const checkinMins = d.getHours() * 60 + d.getMinutes();
  const workShifts = allSchedules.filter(s => s.type === 'trabajo' && timeToMins(s.check_in_time));
  let best = null, bestAbs = Infinity;
  for (const shift of workShifts) {
    const shiftMins = timeToMins(shift.check_in_time);
    const falta = shift.falta_minutes || 60;
    const delta = checkinMins - shiftMins;
    if (delta >= -90 && delta <= falta) {
      const abs = Math.abs(delta);
      if (abs < bestAbs) { bestAbs = abs; best = { shift, delta }; }
    }
  }
  return best;
}

function calcAttendanceStatus(delta, tolerance, faltaMins) {
  if (tolerance == null) return 'a_tiempo';        // sin retardo: cualquier check-in = presente
  if (delta <= tolerance) return 'a_tiempo';
  if (faltaMins == null) return 'retardo';          // retardo sin falta: nunca convierte a falta
  if (delta <= faltaMins) return 'retardo';
  return 'falta';
}

// Horario vigente del empleado para una fecha dada: override de ese día si existe, si no su horario por defecto
function getActiveSchedule(db, employeeId, dateStr) {
  const override = db.prepare(
    `SELECT s.* FROM schedule_assignments sa JOIN schedules s ON sa.schedule_id=s.id WHERE sa.employee_id=? AND sa.date=?`
  ).get(employeeId, dateStr);
  if (override) return override;
  return db.prepare(
    `SELECT s.* FROM employees e JOIN schedules s ON e.schedule_id=s.id WHERE e.id=?`
  ).get(employeeId);
}

// "Horario automático": un horario-contenedor (type='auto_grupo') que agrupa varios turnos
// reales (group_shift_ids). No tiene su propia hora de entrada — el turno concreto se
// detecta solo, por checada, con detectShift() mas abajo.
function groupMemberShifts(groupSchedule, allScheds) {
  if (!groupSchedule || groupSchedule.type !== 'auto_grupo') return null;
  let ids = [];
  try { ids = JSON.parse(groupSchedule.group_shift_ids || '[]'); } catch {}
  return allScheds.filter(s => ids.includes(s.id));
}

// Que turnos comparar al detectar el mas cercano para una checada de entrada: si el horario
// vigente del empleado ese dia es un grupo automatico, solo contra los turnos de ESE grupo
// (no contra todos los turnos de la empresa) — asi un empleado de otro departamento con un
// turno fijo parecido no cuenta como "coincidencia", y tampoco se marca falsa "desviación".
function detectionScopeFor(db, employeeId, dateStr, allScheds) {
  const active = getActiveSchedule(db, employeeId, dateStr);
  const members = active ? groupMemberShifts(active, allScheds) : null;
  return { active, scheds: members || allScheds };
}

// ── Geocerca: compartido por checkin movil normal y checador fisico (kiosko) ──
// El GPS de celular (sobre todo en modo "Balanced"/red, usado para que no tarde en
// interiores) puede tener 30-100m+ de margen de error. Sin este colchón, empleados
// parados dentro del area real quedaban marcados como "fuera de geocerca".
const GPS_BUFFER_CAP_M = 120;
const GPS_BUFFER_DEFAULT_M = 30; // celulares con app vieja que no mandan accuracy
function resolveGeofence(db, lat, lng, accuracy) {
  if (lat == null || lng == null) return { geofence_id: null, geofence_name: null };
  const gpsBuffer = Math.min(Number(accuracy) > 0 ? Number(accuracy) : GPS_BUFFER_DEFAULT_M, GPS_BUFFER_CAP_M);
  const geos = db.prepare("SELECT id, name, latitude, longitude, radius_meters FROM geofences WHERE active=1").all();
  for (const gf of geos) {
    if (haversineM(lat, lng, gf.latitude, gf.longitude) <= gf.radius_meters + gpsBuffer) {
      return { geofence_id: gf.id, geofence_name: gf.name };
    }
  }
  return { geofence_id: null, geofence_name: null };
}

// true si el horario del empleado exige geocerca y no esta dentro de ninguna
function geofenceRequiredAndMissing(db, employeeId, geofence_id) {
  const activeSched = getActiveSchedule(db, employeeId, nowMX().slice(0, 10));
  return !!(activeSched && activeSched.require_geofence && !geofence_id);
}

// ── Jornada maxima legal: no dejar marcar otra entrada si el empleado ya
// cubrio el limite de horas del dia (configurable, config.max_daily_hours) ──
function getMaxDailyHours(db) {
  const v = Number(db.prepare("SELECT value FROM config WHERE key='max_daily_hours'").get()?.value);
  return v > 0 ? v : 12;
}
// Suma las horas entre cada par entrada→salida del dia (no cuenta descansos aparte,
// una jornada abierta sin salida aun no cuenta porque no se sabe cuando terminara).
function getWorkedHoursToday(db, employeeId, dateStr) {
  const rows = db.prepare(
    "SELECT type, timestamp FROM check_ins WHERE employee_id=? AND date(timestamp)=? AND deleted_at IS NULL AND type IN ('entrada','salida') ORDER BY timestamp ASC"
  ).all(employeeId, dateStr);
  let totalMs = 0, openEntrada = null;
  for (const r of rows) {
    if (r.type === 'entrada') openEntrada = r.timestamp;
    else if (r.type === 'salida' && openEntrada) {
      totalMs += new Date(r.timestamp.replace(' ', 'T')) - new Date(openEntrada.replace(' ', 'T'));
      openEntrada = null;
    }
  }
  return totalMs / 3600000;
}
// true si marcar una nueva entrada excederia la jornada maxima legal del dia
function dailyHoursLimitReached(db, employeeId, ts) {
  const dateStr = (ts || nowMX()).slice(0, 10);
  return getWorkedHoursToday(db, employeeId, dateStr) >= getMaxDailyHours(db);
}

// ── Aviso de privacidad de datos biometricos ──────────
// La ley de registro electronico de jornada laboral (DOF 16/12/2026, Decima)
// exige informar al trabajador, antes de usar su rostro como mecanismo de
// identificacion, la existencia y caracteristicas del tratamiento de ese dato.
// Se bloquea el primer registro facial de cada empleado hasta que lo acepte
// (el checador/kiosko vuelve a intentar solo despues de llamar /accept).
const PRIVACY_NOTICE_TEXT = "AVISO DE PRIVACIDAD — DATOS BIOMETRICOS\n\n" +
  "Para registrar tu entrada y salida, este sistema usa reconocimiento facial, un dato personal sensible. " +
  "Tu rostro se compara contra la foto registrada por tu empleador unicamente para identificarte y marcar tu asistencia; " +
  "no se usa para ningun otro fin. La informacion de tus checadas se conserva conforme a la ley y puedes solicitar " +
  "su consulta o correccion con tu empleador. Al aceptar, confirmas que recibiste este aviso.";

function requiresPrivacyNotice(employeeRow) {
  return !employeeRow?.privacy_notice_accepted_at;
}

app.get("/api/privacy-notice", (req, res) => {
  res.json({ text: PRIVACY_NOTICE_TEXT });
});

app.post("/api/privacy-notice/accept", (req, res) => {
  const { employee_id } = req.body;
  if (!employee_id) return res.status(400).json({ error: "employee_id_requerido" });
  const db = DB.getDb();
  const emp = db.prepare("SELECT id, name, last_name FROM employees WHERE id=?").get(employee_id);
  if (!emp) return res.status(404).json({ error: "empleado_no_encontrado" });
  const ts = nowMX();
  db.prepare("UPDATE employees SET privacy_notice_accepted_at=? WHERE id=?").run(ts, employee_id);
  recordAudit("employee", employee_id, "privacy_notice_accepted", { accepted_at: ts },
    [emp.name, emp.last_name].filter(Boolean).join(" ") || `empleado:${employee_id}`);
  res.json({ ok: true, accepted_at: ts });
});

// ── Registrar checkin desde móvil ────────────────────
app.post("/api/mobile/checkin", async (req, res) => {
  const { employee_id, type, lat, lng, accuracy = null, photo = null, client_id = null, client_timestamp = null } = req.body;
  if (!employee_id || !["in", "out", "break_start", "break_end"].includes(type))
    return res.status(400).json({ error: "Datos requeridos" });

  const db = DB.getDb();
  const emp = db.prepare("SELECT id, face_descriptor, privacy_notice_accepted_at FROM employees WHERE id=? AND active=1").get(employee_id);
  if (!emp) return res.status(404).json({ error: "Empleado no encontrado" });

  // ── Idempotencia: si ya se registro esta checada (reintento de la cola offline), regresar la existente ──
  if (client_id) {
    const existing = db.prepare("SELECT id, type, timestamp FROM check_ins WHERE client_id=?").get(client_id);
    if (existing) {
      const geo = db.prepare(`
        SELECT g.name FROM check_ins ci LEFT JOIN geofences g ON g.id=ci.geofence_id WHERE ci.id=?
      `).get(existing.id);
      return res.json({
        id: existing.id, type: toClientType(existing.type), timestamp: existing.timestamp,
        geofence_name: geo?.name || null, already: true,
      });
    }
  }

  // ── Ubicación obligatoria ──────────────────────────
  if (lat == null || lng == null) {
    return res.status(400).json({
      error: "location_required",
      message: "Activa la ubicación en Configuración para poder registrar tu asistencia.",
    });
  }

  // ── El tipo mandado por el celular debe ser una accion valida dado el ultimo registro ──
  // de ESE dia (a diferencia del kiosko/checador de escritorio, este endpoint antes confiaba
  // ciegamente en el "type" que mandaba el celular — si el estado local del celular quedaba
  // desactualizado (cache vieja, offline, red lenta) registraba una salida como entrada sin
  // avisar. Aqui se recalcula del lado del servidor y se rechaza si no cuadra.
  // Usa la fecha de client_timestamp (no "hoy" del servidor): una checada offline sincronizada
  // despues debe validarse contra el dia en que realmente ocurrio, no el dia en que se subio.
  const { ts: resolvedTs, offline: resolvedOffline } = resolveCheckinTimestamp(client_timestamp);
  const dayForValidation = resolvedTs.slice(0, 10);
  const lastForValidation = db.prepare(
    "SELECT type FROM check_ins WHERE employee_id=? AND date(timestamp)=? AND timestamp<? ORDER BY timestamp DESC LIMIT 1"
  ).get(employee_id, dayForValidation, resolvedTs);
  const validTypesForEmp = nextValidTypes(lastForValidation ? lastForValidation.type : null);
  if (!validTypesForEmp.includes(toDbType(type))) {
    return res.status(409).json({
      error: "estado_desactualizado",
      message: "Tu checada mas reciente no coincide con lo que tiene el servidor. Vuelve a abrir la app e intenta de nuevo.",
      valid_types: validTypesForEmp.map(toClientType),
    });
  }

  // ── Verificación facial (no bloquea, solo registra resultado) ────
  let face_verified = null;
  if (emp.face_descriptor) {
    face_verified = 0;
    if (photo) {
      try {
        const stored = JSON.parse(emp.face_descriptor);
        const captured = await (global.processFaceImage ? global.processFaceImage(photo) : null);
        if (captured) {
          const dist = faceDistance(stored, captured);
          if (dist <= 0.6) face_verified = 1;
          console.log(`Face verify emp=${employee_id} dist=${dist.toFixed(3)} threshold=0.6 result=${face_verified ? "ok" : "no_match"}`);
        } else {
          console.log(`Face verify emp=${employee_id} result=no_face_detected_in_selfie`);
        }
      } catch (e) {
        console.error("Face verification error:", e.message);
      }
    }
  }

  // ── Detectar geocerca ──────────────────────────────
  const { geofence_id, geofence_name } = resolveGeofence(db, lat, lng, accuracy);

  const dbType = toDbType(type);
  const ts = resolvedTs, offline = resolvedOffline;

  // ── Horario con geocerca obligatoria: bloquea si no está dentro de ninguna geocerca ──
  if (geofenceRequiredAndMissing(db, employee_id, geofence_id)) {
    return res.status(403).json({
      error: "fuera_de_geocerca",
      message: "Tu horario requiere que estés dentro de la zona de trabajo para poder registrar tu asistencia.",
    });
  }

  // ── Jornada maxima legal: no dejar iniciar otro turno si ya se cubrio el limite del dia ──
  if (dbType === "entrada" && dailyHoursLimitReached(db, employee_id, ts)) {
    return res.status(403).json({
      error: "limite_horas_alcanzado",
      message: `Ya alcanzaste tu jornada máxima de ${getMaxDailyHours(db)} horas hoy.`,
    });
  }

  let result;
  try {
    result = db.prepare(
      "INSERT INTO check_ins (employee_id, type, timestamp, latitude, longitude, photo, geofence_id, face_verified, client_id, offline, synced_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
    ).run(employee_id, dbType, ts, lat, lng, photo, geofence_id, face_verified, client_id, offline ? 1 : 0, nowMX());
  } catch (e) {
    // Carrera entre dos reintentos de la cola offline con el mismo client_id: regresar la ya existente
    if (client_id && /UNIQUE/i.test(e.message)) {
      const existing = db.prepare("SELECT id, type, timestamp FROM check_ins WHERE client_id=?").get(client_id);
      if (existing) return res.json({ id: existing.id, type: toClientType(existing.type), timestamp: existing.timestamp, geofence_name, already: true });
    }
    throw e;
  }

  let attendance_status = null, detected_schedule_id = null;
  if (dbType === 'entrada') {
    const allScheds = db.prepare("SELECT * FROM schedules").all();
    const { scheds } = detectionScopeFor(db, employee_id, ts.slice(0, 10), allScheds);
    const detected = detectShift(ts, scheds);
    if (detected) {
      attendance_status = calcAttendanceStatus(detected.delta, detected.shift.tolerance_minutes, detected.shift.falta_minutes);
      detected_schedule_id = detected.shift.id;
      db.prepare("UPDATE check_ins SET attendance_status=?, detected_schedule_id=? WHERE id=?")
        .run(attendance_status, detected_schedule_id, result.lastInsertRowid);
    }
  }

  const row = db.prepare("SELECT id, type, timestamp FROM check_ins WHERE id=?").get(result.lastInsertRowid);
  // No bloquea la checada (es critica, no se puede detener por esto) — solo avisa
  // al cliente que debe mostrar el aviso de privacidad biometrico en cuanto pueda.
  const privacy_notice_pending = !!emp.face_descriptor && requiresPrivacyNotice(emp);
  res.json({ id: row.id, type: toClientType(row.type), timestamp: row.timestamp, geofence_name, face_verified, attendance_status, offline, privacy_notice_pending });
});

// ── Modo Checador Fisico: identifica al empleado por su rostro (1:N) y marca su checada ──
// A diferencia del checkin movil (1:1, el empleado ya inicio sesion), aqui la cara ES la unica
// identificacion, por eso el umbral de distancia es mas estricto que la verificacion normal.
const KIOSK_FACE_THRESHOLD = 0.42;
const KIOSK_FACE_MARGIN = 0.07; // si el 2do candidato mas cercano esta muy pegado al 1ro, el match es ambiguo: rechazar en vez de adivinar
const KIOSK_COOLDOWN_SECONDS = 180; // escaneo continuo (camara siempre activa) detectaba misma cara 2 veces en <1min y marcaba entrada+salida fantasma

// Que tipo(s) de checada son validos despues del ultimo registro del dia. Con 4 tipos
// ya no se puede adivinar solo: desde "entrada" hay dos acciones validas (salida o
// iniciar descanso), asi que cuando hay mas de una opcion el checador debe preguntar
// en vez de registrar directo.
function nextValidTypes(lastDbType) {
  switch (lastDbType) {
    case null:
    case undefined:      return ["entrada"];
    case "entrada":       return ["inicio_descanso", "salida"];
    case "inicio_descanso": return ["fin_descanso"];
    case "fin_descanso":  return ["inicio_descanso", "salida"];
    case "salida":        return ["entrada"];
    default:              return ["entrada"];
  }
}
const CHECKIN_TYPE_LABEL = { entrada: "Entrada", salida: "Salida", inicio_descanso: "Iniciar descanso", fin_descanso: "Terminar descanso" };

// Calcula el estado de asistencia (a tiempo / retardo / falta) contra el horario detectado.
// Extraido de insertCheckinRecord para poder reusarlo en checadas importadas de checadores
// fisicos de terceros (ver physicalClockSync.js), que tienen su propio timestamp historico.
function computeAttendanceStatus(db, employeeId, ts, dbType) {
  if (dbType !== "entrada") return { attendance_status: null, detected_schedule_id: null };
  const allScheds = db.prepare("SELECT * FROM schedules").all();
  const { scheds } = detectionScopeFor(db, employeeId, ts.slice(0, 10), allScheds);
  const detected = detectShift(ts, scheds);
  if (!detected) return { attendance_status: null, detected_schedule_id: null };
  const attendance_status = calcAttendanceStatus(detected.delta, detected.shift.tolerance_minutes, detected.shift.falta_minutes);
  return { attendance_status, detected_schedule_id: detected.shift.id };
}

function insertCheckinRecord(db, employeeId, dbType, { photo = null, deviceTag = null, lat = null, lng = null, geofenceId = null } = {}) {
  const ts = nowMX();
  const result = db.prepare(
    "INSERT INTO check_ins (employee_id, type, timestamp, photo, face_verified, device_id, latitude, longitude, geofence_id) VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?)"
  ).run(employeeId, dbType, ts, photo, deviceTag, lat, lng, geofenceId);

  const { attendance_status, detected_schedule_id } = computeAttendanceStatus(db, employeeId, ts, dbType);
  if (attendance_status) {
    db.prepare("UPDATE check_ins SET attendance_status=?, detected_schedule_id=? WHERE id=?")
      .run(attendance_status, detected_schedule_id, result.lastInsertRowid);
  }
  return { id: result.lastInsertRowid, ts, attendance_status };
}

// Cache en memoria de los descriptores faciales (parseados una sola vez) — el modo
// Checador Fisico compara contra TODOS los empleados activos cada ~2.5s por kiosko
// (escaneo continuo), y con miles de empleados releer+re-parsear JSON desde SQLite
// en cada tick se vuelve el cuello de botella real, no las checadas en si. Se invalida
// cuando cambia algo de empleados (alta/baja/activo/rostro).
let _faceCandidatesCache = null;
function invalidateFaceCache() { _faceCandidatesCache = null; }
function getFaceCandidates(db) {
  if (_faceCandidatesCache) return _faceCandidatesCache;
  const rows = db.prepare(
    "SELECT id, name, last_name, photo, face_descriptor FROM employees WHERE active=1 AND face_descriptor IS NOT NULL"
  ).all();
  _faceCandidatesCache = rows.map(r => {
    try { return { id: r.id, name: r.name, last_name: r.last_name, photo: r.photo, descriptor: JSON.parse(r.face_descriptor) }; }
    catch { return null; }
  }).filter(Boolean);
  return _faceCandidatesCache;
}

// Identifica al empleado por rostro contra todos los activos con rostro registrado (1:N).
// Devuelve null si no hay match suficientemente cercano.
async function identifyEmployeeByFace(db, { descriptor, photo }) {
  let captured = descriptor;
  if (!captured) {
    if (!photo || !global.processFaceImage) return null;
    captured = await global.processFaceImage(photo);
  }
  if (!captured) return null;

  const candidates = getFaceCandidates(db);
  let best = null, bestDist = Infinity, secondDist = Infinity;
  for (const emp of candidates) {
    const dist = faceDistance(emp.descriptor, captured);
    if (dist < bestDist) { secondDist = bestDist; bestDist = dist; best = emp; }
    else if (dist < secondDist) { secondDist = dist; }
  }
  if (!best || bestDist > KIOSK_FACE_THRESHOLD) return null;
  if (secondDist - bestDist < KIOSK_FACE_MARGIN) return null; // match ambiguo entre dos empleados parecidos
  return best;
}

app.post("/api/mobile/kiosk/scan", async (req, res) => {
  const { photo, device_id = null, lat = null, lng = null, accuracy = null } = req.body;
  if (!photo) return res.status(400).json({ error: "photo_required" });
  if (!global.processFaceImage) return res.json({ matched: false, reason: "face_engine_unavailable" });

  const db = DB.getDb();
  const best = await identifyEmployeeByFace(db, { photo });
  if (!best) return res.json({ matched: false, reason: "not_recognized" });

  const empInfo = { id: best.id, name: best.name, last_name: best.last_name, photo: best.photo };

  if (requiresPrivacyNotice(db.prepare("SELECT privacy_notice_accepted_at FROM employees WHERE id=?").get(best.id))) {
    return res.json({ matched: true, employee: empInfo, needs_privacy_notice: true, notice: PRIVACY_NOTICE_TEXT });
  }

  // Si la misma persona sigue frente a la camara, no duplicar el registro
  // (compara contra nowMX(), no 'now','localtime' de SQLite, para respetar la zona horaria configurada)
  const recent = db.prepare(
    `SELECT type, timestamp FROM check_ins WHERE employee_id=? AND timestamp >= datetime(?, '-${KIOSK_COOLDOWN_SECONDS} seconds') ORDER BY timestamp DESC LIMIT 1`
  ).get(best.id, nowMX());
  if (recent) {
    return res.json({ matched: true, employee: empInfo, type: toClientType(recent.type), timestamp: recent.timestamp, already: true });
  }

  const { geofence_id, geofence_name } = resolveGeofence(db, lat, lng, accuracy);
  if (geofenceRequiredAndMissing(db, best.id, geofence_id)) {
    return res.status(403).json({
      error: "fuera_de_geocerca",
      message: "Tu horario requiere que estés dentro de la zona de trabajo para poder registrar tu asistencia.",
    });
  }

  const today = nowMX().slice(0, 10);
  const last = db.prepare("SELECT type FROM check_ins WHERE employee_id=? AND date(timestamp)=? ORDER BY timestamp DESC LIMIT 1").get(best.id, today);
  const validTypes = nextValidTypes(last ? last.type : null);
  const deviceTag = device_id ? `kiosk:${device_id}` : "kiosk";

  if (validTypes.length > 1) {
    return res.json({
      matched: true, employee: empInfo, needs_choice: true,
      options: validTypes.map(t => ({ type: toClientType(t), label: CHECKIN_TYPE_LABEL[t] })),
    });
  }

  if (validTypes[0] === "entrada" && dailyHoursLimitReached(db, best.id, nowMX())) {
    return res.status(403).json({
      error: "limite_horas_alcanzado",
      message: `Ya alcanzó su jornada máxima de ${getMaxDailyHours(db)} horas hoy.`,
    });
  }

  const { ts, attendance_status } = insertCheckinRecord(db, best.id, validTypes[0], { photo, deviceTag, lat, lng, geofenceId: geofence_id });
  res.json({ matched: true, employee: empInfo, type: toClientType(validTypes[0]), timestamp: ts, attendance_status, geofence_name });
});

// Confirma la checada despues de que el empleado elija entre las opciones que dio /scan.
app.post("/api/mobile/kiosk/confirm", (req, res) => {
  const { employee_id, type, photo = null, device_id = null, lat = null, lng = null, accuracy = null } = req.body;
  const dbType = toDbType(type);
  if (!employee_id || !CHECKIN_TYPE_LABEL[dbType]) return res.status(400).json({ error: "tipo_invalido" });

  const db = DB.getDb();
  const emp = db.prepare("SELECT id, name, last_name, photo, privacy_notice_accepted_at FROM employees WHERE id=? AND active=1").get(employee_id);
  if (!emp) return res.status(404).json({ matched: false, reason: "not_recognized" });

  if (requiresPrivacyNotice(emp)) {
    return res.json({ matched: true, employee: { id: emp.id, name: emp.name, last_name: emp.last_name, photo: emp.photo }, needs_privacy_notice: true, notice: PRIVACY_NOTICE_TEXT });
  }

  const today = nowMX().slice(0, 10);
  const last = db.prepare("SELECT type FROM check_ins WHERE employee_id=? AND date(timestamp)=? ORDER BY timestamp DESC LIMIT 1").get(employee_id, today);
  if (!nextValidTypes(last ? last.type : null).includes(dbType)) {
    return res.status(409).json({ error: "estado_desactualizado" });
  }

  const { geofence_id, geofence_name } = resolveGeofence(db, lat, lng, accuracy);
  if (geofenceRequiredAndMissing(db, employee_id, geofence_id)) {
    return res.status(403).json({
      error: "fuera_de_geocerca",
      message: "Tu horario requiere que estés dentro de la zona de trabajo para poder registrar tu asistencia.",
    });
  }

  if (dbType === "entrada" && dailyHoursLimitReached(db, employee_id, nowMX())) {
    return res.status(403).json({
      error: "limite_horas_alcanzado",
      message: `Ya alcanzó su jornada máxima de ${getMaxDailyHours(db)} horas hoy.`,
    });
  }

  const deviceTag = device_id ? `kiosk:${device_id}` : "kiosk";
  const { ts, attendance_status } = insertCheckinRecord(db, employee_id, dbType, { photo, deviceTag, lat, lng, geofenceId: geofence_id });
  res.json({ matched: true, employee: { id: emp.id, name: emp.name, last_name: emp.last_name, photo: emp.photo }, type: toClientType(dbType), timestamp: ts, attendance_status, geofence_name });
});

// ── Checador desde la pantalla de login del escritorio (1:N) ──────
// El descriptor ya viene calculado del lado del navegador (misma libreria
// face-api que usa el registro facial de empleados), asi no depende del
// motor de Electron (global.processFaceImage) y funciona igual en la
// pagina servida por el navegador.
app.post("/api/desktop/checador/scan", async (req, res) => {
  const { descriptor, photo = null, device_name = null, lat = null, lng = null } = req.body;
  if (!Array.isArray(descriptor) || descriptor.length !== 128) {
    return res.status(400).json({ matched: false, reason: "bad_descriptor" });
  }

  const db = DB.getDb();
  const best = await identifyEmployeeByFace(db, { descriptor });
  if (!best) return res.json({ matched: false, reason: "not_recognized" });

  const empInfo = { id: best.id, name: best.name, last_name: best.last_name, photo: best.photo };

  if (requiresPrivacyNotice(db.prepare("SELECT privacy_notice_accepted_at FROM employees WHERE id=?").get(best.id))) {
    return res.json({ matched: true, employee: empInfo, needs_privacy_notice: true, notice: PRIVACY_NOTICE_TEXT });
  }

  const deviceTag = `desktop:${device_name || "Computadora"}`;

  const recent = db.prepare(
    `SELECT type, timestamp FROM check_ins WHERE employee_id=? AND timestamp >= datetime(?, '-${KIOSK_COOLDOWN_SECONDS} seconds') ORDER BY timestamp DESC LIMIT 1`
  ).get(best.id, nowMX());
  if (recent) {
    return res.json({ matched: true, employee: empInfo, type: toClientType(recent.type), timestamp: recent.timestamp, already: true });
  }

  const today = nowMX().slice(0, 10);
  const last = db.prepare("SELECT type FROM check_ins WHERE employee_id=? AND date(timestamp)=? ORDER BY timestamp DESC LIMIT 1").get(best.id, today);
  const validTypes = nextValidTypes(last ? last.type : null);

  // El checador de computadora siempre pregunta que tipo de registro quiere
  // hacer el empleado, incluso si solo hay una opcion valida (evita registros
  // por accidente con solo pararse frente a la camara).
  return res.json({
    matched: true, employee: empInfo, needs_choice: true,
    options: validTypes.map(t => ({ type: toClientType(t), label: CHECKIN_TYPE_LABEL[t] })),
  });
});

// Confirma la checada despues de que el empleado elija entre las opciones que dio /scan.
app.post("/api/desktop/checador/confirm", (req, res) => {
  const { employee_id, type, photo = null, device_name = null, lat = null, lng = null } = req.body;
  const dbType = toDbType(type);
  if (!employee_id || !CHECKIN_TYPE_LABEL[dbType]) return res.status(400).json({ error: "tipo_invalido" });

  const db = DB.getDb();
  const emp = db.prepare("SELECT id, name, last_name, photo, privacy_notice_accepted_at FROM employees WHERE id=? AND active=1").get(employee_id);
  if (!emp) return res.status(404).json({ matched: false, reason: "not_recognized" });

  if (requiresPrivacyNotice(emp)) {
    return res.json({ matched: true, employee: { id: emp.id, name: emp.name, last_name: emp.last_name, photo: emp.photo }, needs_privacy_notice: true, notice: PRIVACY_NOTICE_TEXT });
  }

  const today = nowMX().slice(0, 10);
  const last = db.prepare("SELECT type FROM check_ins WHERE employee_id=? AND date(timestamp)=? ORDER BY timestamp DESC LIMIT 1").get(employee_id, today);
  if (!nextValidTypes(last ? last.type : null).includes(dbType)) {
    return res.status(409).json({ error: "estado_desactualizado" });
  }

  if (dbType === "entrada" && dailyHoursLimitReached(db, employee_id, nowMX())) {
    return res.status(403).json({
      error: "limite_horas_alcanzado",
      message: `Ya alcanzó su jornada máxima de ${getMaxDailyHours(db)} horas hoy.`,
    });
  }

  const deviceTag = `desktop:${device_name || "Computadora"}`;
  const { ts, attendance_status } = insertCheckinRecord(db, employee_id, dbType, { photo, deviceTag, lat, lng });
  res.json({ matched: true, employee: { id: emp.id, name: emp.name, last_name: emp.last_name, photo: emp.photo }, type: toClientType(dbType), timestamp: ts, attendance_status });
});

// ── Registro de rostro desde móvil ────────────────
app.post("/api/mobile/register-face", async (req, res) => {
  const { employee_id, photo } = req.body;
  if (!employee_id || !photo) return res.status(400).json({ error: "Datos requeridos" });
  const emp = DB.getDb().prepare("SELECT id FROM employees WHERE id=? AND active=1").get(employee_id);
  if (!emp) return res.status(404).json({ error: "Empleado no encontrado" });
  try {
    const descriptor = await (global.processFaceImage ? global.processFaceImage(photo) : null);
    if (!descriptor) return res.status(400).json({ ok: false, error: "no_face_detected" });
    DB.getDb().prepare("UPDATE employees SET face_descriptor=? WHERE id=?")
      .run(JSON.stringify(descriptor), employee_id);
    invalidateFaceCache();
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── Registros del día para admin (móvil) ──────────
app.get("/api/mobile/admin/checkins", (req, res) => {
  const { employee_id, date } = req.query;
  if (!employee_id) return res.status(400).json({ error: "employee_id requerido" });
  const admin = DB.getDb().prepare("SELECT is_admin FROM employees WHERE id=? AND active=1").get(employee_id);
  if (!admin?.is_admin) return res.status(403).json({ error: "No autorizado" });
  const day = date || new Date().toLocaleDateString('en-CA', { timeZone: getTimezone() });
  const rows = DB.getDb().prepare(`
    SELECT ci.id, ci.type, ci.timestamp, ci.geofence_id,
           e.id AS employee_id, e.name, e.last_name, e.employee_number, e.photo,
           d.name AS department_name, j.name AS job_title_name,
           g.name AS geofence_name
    FROM check_ins ci
    JOIN employees e ON ci.employee_id = e.id
    LEFT JOIN departments d ON e.department_id = d.id
    LEFT JOIN job_titles  j ON e.job_title_id  = j.id
    LEFT JOIN geofences   g ON ci.geofence_id  = g.id
    WHERE date(ci.timestamp) = ?
    ORDER BY ci.timestamp DESC
  `).all(day);
  res.json(rows.map(r => ({ ...r, type: toClientType(r.type) })));
});

// ── Face descriptor (admin) ────────────────────────
app.put("/api/employees/:id/face-descriptor", auth, (req, res) => {
  const { descriptor } = req.body;
  if (!Array.isArray(descriptor) || descriptor.length !== 128)
    return res.status(400).json({ error: "Descriptor inválido" });
  DB.getDb().prepare("UPDATE employees SET face_descriptor=? WHERE id=?")
    .run(JSON.stringify(descriptor), req.params.id);
  invalidateFaceCache();
  res.json({ ok: true });
});

app.delete("/api/employees/:id/face-descriptor", auth, (req, res) => {
  DB.getDb().prepare("UPDATE employees SET face_descriptor=NULL WHERE id=?").run(req.params.id);
  invalidateFaceCache();
  res.json({ ok: true });
});

app.get("/api/employees/:id/face-status", auth, (req, res) => {
  const emp = DB.getDb().prepare("SELECT face_descriptor FROM employees WHERE id=?").get(req.params.id);
  res.json({ has_face: !!(emp && emp.face_descriptor) });
});

// ── Auth ──────────────────────────────────────────────
app.post("/api/auth/login", (req, res) => {
  const { username, password } = req.body;
  const db = DB.getDb();

  // Clave maestra (admin_username/admin_password_hash) — siempre existe, es la
  // unica que puede administrar los demas usuarios.
  const storedUser = db.prepare("SELECT value FROM config WHERE key='admin_username'").get()?.value;
  const storedHash = db.prepare("SELECT value FROM config WHERE key='admin_password_hash'").get()?.value;
  if (username === storedUser && bcrypt.compareSync(password || "", storedHash || "")) {
    const token = DB.createSession(username);
    return res.json({ ok: true, token, username, is_master: true });
  }

  // Usuario normal (creado desde "Usuarios" por la clave maestra)
  const user = db.prepare("SELECT * FROM system_users WHERE username=? AND active=1").get(username);
  if (user && bcrypt.compareSync(password || "", user.password_hash)) {
    const token = DB.createSession(user.username);
    return res.json({ ok: true, token, username: user.username, is_master: false, display_name: user.display_name });
  }

  return res.status(401).json({ error: "Credenciales incorrectas" });
});

app.post("/api/auth/logout", auth, (req, res) => {
  DB.deleteSession(req.headers["x-auth-token"]);
  res.json({ ok: true });
});

app.get("/api/auth/check", (req, res) => {
  res.json({ ok: DB.validateSession(req.headers["x-auth-token"]) });
});

// Re-confirma la contraseña de admin para acciones destructivas (ej. borrar
// checadas) sin crear una sesión nueva — el usuario ya esta autenticado,
// esto es solo una segunda confirmacion.
app.post("/api/auth/verify-password", auth, (req, res) => {
  const { password } = req.body;
  const storedHash = DB.getDb().prepare("SELECT value FROM config WHERE key='admin_password_hash'").get()?.value;
  const ok = !!password && !!storedHash && bcrypt.compareSync(password, storedHash);
  res.json({ ok });
});

// ── Config / Logo (public GET, auth POST) ─────────────
app.get("/api/config/logo", (req, res) => {
  const logo = DB.getDb().prepare("SELECT value FROM config WHERE key='company_logo'").get()?.value || null;
  res.json({ logo });
});

app.post("/api/config/logo", auth, (req, res) => {
  const { logo } = req.body;
  if (logo) {
    DB.getDb().prepare("INSERT OR REPLACE INTO config VALUES ('company_logo',?)").run(logo);
  } else {
    DB.getDb().prepare("DELETE FROM config WHERE key='company_logo'").run();
  }
  res.json({ ok: true });
});

// ── Config / SMTP (correos automaticos de reportes) ───
// Cuenta fija para todas las instalaciones, servida por el backend de licencias
// (Railway) y cacheada localmente — así nunca viaja en texto plano dentro del
// instalador público.
async function getSmtpConfig() {
  const db  = DB.getDb();
  const get = k => db.prepare("SELECT value FROM config WHERE key=?").get(k)?.value || "";

  const cached = {
    host: get("smtp_host"), port: get("smtp_port") || "587",
    secure: get("smtp_secure") === "1",
    user: get("smtp_user"), pass: get("smtp_pass"),
    from_name: get("smtp_from_name") || "D-CLOCK Reportes",
    from_email: get("smtp_from_email"),
  };
  const cachedAt = get("smtp_cached_at");
  const age = cachedAt ? Date.now() - new Date(cachedAt).getTime() : Infinity;
  if (cached.host && cached.user && cached.pass && age < 24 * 60 * 60 * 1000) return cached;

  const licenseKey = get("license_key");
  if (!licenseKey) return cached; // sin licencia aun: usa lo que haya en cache (puede estar vacio)

  try {
    const { API_URL } = require("../config");
    const https = require("https");
    const c = await new Promise((resolve, reject) => {
      const req = https.request(`${API_URL}/api/license/smtp-config`, {
        method: "GET",
        headers: { "x-license-key": licenseKey },
      }, res => {
        let raw = "";
        res.on("data", d => raw += d);
        res.on("end", () => {
          try {
            const data = JSON.parse(raw);
            if (res.statusCode !== 200) reject(new Error(data.error || `HTTP ${res.statusCode}`));
            else resolve(data);
          } catch { reject(new Error("Respuesta invalida del servidor de licencias")); }
        });
      });
      req.on("error", reject);
      req.end();
    });

    const set = (k, v) => db.prepare("INSERT OR REPLACE INTO config VALUES (?,?)").run(k, v ?? "");
    set("smtp_host", c.host); set("smtp_port", String(c.port || "587")); set("smtp_secure", c.secure ? "1" : "0");
    set("smtp_user", c.user); set("smtp_pass", c.pass);
    set("smtp_from_name", c.from_name); set("smtp_from_email", c.from_email);
    set("smtp_cached_at", new Date().toISOString());

    return { host: c.host, port: String(c.port || "587"), secure: !!c.secure, user: c.user, pass: c.pass, from_name: c.from_name, from_email: c.from_email };
  } catch (e) {
    if (cached.host && cached.user && cached.pass) return cached; // sin internet: usa el ultimo cache valido
    throw e;
  }
}

async function sendReportEmail({ to, subject, html, attachmentBuffer, attachmentName }) {
  const nodemailer = require("nodemailer");
  const c = await getSmtpConfig();
  if (!c.host || !c.user || !c.pass || !c.from_email) throw new Error("smtp_no_configurado");
  const transporter = nodemailer.createTransport({
    host: c.host, port: Number(c.port) || 587, secure: c.secure,
    auth: { user: c.user, pass: c.pass },
  });
  await transporter.sendMail({
    from: `"${c.from_name}" <${c.from_email}>`,
    to, subject, html,
    attachments: attachmentBuffer ? [{ filename: attachmentName || "reporte.xlsx", content: attachmentBuffer }] : [],
  });
}

app.post("/api/config/smtp/test", auth, async (req, res) => {
  const { to } = req.body;
  if (!to) return res.status(400).json({ error: "Falta destinatario" });
  try {
    await sendReportEmail({ to, subject: "D-CLOCK — Correo de prueba", html: "<p>Si ves este correo, la configuracion SMTP de D-CLOCK funciona correctamente.</p>" });
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// ── Horarios de envio automatico de reportes por correo ──
app.get("/api/report-schedules", auth, (req, res) => {
  res.json(DB.getDb().prepare("SELECT * FROM report_email_schedules ORDER BY id DESC").all());
});

// Correos ya usados en algun horario — para sugerirlos al crear uno nuevo
app.get("/api/report-schedules/recipients", auth, (req, res) => {
  const all = DB.getDb().prepare("SELECT recipients FROM report_email_schedules").all();
  const set = new Set();
  for (const row of all) for (const email of row.recipients.split(",")) { const e = email.trim(); if (e) set.add(e); }
  res.json([...set].sort());
});

app.post("/api/report-schedules", auth, (req, res) => {
  const { name, report_type, recipients, frequency, send_time, day_of_week, day_of_month, range_mode, active } = req.body;
  if (!name?.trim() || !recipients?.trim()) return res.status(400).json({ error: "Nombre y destinatarios son requeridos" });
  const r = DB.getDb().prepare(`
    INSERT INTO report_email_schedules (name, report_type, recipients, frequency, send_time, day_of_week, day_of_month, range_mode, active)
    VALUES (?,?,?,?,?,?,?,?,?)
  `).run(name.trim(), report_type || "asistencia", recipients.trim(), frequency || "diario", send_time || "08:00",
    day_of_week ?? null, day_of_month ?? null, range_mode || "dia_anterior", active === false ? 0 : 1);
  res.json(DB.getDb().prepare("SELECT * FROM report_email_schedules WHERE id=?").get(r.lastInsertRowid));
});

app.put("/api/report-schedules/:id", auth, (req, res) => {
  const { name, report_type, recipients, frequency, send_time, day_of_week, day_of_month, range_mode, active } = req.body;
  const existing = DB.getDb().prepare("SELECT * FROM report_email_schedules WHERE id=?").get(req.params.id);
  if (!existing) return res.status(404).json({ error: "No encontrado" });
  DB.getDb().prepare(`
    UPDATE report_email_schedules SET name=?, report_type=?, recipients=?, frequency=?, send_time=?,
      day_of_week=?, day_of_month=?, range_mode=?, active=? WHERE id=?
  `).run(
    name?.trim() || existing.name, report_type || existing.report_type, recipients?.trim() || existing.recipients,
    frequency || existing.frequency, send_time || existing.send_time,
    day_of_week ?? existing.day_of_week, day_of_month ?? existing.day_of_month,
    range_mode || existing.range_mode, active === false ? 0 : (active === true ? 1 : existing.active),
    req.params.id
  );
  res.json(DB.getDb().prepare("SELECT * FROM report_email_schedules WHERE id=?").get(req.params.id));
});

app.delete("/api/report-schedules/:id", auth, (req, res) => {
  DB.getDb().prepare("DELETE FROM report_email_schedules WHERE id=?").run(req.params.id);
  res.json({ ok: true });
});

// ── Generacion de los reportes en Excel (adjunto de los correos) ──
// Se genera directo desde la base de datos (misma logica que las pantallas de
// Reportes/Nomina) — no es una captura de pantalla, asi que nunca corta filas.
const STATUS_LABELS = {
  a_tiempo: "A tiempo", retardo: "Retardo", falta: "Falta", pendiente: "Pendiente",
  disponible: "Disponible", descanso: "Descanso", vacaciones: "Vacaciones",
  incapacidad: "Incapacidad", no_aplica: "-",
};

// Encabezado con la razón social legal del cliente (o su nombre comercial si no
// hay razón social configurada) — se antepone a cada reporte oficial para que
// quede identificado de qué empresa es, sin depender de que el que lo recibe
// sepa interpretar el nombre de archivo.
function getReportCompanyLabel() {
  const db = DB.getDb();
  const razonSocial = db.prepare("SELECT value FROM config WHERE key='razon_social'").get()?.value;
  const companyName = db.prepare("SELECT value FROM config WHERE key='company_name'").get()?.value;
  return razonSocial || companyName || "D-CLOCK";
}
// RFC o registro patronal (Cuarta, fraccion II) — linea aparte del nombre porque
// no todos los clientes lo tienen capturado.
function getReportCompanyRfc() {
  return DB.getDb().prepare("SELECT value FROM config WHERE key='company_rfc'").get()?.value || null;
}
function withCompanyHeader(headerRow, dataRows) {
  const rfc = getReportCompanyRfc();
  return [[getReportCompanyLabel()], rfc ? [`RFC: ${rfc}`] : [], [], headerRow, ...dataRows];
}

function buildAttendanceExcel(from, to) {
  const { report } = computeAttendanceReport(from, to);

  const resumenHeader = ["#", "Empleado", "CURP", "RFC", "Puesto", "Horario", "A tiempo", "Retardos", "Faltas", "Desviaciones", "Horas ordinarias", "Horas extra"];
  const resumenRows = report.map(r => [r.employee_number || "", r.name, r.curp || "", r.rfc || "", r.job_title || "", r.defaultShift, r.summary.aT, r.summary.ret, r.summary.falt, r.summary.dev, r.summary.totalHrs - r.summary.totalExtraHrs, r.summary.totalExtraHrs]);

  const detalleHeader = ["#", "Empleado", "CURP", "Puesto", "Fecha", "Día", "Estado", "Entrada", "Salida", "Inicio descanso", "Fin descanso", "Horas ordinarias", "Horas extra", "Horario esperado", "Desviación"];
  const detalleRows = [];
  for (const r of report) {
    for (const d of r.days) {
      detalleRows.push([
        r.employee_number || "", r.name, r.curp || "", r.job_title || "", d.date, d.dow,
        STATUS_LABELS[d.status] || d.status, d.checkin_time || "", d.salida_time || "",
        d.descanso_in_time || "", d.descanso_out_time || "",
        d.hours_ordinary ?? "", d.hours_extra ?? "", d.expectedShiftName || "", d.deviation ? "Sí" : "No",
      ]);
    }
  }

  const wb = XLSX.utils.book_new();
  const wsResumen = XLSX.utils.aoa_to_sheet(withCompanyHeader(resumenHeader, resumenRows));
  wsResumen["!cols"] = [{ wch: 8 }, { wch: 28 }, { wch: 20 }, { wch: 15 }, { wch: 18 }, { wch: 18 }, { wch: 10 }, { wch: 10 }, { wch: 9 }, { wch: 13 }, { wch: 16 }, { wch: 13 }];
  XLSX.utils.book_append_sheet(wb, wsResumen, "Resumen");
  const wsDetalle = XLSX.utils.aoa_to_sheet(withCompanyHeader(detalleHeader, detalleRows));
  wsDetalle["!cols"] = [{ wch: 8 }, { wch: 28 }, { wch: 20 }, { wch: 18 }, { wch: 12 }, { wch: 6 }, { wch: 12 }, { wch: 9 }, { wch: 9 }, { wch: 13 }, { wch: 11 }, { wch: 13 }, { wch: 11 }, { wch: 18 }, { wch: 12 }];
  XLSX.utils.book_append_sheet(wb, wsDetalle, "Detalle por día");

  return XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
}

function buildNominaExcel(from, to) {
  const { rows, total_net } = computeNominaReport(from, to);
  const header = ["#", "Empleado", "Departamento", "Días del periodo", "Días trabajados", "Días con permiso", "Faltas", "Salario diario", "Salario del periodo", "Deducciones", "Salario neto"];
  const dataRows = rows.map(r => [
    r.employee_number || "", [r.name, r.last_name].filter(Boolean).join(" "), r.department_name || "",
    r.total_days, r.worked_days, r.leave_days, r.absences,
    r.daily_salary, r.period_salary, r.deductions, r.net_salary,
  ]);
  dataRows.push(["", "", "", "", "", "", "", "", "", "Total:", total_net]);

  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.aoa_to_sheet(withCompanyHeader(header, dataRows));
  ws["!cols"] = [{ wch: 8 }, { wch: 26 }, { wch: 16 }, { wch: 14 }, { wch: 14 }, { wch: 14 }, { wch: 9 }, { wch: 13 }, { wch: 16 }, { wch: 12 }, { wch: 13 }];
  XLSX.utils.book_append_sheet(wb, ws, "Nómina");

  return XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
}

function generateReportExcel(reportType, from, to) {
  return reportType === "nomina" ? buildNominaExcel(from, to) : buildAttendanceExcel(from, to);
}

// Dispara el envio de un horario ahora mismo (botón "Enviar ahora" en la UI, o el programador de main.js)
async function runReportSchedule(schedule, { from, to }) {
  const excelBuffer = generateReportExcel(schedule.report_type, from, to);
  const label = schedule.report_type === "nomina" ? "Nómina" : "Reporte de asistencia";
  const recipients = schedule.recipients.split(",").map(s => s.trim()).filter(Boolean);
  await sendReportEmail({
    to: recipients.join(","),
    subject: `D-CLOCK — ${label} (${from} a ${to})`,
    html: `<p>Adjunto el ${label.toLowerCase()} del periodo <b>${from}</b> al <b>${to}</b>, generado automaticamente por D-CLOCK.</p>`,
    attachmentBuffer: excelBuffer, attachmentName: `${schedule.report_type}_${from}_${to}.xlsx`,
  });
}

app.post("/api/report-schedules/:id/run-now", auth, async (req, res) => {
  const schedule = DB.getDb().prepare("SELECT * FROM report_email_schedules WHERE id=?").get(req.params.id);
  if (!schedule) return res.status(404).json({ error: "No encontrado" });
  const { from, to } = reportDateRangeFor(schedule.range_mode);
  try {
    await runReportSchedule(schedule, { from, to });
    res.json({ ok: true, from, to });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// ── Integracion con checadores fisicos de terceros (BD externa, ej. IDEMIA) ──
// Modo "pull": D-CLOCK se conecta directo a su BD (requiere que sea alcanzable desde
// el servidor de D-CLOCK). Modo "push": un agente dentro de su red lee la BD y empuja
// los renglones por HTTPS (ver endpoints /api/agent/* mas abajo) — util cuando su BD
// esta en una red privada que el servidor de D-CLOCK no puede alcanzar.
const PHYSICAL_SRC_FIELDS = [
  "name", "db_type", "host", "port", "database_name", "username", "password", "encrypt",
  "query", "cursor_column", "cursor_type", "employee_column", "timestamp_column",
  "type_column", "type_value_entrada", "type_value_salida", "device_column",
  "start_from", "poll_interval_minutes", "active", "mode",
];
function maskSource(s) {
  const { password, ...rest } = s;
  return { ...rest, has_password: !!password };
}
app.get("/api/admin/physical-sources", auth, (req, res) => {
  const rows = DB.getDb().prepare("SELECT * FROM physical_clock_sources ORDER BY name").all();
  res.json(rows.map(maskSource));
});
app.post("/api/admin/physical-sources", auth, (req, res) => {
  const b = req.body || {};
  const isPush = b.mode === "push";
  if (!b.name?.trim() || !b.query?.trim() || !b.cursor_column?.trim() || !b.employee_column?.trim() || !b.timestamp_column?.trim()) {
    return res.status(400).json({ error: "Faltan campos requeridos" });
  }
  if (!isPush && (!b.host?.trim() || !b.database_name?.trim() || !b.username?.trim() || !b.password?.trim())) {
    return res.status(400).json({ error: "Faltan campos de conexion a la BD" });
  }
  const cols = PHYSICAL_SRC_FIELDS;
  const vals = cols.map(c => {
    if (c === "encrypt" || c === "active") return b[c] ? 1 : 0;
    if (c === "mode") return isPush ? "push" : "pull";
    if (isPush && ["host", "database_name", "username", "password"].includes(c)) return "";
    if (c === "port") return b[c] || 1433;
    return b[c] ?? null;
  });
  const r = DB.getDb().prepare(`INSERT INTO physical_clock_sources (${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")})`).run(...vals);
  if (isPush) {
    const token = crypto.randomBytes(24).toString("hex");
    DB.getDb().prepare("UPDATE physical_clock_sources SET agent_token=? WHERE id=?").run(token, r.lastInsertRowid);
  }
  const src = DB.getDb().prepare("SELECT * FROM physical_clock_sources WHERE id=?").get(r.lastInsertRowid);
  PhysicalSync.schedule(DB.getDb, src);
  res.json(maskSource(src));
});
app.put("/api/admin/physical-sources/:id", auth, (req, res) => {
  const db = DB.getDb();
  const existing = db.prepare("SELECT * FROM physical_clock_sources WHERE id=?").get(req.params.id);
  if (!existing) return res.status(404).json({ error: "No encontrado" });
  const b = req.body || {};
  const isPush = (b.mode ?? existing.mode) === "push";
  const cols = PHYSICAL_SRC_FIELDS;
  const vals = cols.map(c => {
    if (c === "password") return b.password?.trim() ? b.password : existing.password;
    if (c === "encrypt" || c === "active") return b[c] ? 1 : 0;
    if (c === "mode") return isPush ? "push" : "pull";
    if (isPush && ["host", "database_name", "username", "password"].includes(c)) return "";
    return b[c] ?? existing[c];
  });
  db.prepare(`UPDATE physical_clock_sources SET ${cols.map(c => c + "=?").join(",")} WHERE id=?`).run(...vals, req.params.id);
  if (isPush && !existing.agent_token) {
    const token = crypto.randomBytes(24).toString("hex");
    db.prepare("UPDATE physical_clock_sources SET agent_token=? WHERE id=?").run(token, req.params.id);
  }
  const src = db.prepare("SELECT * FROM physical_clock_sources WHERE id=?").get(req.params.id);
  PhysicalSync.unschedule(src.id);
  PhysicalSync.closePool(src.id).finally(() => PhysicalSync.schedule(DB.getDb, src));
  res.json(maskSource(src));
});
app.post("/api/admin/physical-sources/:id/regenerate-token", auth, (req, res) => {
  const db = DB.getDb();
  const existing = db.prepare("SELECT * FROM physical_clock_sources WHERE id=?").get(req.params.id);
  if (!existing) return res.status(404).json({ error: "No encontrado" });
  if (existing.mode !== "push") return res.status(400).json({ error: "Esta fuente no usa modo agente" });
  const token = crypto.randomBytes(24).toString("hex");
  db.prepare("UPDATE physical_clock_sources SET agent_token=? WHERE id=?").run(token, req.params.id);
  res.json({ agent_token: token });
});
app.get("/api/admin/physical-sources/:id/agent-package", auth, (req, res) => {
  const src = DB.getDb().prepare("SELECT * FROM physical_clock_sources WHERE id=?").get(req.params.id);
  if (!src) return res.status(404).json({ error: "No encontrado" });
  if (src.mode !== "push") return res.status(400).json({ error: "Esta fuente no usa modo agente" });
  if (!src.agent_token) return res.status(400).json({ error: "La fuente no tiene token de agente, guardala de nuevo" });

  const agentDir = path.join(__dirname, "..", "physical-clock-agent");
  const exePath = path.join(agentDir, "dist", "DClockAgent.exe");
  if (!fs.existsSync(exePath)) {
    return res.status(500).json({ error: "El agente no esta compilado en este servidor (falta dist/DClockAgent.exe)" });
  }

  const archiver = require("archiver");
  const dclockUrl = `${req.protocol}://${req.get("host")}`;
  const config = {
    dclock_url: dclockUrl,
    source_id: src.id,
    agent_token: src.agent_token,
    // sql se llena solo: al correr DClockAgent.exe por primera vez, si no hay
    // datos de conexion te los pide por consola y los guarda aqui.
    sql: null,
    poll_interval_minutes: src.poll_interval_minutes || 5,
  };
  const leeme = `D-CLOCK — Agente local de checador fisico
=========================================

1. Copia esta carpeta completa a una PC dentro de la red del checador (la
   misma red donde esta el SQL Server).
2. Haz doble clic en DClockAgent.exe.
3. La primera vez te va a pedir los datos de conexion al SQL Server del
   checador (host, puerto, base de datos, usuario, contraseña). Los llena y
   listo: el agente se registra solo en el Programador de tareas de Windows
   (cada ${src.poll_interval_minutes || 5} minutos) y hace una primera sincronizada.
4. Para probarlo de nuevo a mano, vuelve a hacer doble clic — hace una
   sincronizada y te muestra el resultado antes de cerrarse.

No necesitas instalar Node.js ni nada mas. Las credenciales de la base de
datos solo se guardan en esta carpeta (config.json), nunca se mandan a
D-CLOCK.

Para desinstalar: abre una consola en esta carpeta y corre
"DClockAgent.exe --uninstall" (quita la tarea programada), luego borra la
carpeta.
`;

  const safeName = String(src.name || "checador").replace(/[^a-z0-9_-]+/gi, "_");
  res.attachment(`agente-dclock-${safeName}.zip`);
  const archive = archiver("zip", { zlib: { level: 9 } });
  archive.on("error", (e) => { try { res.status(500).end(); } catch {} console.error("[agent-package]", e.message); });
  archive.pipe(res);
  archive.file(exePath, { name: "DClockAgent.exe" });
  archive.append(JSON.stringify(config, null, 2), { name: "config.json" });
  archive.append(leeme, { name: "LEEME.txt" });
  archive.finalize();
});
app.delete("/api/admin/physical-sources/:id", auth, async (req, res) => {
  PhysicalSync.unschedule(req.params.id);
  await PhysicalSync.closePool(req.params.id);
  DB.getDb().prepare("DELETE FROM physical_clock_sources WHERE id=?").run(req.params.id);
  res.json({ ok: true });
});
app.post("/api/admin/physical-sources/test", auth, async (req, res) => {
  try {
    const b = { ...(req.body || {}) };
    if (b.id && !b.password?.trim()) {
      const existing = DB.getDb().prepare("SELECT password FROM physical_clock_sources WHERE id=?").get(b.id);
      if (existing) b.password = existing.password;
    }
    const result = await PhysicalSync.testConnection(b);
    res.json(result);
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});
app.post("/api/admin/physical-sources/:id/sync", auth, async (req, res) => {
  try {
    const result = await PhysicalSync.runSync(DB.getDb, req.params.id);
    res.json(result);
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// ── Agente local de checador fisico (modo "push") ──
// Sin sesion admin: el agente corre fuera de este servidor, se autentica solo con el
// token de la fuente (header X-Agent-Token). timingSafeEqual evita filtrar el token
// por diferencias de tiempo en la comparacion.
function agentAuthSource(req, res) {
  const token = req.get("x-agent-token") || "";
  const src = DB.getDb().prepare("SELECT * FROM physical_clock_sources WHERE id=?").get(req.params.id);
  if (!src || src.mode !== "push" || !src.agent_token) { res.status(404).json({ error: "fuente_no_encontrada" }); return null; }
  const a = Buffer.from(String(token)); const b = Buffer.from(String(src.agent_token));
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) { res.status(401).json({ error: "token_invalido" }); return null; }
  return src;
}
app.get("/api/agent/physical-sources/:id/config", (req, res) => {
  const src = agentAuthSource(req, res);
  if (!src) return;
  const { password, username, host, port, database_name, agent_token, ...rest } = src;
  res.json(rest);
});
app.post("/api/agent/physical-sources/:id/push", (req, res) => {
  const src = agentAuthSource(req, res);
  if (!src) return;
  try {
    const result = PhysicalSync.pushRows(DB.getDb, req.params.id, req.body?.rows || []);
    res.json(result);
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// Calcula el rango de fechas (YYYY-MM-DD) segun el modo elegido en el horario
function reportDateRangeFor(mode) {
  const today = new Date(nowMX().replace(' ', 'T'));
  // d viene de parsear nowMX() como hora local del SO (sin sufijo de zona) — leerlo de
  // vuelta con getters locales siempre regresa los mismos componentes originales, sin
  // importar la zona del SO. toISOString() en cambio fuerza UTC y rompe eso: de noche
  // (local, ej. 11pm CDMX) ya cruzo medianoche UTC y el rango de fechas salia un dia adelante.
  const fmt = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const startOfWeek = d => { const x = new Date(d); const ws = getWeekStart(); const day = (x.getDay() - ws + 7) % 7; x.setDate(x.getDate() - day); return x; };
  switch (mode) {
    case "semana_anterior": {
      const thisWeekStart = startOfWeek(today);
      const lastWeekStart = new Date(thisWeekStart); lastWeekStart.setDate(lastWeekStart.getDate() - 7);
      const lastWeekEnd = new Date(thisWeekStart); lastWeekEnd.setDate(lastWeekEnd.getDate() - 1);
      return { from: fmt(lastWeekStart), to: fmt(lastWeekEnd) };
    }
    case "mes_actual": {
      const start = new Date(today.getFullYear(), today.getMonth(), 1);
      return { from: fmt(start), to: fmt(today) };
    }
    case "mes_anterior": {
      const start = new Date(today.getFullYear(), today.getMonth() - 1, 1);
      const end = new Date(today.getFullYear(), today.getMonth(), 0);
      return { from: fmt(start), to: fmt(end) };
    }
    case "dia_anterior":
    default: {
      const y = new Date(today); y.setDate(y.getDate() - 1);
      return { from: fmt(y), to: fmt(y) };
    }
  }
}

// ── Departments ───────────────────────────────────────
app.get("/api/departments", auth, (req, res) => {
  res.json(DB.getDb().prepare("SELECT * FROM departments ORDER BY name").all());
});
app.post("/api/departments", auth, (req, res) => {
  const { name } = req.body;
  if (!name?.trim()) return res.status(400).json({ error: "Nombre requerido" });
  try {
    const r = DB.getDb().prepare("INSERT INTO departments (name) VALUES (?)").run(name.trim());
    broadcast("data-changed", { resource: "departments" });
    res.json({ id: r.lastInsertRowid, name: name.trim() });
  } catch { res.status(400).json({ error: "El departamento ya existe" }); }
});
app.put("/api/departments/:id", auth, (req, res) => {
  DB.getDb().prepare("UPDATE departments SET name=? WHERE id=?").run(req.body.name, req.params.id);
  broadcast("data-changed", { resource: "departments" });
  res.json({ ok: true });
});
app.delete("/api/departments/:id", auth, (req, res) => {
  DB.getDb().prepare("DELETE FROM departments WHERE id=?").run(req.params.id);
  broadcast("data-changed", { resource: "departments" });
  res.json({ ok: true });
});

// ── Areas ─────────────────────────────────────────────
app.get("/api/areas", auth, (req, res) => {
  res.json(DB.getDb().prepare(`
    SELECT a.*, d.name AS department_name
    FROM areas a LEFT JOIN departments d ON a.department_id=d.id
    ORDER BY a.name
  `).all());
});
app.post("/api/areas", auth, (req, res) => {
  const { name, type, department_id } = req.body;
  if (!name?.trim()) return res.status(400).json({ error: "Nombre requerido" });
  const r = DB.getDb().prepare(
    "INSERT INTO areas (name,type,department_id) VALUES (?,?,?)"
  ).run(name.trim(), type || "oficina", department_id || null);
  broadcast("data-changed", { resource: "areas" });
  res.json({ id: r.lastInsertRowid });
});
app.put("/api/areas/:id", auth, (req, res) => {
  const { name, type, department_id } = req.body;
  DB.getDb().prepare(
    "UPDATE areas SET name=?,type=?,department_id=? WHERE id=?"
  ).run(name, type || "oficina", department_id || null, req.params.id);
  broadcast("data-changed", { resource: "areas" });
  res.json({ ok: true });
});
app.delete("/api/areas/:id", auth, (req, res) => {
  DB.getDb().prepare("DELETE FROM areas WHERE id=?").run(req.params.id);
  broadcast("data-changed", { resource: "areas" });
  res.json({ ok: true });
});

// ── Schedules ─────────────────────────────────────────
app.get("/api/schedules", auth, (req, res) => {
  res.json(DB.getDb().prepare("SELECT * FROM schedules ORDER BY name").all());
});
app.post("/api/schedules", auth, (req, res) => {
  const { name, type, color, check_in_time, check_out_time, days, tolerance_minutes, falta_minutes, require_geofence, group_shift_ids, vale_despensa_exempt } = req.body;
  const tol   = tolerance_minutes === undefined ? 15 : (tolerance_minutes === null ? null : Number(tolerance_minutes));
  const falta = falta_minutes     === undefined ? 60 : (falta_minutes     === null ? null : Number(falta_minutes));
  const r = DB.getDb().prepare(
    "INSERT INTO schedules (name,type,color,check_in_time,check_out_time,days,tolerance_minutes,falta_minutes,require_geofence,group_shift_ids,vale_despensa_exempt) VALUES (?,?,?,?,?,?,?,?,?,?,?)"
  ).run(
    name,
    type  || "trabajo",
    color || "morning",
    check_in_time  || "09:00",
    check_out_time || "18:00",
    JSON.stringify(days || ["lun","mar","mie","jue","vie"]),
    tol,
    falta,
    require_geofence ? 1 : 0,
    type === 'auto_grupo' ? JSON.stringify(group_shift_ids || []) : null,
    vale_despensa_exempt ? 1 : 0
  );
  broadcast("data-changed", { resource: "schedules" });
  res.json({ id: r.lastInsertRowid });
});
app.put("/api/schedules/:id", auth, (req, res) => {
  const { name, type, color, check_in_time, check_out_time, days, tolerance_minutes, falta_minutes, require_geofence, group_shift_ids, vale_despensa_exempt } = req.body;
  const tol   = tolerance_minutes === null ? null : Number(tolerance_minutes);
  const falta = falta_minutes     === null ? null : Number(falta_minutes);
  DB.getDb().prepare(
    "UPDATE schedules SET name=?,type=?,color=?,check_in_time=?,check_out_time=?,days=?,tolerance_minutes=?,falta_minutes=?,require_geofence=?,group_shift_ids=?,vale_despensa_exempt=? WHERE id=?"
  ).run(name, type||"trabajo", color||"morning", check_in_time, check_out_time, JSON.stringify(days), tol, falta, require_geofence?1:0, type === 'auto_grupo' ? JSON.stringify(group_shift_ids || []) : null, vale_despensa_exempt?1:0, req.params.id);
  broadcast("data-changed", { resource: "schedules" });
  res.json({ ok: true });
});
app.delete("/api/schedules/:id", auth, (req, res) => {
  DB.getDb().prepare("DELETE FROM schedules WHERE id=?").run(req.params.id);
  broadcast("data-changed", { resource: "schedules" });
  res.json({ ok: true });
});

// ── Geofences ─────────────────────────────────────────
app.get("/api/geofences", auth, (req, res) => {
  res.json(DB.getDb().prepare("SELECT * FROM geofences ORDER BY name").all());
});
app.post("/api/geofences", auth, (req, res) => {
  const { name, latitude, longitude, radius_meters } = req.body;
  const r = DB.getDb().prepare(
    "INSERT INTO geofences (name,latitude,longitude,radius_meters) VALUES (?,?,?,?)"
  ).run(name, latitude, longitude, radius_meters || 100);
  broadcast("data-changed", { resource: "geofences" });
  res.json({ id: r.lastInsertRowid });
});
app.put("/api/geofences/:id", auth, (req, res) => {
  const { name, latitude, longitude, radius_meters, active } = req.body;
  DB.getDb().prepare(
    "UPDATE geofences SET name=?,latitude=?,longitude=?,radius_meters=?,active=? WHERE id=?"
  ).run(name, latitude, longitude, radius_meters, active ? 1 : 0, req.params.id);
  broadcast("data-changed", { resource: "geofences" });
  res.json({ ok: true });
});
app.delete("/api/geofences/:id", auth, (req, res) => {
  DB.getDb().prepare("DELETE FROM geofences WHERE id=?").run(req.params.id);
  broadcast("data-changed", { resource: "geofences" });
  res.json({ ok: true });
});

// ── Job Titles ────────────────────────────────────────
app.get("/api/job_titles", auth, (req, res) => {
  res.json(DB.getDb().prepare("SELECT * FROM job_titles ORDER BY name").all());
});
app.post("/api/job_titles", auth, (req, res) => {
  const { name } = req.body;
  if (!name) return res.status(400).json({ error: "Nombre requerido" });
  try {
    const r = DB.getDb().prepare("INSERT INTO job_titles (name) VALUES (?)").run(name);
    broadcast("data-changed", { resource: "job_titles" });
    res.json({ id: r.lastInsertRowid });
  } catch { res.status(400).json({ error: "Ya existe ese puesto" }); }
});
app.put("/api/job_titles/:id", auth, (req, res) => {
  const { name } = req.body;
  if (!name) return res.status(400).json({ error: "Nombre requerido" });
  DB.getDb().prepare("UPDATE job_titles SET name=? WHERE id=?").run(name, req.params.id);
  broadcast("data-changed", { resource: "job_titles" });
  res.json({ ok: true });
});
app.delete("/api/job_titles/:id", auth, (req, res) => {
  DB.getDb().prepare("DELETE FROM job_titles WHERE id=?").run(req.params.id);
  broadcast("data-changed", { resource: "job_titles" });
  res.json({ ok: true });
});

// ── Employees ─────────────────────────────────────────
const EMP_SELECT = `
  SELECT e.*, d.name AS department_name, s.name AS schedule_name, a.name AS area_name, j.name AS job_title_name
  FROM employees e
  LEFT JOIN departments d ON e.department_id  = d.id
  LEFT JOIN schedules   s ON e.schedule_id    = s.id
  LEFT JOIN areas       a ON e.area_id        = a.id
  LEFT JOIN job_titles  j ON e.job_title_id   = j.id
`;
app.get("/api/employees", auth, (req, res) => {
  const rows = DB.getDb().prepare(EMP_SELECT + " ORDER BY e.name").all();
  res.json(rows.map(({ face_descriptor, ...r }) => ({ ...r, has_face: !!face_descriptor })));
});
app.post("/api/employees", auth, (req, res) => {
  const { employee_number, name, last_name, email, phone, nss, curp, rfc, gender, birth_date, hire_date, address, department_id, area_id, job_title_id, schedule_id, geofence_id, pin, photo, is_admin, daily_salary, is_team_leader, imss_date, blood_type } = req.body;
  if (!employee_number || !name) return res.status(400).json({ error: "Número y nombre requeridos" });
  try {
    const r = DB.getDb().prepare(
      "INSERT INTO employees (employee_number,name,last_name,email,phone,nss,curp,rfc,gender,birth_date,hire_date,address,department_id,area_id,job_title_id,schedule_id,geofence_id,pin,photo,is_admin,daily_salary,is_team_leader,imss_date,blood_type) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)"
    ).run(employee_number, name, last_name||null, email||null, phone||null, nss||null, curp||null, rfc||null, gender||null, birth_date||null, hire_date||null, address||null, department_id||null, area_id||null, job_title_id||null, schedule_id||null, geofence_id||null, pin||null, photo||null, is_admin?1:0, daily_salary||null, is_team_leader?1:0, imss_date||null, blood_type||null);
    invalidateFaceCache();
    broadcast("data-changed", { resource: "employees" });
    res.json({ id: r.lastInsertRowid });
  } catch { res.status(400).json({ error: "El número de empleado ya existe" }); }
});

// ── Importación masiva por Excel ─────────────────────────
app.get("/api/employees/import-template", auth, (req, res) => {
  const db = DB.getDb();
  const depts = db.prepare("SELECT name FROM departments ORDER BY name").all().map(r => r.name);
  const titles = db.prepare("SELECT name FROM job_titles ORDER BY name").all().map(r => r.name);
  const scheds = db.prepare("SELECT name FROM schedules ORDER BY name").all().map(r => r.name);

  const headers = ["numero_empleado","nombre","apellido","puesto","departamento","horario","email","telefono","pin","fecha_ingreso"];
  const example = ["1001","Juan","Pérez García", titles[0]||"Operador", depts[0]||"Producción", scheds[0]||"", "juan.perez@empresa.com","5512345678","","2026-01-15"];
  const wsData = XLSX.utils.aoa_to_sheet([headers, example]);
  wsData["!cols"] = headers.map(h => ({ wch: Math.max(16, h.length + 4) }));

  const maxCat = Math.max(depts.length, titles.length, scheds.length, 1);
  const catRows = [["Departamentos existentes","Puestos existentes","Horarios existentes"]];
  for (let i = 0; i < maxCat; i++) catRows.push([depts[i]||"", titles[i]||"", scheds[i]||""]);
  const wsCat = XLSX.utils.aoa_to_sheet(catRows);
  wsCat["!cols"] = [{ wch: 22 }, { wch: 22 }, { wch: 22 }];

  const wsInfo = XLSX.utils.aoa_to_sheet([
    ["Instrucciones"],
    ["- numero_empleado y nombre son obligatorios, el resto es opcional."],
    ["- Si el numero_empleado YA existe en el sistema, esa fila ACTUALIZA los datos del empleado (no lo duplica). Las celdas que dejes vacías no borran lo que el empleado ya tenía guardado."],
    ["- Si el numero_empleado NO existe, se da de alta como empleado nuevo."],
    ["- departamento y puesto: si escribes un nombre que no existe, se crea automáticamente."],
    ["- horario: debe coincidir EXACTO con un horario ya configurado en el sistema (ver hoja Catálogos). Si no coincide, se deja sin horario."],
    ["- pin: si lo dejas vacío, el sistema genera uno automático de 6 dígitos y te lo muestra después de importar (solo aplica a empleados nuevos)."],
    ["- fecha_ingreso: formato AAAA-MM-DD (ejemplo 2026-01-15)."],
    ["- No borres ni cambies el nombre de las columnas de la fila 1."],
  ]);
  wsInfo["!cols"] = [{ wch: 90 }];

  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, wsInfo, "Instrucciones");
  XLSX.utils.book_append_sheet(wb, wsData, "Empleados");
  XLSX.utils.book_append_sheet(wb, wsCat, "Catálogos");

  const base64 = XLSX.write(wb, { type: "base64", bookType: "xlsx" });
  res.json({ filename: "plantilla_empleados_dclock.xlsx", base64 });
});

app.post("/api/employees/import", auth, (req, res) => {
  const { base64 } = req.body;
  if (!base64) return res.status(400).json({ error: "Archivo requerido" });

  let rows;
  try {
    const wb = XLSX.read(base64, { type: "base64" });
    const sheetName = wb.SheetNames.includes("Empleados") ? "Empleados" : wb.SheetNames[0];
    rows = XLSX.utils.sheet_to_json(wb.Sheets[sheetName], { defval: "" });
  } catch {
    return res.status(400).json({ error: "No se pudo leer el archivo. Verifica que sea un .xlsx válido." });
  }

  const db = DB.getDb();
  const findOrCreateDept = db.transaction((name) => {
    const n = String(name).trim();
    if (!n) return null;
    const existing = db.prepare("SELECT id FROM departments WHERE LOWER(name)=LOWER(?)").get(n);
    if (existing) return existing.id;
    return db.prepare("INSERT INTO departments (name) VALUES (?)").run(n).lastInsertRowid;
  });
  const findOrCreateTitle = db.transaction((name) => {
    const n = String(name).trim();
    if (!n) return null;
    const existing = db.prepare("SELECT id FROM job_titles WHERE LOWER(name)=LOWER(?)").get(n);
    if (existing) return existing.id;
    return db.prepare("INSERT INTO job_titles (name) VALUES (?)").run(n).lastInsertRowid;
  });
  const findSchedule = (name) => {
    const n = String(name).trim();
    if (!n) return null;
    const row = db.prepare("SELECT id FROM schedules WHERE LOWER(name)=LOWER(?)").get(n);
    return row ? row.id : null;
  };

  const insertStmt = db.prepare(
    "INSERT INTO employees (employee_number,name,last_name,email,phone,pin,hire_date,department_id,job_title_id,schedule_id) VALUES (?,?,?,?,?,?,?,?,?,?)"
  );
  const updateStmt = db.prepare(
    "UPDATE employees SET name=?,last_name=?,email=?,phone=?,hire_date=?,department_id=?,job_title_id=?,schedule_id=? WHERE id=?"
  );

  const results = { created: [], updated: [], skipped: [], total: rows.length };
  rows.forEach((row, idx) => {
    const rowNum = idx + 2; // +1 header, +1 to be 1-indexed
    const employee_number = String(row.numero_empleado || "").trim();
    const name = String(row.nombre || "").trim();
    if (!employee_number || !name) {
      results.skipped.push({ row: rowNum, reason: "Falta número de empleado o nombre" });
      return;
    }
    const existing = db.prepare("SELECT * FROM employees WHERE employee_number=?").get(employee_number);
    const last_name = String(row.apellido || "").trim() || null;
    const email = String(row.email || "").trim() || null;
    const phone = String(row.telefono || "").trim() || null;
    let hire_date = String(row.fecha_ingreso || "").trim() || null;
    if (hire_date && !/^\d{4}-\d{2}-\d{2}$/.test(hire_date)) hire_date = null;
    const deptGiven = row.departamento && String(row.departamento).trim();
    const titleGiven = row.puesto && String(row.puesto).trim();
    const schedGiven = row.horario && String(row.horario).trim();
    const department_id = deptGiven ? findOrCreateDept(row.departamento) : null;
    const job_title_id = titleGiven ? findOrCreateTitle(row.puesto) : null;
    const schedule_id = schedGiven ? findSchedule(row.horario) : null;
    const scheduleWarning = schedGiven && !schedule_id
      ? ` (horario "${row.horario}" no encontrado, se dejó sin asignar)` : "";

    if (existing) {
      // Actualiza datos del empleado ya existente (re-subir la misma plantilla
      // ya llenada sirve para actualizar, no solo para dar de alta nuevos) —
      // una celda vacía en el archivo NO borra lo que el empleado ya tenía.
      try {
        updateStmt.run(
          name,
          last_name || existing.last_name,
          email || existing.email,
          phone || existing.phone,
          hire_date || existing.hire_date,
          deptGiven ? department_id : existing.department_id,
          titleGiven ? job_title_id : existing.job_title_id,
          schedGiven ? (schedule_id || existing.schedule_id) : existing.schedule_id,
          existing.id
        );
        results.updated.push({ row: rowNum, id: existing.id, employee_number, name, note: scheduleWarning || undefined });
      } catch (e) {
        results.skipped.push({ row: rowNum, employee_number, reason: "Error al actualizar: " + e.message });
      }
      return;
    }

    const pin = String(row.pin || "").trim() || String(Math.floor(100000 + Math.random() * 900000));
    try {
      const r = insertStmt.run(employee_number, name, last_name, email, phone, pin, hire_date, department_id, job_title_id, schedule_id);
      results.created.push({ row: rowNum, id: r.lastInsertRowid, employee_number, name, pin, note: scheduleWarning || undefined });
    } catch (e) {
      results.skipped.push({ row: rowNum, employee_number, reason: "Error al guardar: " + e.message });
    }
  });

  if (results.created.length || results.updated.length) { invalidateFaceCache(); broadcast("data-changed", { resource: "employees" }); }
  res.json(results);
});

app.get("/api/employees/:id", auth, (req, res) => {
  const emp = DB.getDb().prepare(EMP_SELECT + " WHERE e.id=?").get(req.params.id);
  if (!emp) return res.status(404).json({ error: "No encontrado" });
  res.json(emp);
});
app.put("/api/employees/:id", auth, (req, res) => {
  const { employee_number, name, last_name, email, phone, nss, curp, rfc, gender, birth_date, hire_date, address, department_id, area_id, job_title_id, schedule_id, geofence_id, pin, photo, active, is_admin, daily_salary, is_team_leader, imss_date, blood_type } = req.body;
  DB.getDb().prepare(
    "UPDATE employees SET employee_number=?,name=?,last_name=?,email=?,phone=?,nss=?,curp=?,rfc=?,gender=?,birth_date=?,hire_date=?,address=?,department_id=?,area_id=?,job_title_id=?,schedule_id=?,geofence_id=?,pin=?,photo=?,active=?,is_admin=?,daily_salary=?,is_team_leader=?,imss_date=?,blood_type=? WHERE id=?"
  ).run(employee_number, name, last_name||null, email||null, phone||null, nss||null, curp||null, rfc||null, gender||null, birth_date||null, hire_date||null, address||null, department_id||null, area_id||null, job_title_id||null, schedule_id||null, geofence_id||null, pin||null, photo||null, active?1:0, is_admin?1:0, daily_salary||null, is_team_leader?1:0, imss_date||null, blood_type||null, req.params.id);
  broadcast("data-changed", { resource: "employees" });
  res.json({ ok: true });
});
app.patch("/api/employees/:id", auth, (req, res) => {
  try {
    const { active } = req.body;
    DB.getDb().prepare("UPDATE employees SET active=? WHERE id=?").run(active ? 1 : 0, req.params.id);
    invalidateFaceCache();
    broadcast("data-changed", { resource: "employees" });
    res.json({ ok: true });
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});
app.delete("/api/employees/:id", auth, (req, res) => {
  try {
    const db = DB.getDb();
    // Auditoría: borrar un empleado se lleva en cascada sus checadas, vacaciones/
    // incapacidades/permisos y pagos de nómina (ON DELETE CASCADE) — se guarda copia
    // de cada uno antes de que desaparezcan de esta base, para no perder la evidencia.
    const actor = actorFromReq(req);
    for (const row of db.prepare("SELECT * FROM check_ins WHERE employee_id=?").all(req.params.id)) {
      recordAudit("check_in", row.id, "delete", row, actor);
    }
    for (const row of db.prepare("SELECT * FROM vacation_requests WHERE employee_id=?").all(req.params.id)) {
      recordAudit("vacation_request", row.id, "delete", row, actor);
    }
    for (const row of db.prepare("SELECT * FROM absence_notes WHERE employee_id=?").all(req.params.id)) {
      recordAudit("absence_note", row.id, "delete", row, actor);
    }
    for (const row of db.prepare("SELECT * FROM payroll_payments WHERE employee_id=?").all(req.params.id)) {
      recordAudit("payroll_payment", row.id, "delete", row, actor);
    }
    db.prepare("DELETE FROM check_ins WHERE employee_id=?").run(req.params.id);
    db.prepare("DELETE FROM employees WHERE id=?").run(req.params.id);
    invalidateFaceCache();
    broadcast("data-changed", { resource: "employees" });
    res.json({ ok: true });
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

// ── Schedule Assignments ──────────────────────────────
app.get("/api/assignments", auth, (req, res) => {
  const { start, end } = req.query;
  if (!start || !end) return res.status(400).json({ error: "start y end requeridos" });
  res.json(DB.getDb().prepare(
    "SELECT employee_id, date, schedule_id FROM schedule_assignments WHERE date >= ? AND date <= ? ORDER BY date"
  ).all(start, end));
});

app.post("/api/assignments", auth, (req, res) => {
  const { employee_id, date, schedule_id } = req.body;
  if (!employee_id || !date || !schedule_id) return res.status(400).json({ error: "Datos incompletos" });
  DB.getDb().prepare(
    "INSERT OR REPLACE INTO schedule_assignments (employee_id, date, schedule_id) VALUES (?,?,?)"
  ).run(employee_id, date, schedule_id);
  broadcast("data-changed", { resource: "assignments" });
  res.json({ ok: true });
});

app.delete("/api/assignments/:empId/:date", auth, (req, res) => {
  DB.getDb().prepare(
    "DELETE FROM schedule_assignments WHERE employee_id=? AND date=?"
  ).run(req.params.empId, req.params.date);
  broadcast("data-changed", { resource: "assignments" });
  res.json({ ok: true });
});

app.post("/api/assignments/bulk", auth, (req, res) => {
  const { assignments } = req.body; // [{employee_id, date, schedule_id}]
  if (!Array.isArray(assignments) || !assignments.length)
    return res.status(400).json({ error: "assignments[] requerido" });
  const stmt = DB.getDb().prepare(
    "INSERT OR REPLACE INTO schedule_assignments (employee_id, date, schedule_id) VALUES (?,?,?)"
  );
  const tx = DB.getDb().transaction(() => {
    for (const a of assignments) {
      if (a.schedule_id === null) {
        DB.getDb().prepare("DELETE FROM schedule_assignments WHERE employee_id=? AND date=?").run(a.employee_id, a.date);
      } else {
        stmt.run(a.employee_id, a.date, a.schedule_id);
      }
    }
  });
  tx();
  broadcast("data-changed", { resource: "assignments" });
  res.json({ ok: true, count: assignments.length });
});

// ── Check-ins ─────────────────────────────────────────
app.post("/api/checkin", (req, res) => {
  const { employee_id, type, latitude, longitude, geofence_id, device_id } = req.body;
  if (!employee_id || !["entrada","salida"].includes(type)) {
    return res.status(400).json({ error: "Datos inválidos" });
  }
  const emp = DB.getDb().prepare("SELECT * FROM employees WHERE id=? AND active=1").get(employee_id);
  if (!emp) return res.status(404).json({ error: "Empleado no encontrado" });

  const ts = nowMX();
  const db2 = DB.getDb();

  if (type === "entrada" && dailyHoursLimitReached(db2, employee_id, ts)) {
    return res.status(403).json({
      error: "limite_horas_alcanzado",
      message: `Ya alcanzó su jornada máxima de ${getMaxDailyHours(db2)} horas hoy.`,
    });
  }

  const r = db2.prepare(
    "INSERT INTO check_ins (employee_id,type,timestamp,latitude,longitude,geofence_id,device_id) VALUES (?,?,?,?,?,?,?)"
  ).run(employee_id, type, ts, latitude||null, longitude||null, geofence_id||null, device_id||null);

  let attendance_status = null, detected_schedule_id = null;
  if (type === 'entrada') {
    const allScheds = db2.prepare("SELECT * FROM schedules").all();
    const { scheds } = detectionScopeFor(db2, employee_id, ts.slice(0, 10), allScheds);
    const detected = detectShift(ts, scheds);
    if (detected) {
      attendance_status = calcAttendanceStatus(detected.delta, detected.shift.tolerance_minutes, detected.shift.falta_minutes);
      detected_schedule_id = detected.shift.id;
      db2.prepare("UPDATE check_ins SET attendance_status=?, detected_schedule_id=? WHERE id=?")
        .run(attendance_status, detected_schedule_id, r.lastInsertRowid);
    }
  }

  const checkin = {
    id: r.lastInsertRowid,
    employee_id,
    employee_name: emp.name,
    employee_number: emp.employee_number,
    photo: emp.photo || null,
    type,
    timestamp: ts,
    latitude, longitude,
    attendance_status,
  };
  broadcast("checkin", checkin);
  res.json({ ok: true, checkin });
});

app.get("/api/checkins", auth, (req, res) => {
  const { date, employee_id, type, limit = 200 } = req.query;
  let sql = `SELECT ci.*, e.name AS employee_name, e.last_name AS employee_last_name, e.employee_number, e.photo AS employee_photo,
                    e.department_id AS employee_department_id, g.name AS geofence_name
             FROM check_ins ci
             JOIN employees e ON ci.employee_id=e.id
             LEFT JOIN geofences g ON ci.geofence_id=g.id
             WHERE ci.deleted_at IS NULL`;
  const params = [];
  if (date)        { sql += " AND date(ci.timestamp)=?"; params.push(date); }
  if (employee_id) { sql += " AND ci.employee_id=?";    params.push(employee_id); }
  if (type)        { sql += " AND ci.type=?";           params.push(type); }
  sql += " ORDER BY ci.timestamp DESC LIMIT ?";
  params.push(Number(limit));
  res.json(DB.getDb().prepare(sql).all(...params));
});

app.get("/api/checkins/period", auth, (req, res) => {
  const { from, to, employee_id } = req.query;
  if (!from || !to) return res.status(400).json({ error: "from y to requeridos" });
  let sql = `SELECT ci.*, e.id AS emp_id, e.name AS employee_name, e.last_name AS employee_last_name,
                    e.employee_number, e.photo AS employee_photo, e.department_id AS employee_department_id,
                    g.name AS geofence_name
             FROM check_ins ci
             JOIN employees e ON ci.employee_id=e.id
             LEFT JOIN geofences g ON ci.geofence_id=g.id
             WHERE ci.deleted_at IS NULL AND date(ci.timestamp)>=? AND date(ci.timestamp)<=? AND e.active=1`;
  const params = [from, to];
  if (employee_id) { sql += " AND ci.employee_id=?"; params.push(employee_id); }
  sql += " ORDER BY e.name, e.last_name, ci.timestamp";
  res.json(DB.getDb().prepare(sql).all(...params));
});

app.get("/api/dashboard/heatmap", auth, (req, res) => {
  const since = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const rows = DB.getDb().prepare(`
    SELECT type,
           CAST(strftime('%w', timestamp) AS INTEGER) AS dow,
           CAST(strftime('%H', timestamp) AS INTEGER) AS hour,
           COUNT(*) AS n
    FROM check_ins
    WHERE deleted_at IS NULL AND date(timestamp) >= ?
    GROUP BY type, dow, hour
  `).all(since);
  res.json(rows);
});

app.get("/api/checkins/today", auth, (req, res) => {
  const today = nowMX().slice(0, 10);
  const rows = DB.getDb().prepare(`
    SELECT ci.*, e.name AS employee_name, e.last_name AS employee_last_name, e.employee_number, e.photo AS employee_photo,
           g.name AS geofence_name
    FROM check_ins ci
    JOIN employees e ON ci.employee_id=e.id
    LEFT JOIN geofences g ON ci.geofence_id=g.id
    WHERE ci.deleted_at IS NULL AND date(ci.timestamp)=?
    ORDER BY ci.timestamp DESC
  `).all(today);
  res.json(rows);
});

// Borrado = soft-delete: el registro se oculta pero nunca se quita de la base,
// y se guarda copia (snapshot) en audit_log + se reporta al servidor externo de
// licencias — así no se puede alegar en una demanda que el checador permite
// alterar/eliminar evidencia sin dejar rastro.
app.delete("/api/checkins/:id", auth, (req, res) => {
  const db = DB.getDb();
  const row = db.prepare("SELECT * FROM check_ins WHERE id=? AND deleted_at IS NULL").get(req.params.id);
  if (!row) return res.status(404).json({ error: "Registro no encontrado" });
  db.prepare("UPDATE check_ins SET deleted_at=datetime('now','localtime'), deleted_by=? WHERE id=?")
    .run(actorFromReq(req), req.params.id);
  recordAudit("check_in", row.id, "delete", row, actorFromReq(req));
  res.json({ ok: true });
});

app.delete("/api/checkins", auth, (req, res) => {
  const db = DB.getDb();
  const { before } = req.query;
  const actor = actorFromReq(req);
  const rows = before
    ? db.prepare("SELECT * FROM check_ins WHERE deleted_at IS NULL AND date(timestamp) < ?").all(before)
    : db.prepare("SELECT * FROM check_ins WHERE deleted_at IS NULL").all();
  const tx = db.transaction(() => {
    const stmt = db.prepare("UPDATE check_ins SET deleted_at=datetime('now','localtime'), deleted_by=? WHERE id=?");
    for (const row of rows) {
      stmt.run(actor, row.id);
      recordAudit("check_in", row.id, "delete", row, actor);
    }
  });
  tx();
  res.json({ ok: true });
});

app.get("/api/checkins/live", (req, res) => {
  const token = req.headers["x-auth-token"] || req.query.t;
  if (!DB.validateSession(token)) return res.status(401).json({ error: "No autorizado" });
  res.setHeader("Content-Type",  "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection",    "keep-alive");
  res.flushHeaders();
  res.write("event: connected\ndata: {}\n\n");
  sseClients.add(res);
  req.on("close", () => sseClients.delete(res));
});

app.get("/api/employees/report", auth, (req, res) => {
  res.json(DB.getDb().prepare(EMP_SELECT + " WHERE e.active=1 ORDER BY e.name, e.last_name").all());
});

app.get("/api/schedule-status", auth, (req, res) => {
  const { from, to } = req.query;
  if (!from || !to) return res.status(400).json({ error: "from y to requeridos" });
  const db = DB.getDb();
  const emps = db.prepare(`
    SELECT e.id AS employee_id, e.schedule_id,
           s.type AS sched_type, s.days AS sched_days
    FROM employees e
    LEFT JOIN schedules s ON e.schedule_id=s.id
    WHERE e.active=1
  `).all();
  const assignments = db.prepare(`
    SELECT sa.employee_id, sa.date, s.type AS sched_type, s.name AS sched_name
    FROM schedule_assignments sa
    JOIN schedules s ON sa.schedule_id=s.id
    WHERE sa.date>=? AND sa.date<=?
  `).all(from, to);
  res.json({ emps, assignments });
});

// Horas extraordinarias (Cuarta fraccion I de la ley de registro electronico de
// jornada, DOF 16/12/2026): lo que el empleado trabaja de mas sobre la duracion
// de SU horario asignado (check_in_time -> check_out_time), no un numero fijo
// igual para todos. Resta 24h si el turno cruza medianoche (ej. turno nocturno).
function minOfDay(hhmm) {
  if (!hhmm) return null;
  const [h, m] = hhmm.split(':').map(Number);
  return (h || 0) * 60 + (m || 0);
}
function ordinaryShiftHours(checkIn, checkOut) {
  const a = minOfDay(checkIn), b = minOfDay(checkOut);
  if (a == null || b == null) return null;
  let mins = b - a;
  if (mins <= 0) mins += 24 * 60;
  return mins / 60;
}

function computeAttendanceReport(from, to) {
  const db = DB.getDb();
  const DAY_NAMES = ['dom','lun','mar','mie','jue','vie','sab'];
  const dates = [];
  let cur = new Date(from + 'T12:00:00');
  const end = new Date(to + 'T12:00:00');
  while (cur <= end) { dates.push(cur.toLocaleDateString('en-CA')); cur.setDate(cur.getDate()+1); }
  const emps = db.prepare(`
    SELECT e.id, e.name, e.last_name, e.employee_number, e.photo, e.curp, e.rfc,
           jt.name AS job_title_name,
           s.id AS sched_id, s.name AS sched_name, s.check_in_time, s.check_out_time,
           s.tolerance_minutes, s.falta_minutes, s.days, s.type AS sched_type, s.group_shift_ids
    FROM employees e LEFT JOIN schedules s ON e.schedule_id=s.id
    LEFT JOIN job_titles jt ON e.job_title_id=jt.id
    WHERE e.active=1 ORDER BY e.name, e.last_name
  `).all();
  const overrides = db.prepare(`
    SELECT sa.employee_id, sa.date, s.id AS sched_id, s.name AS sched_name,
           s.check_in_time, s.check_out_time, s.tolerance_minutes, s.falta_minutes, s.days, s.type AS sched_type, s.group_shift_ids
    FROM schedule_assignments sa JOIN schedules s ON sa.schedule_id=s.id
    WHERE sa.date>=? AND sa.date<=?
  `).all(from, to);
  const checkins = db.prepare(`
    SELECT ci.employee_id, date(ci.timestamp) AS date, ci.timestamp,
           ci.attendance_status, ci.detected_schedule_id, s.name AS detected_sched_name
    FROM check_ins ci LEFT JOIN schedules s ON ci.detected_schedule_id=s.id
    WHERE ci.type='entrada' AND ci.deleted_at IS NULL AND date(ci.timestamp)>=? AND date(ci.timestamp)<=?
    ORDER BY ci.timestamp ASC
  `).all(from, to);
  const checkouts = db.prepare(`
    SELECT employee_id, date(timestamp) AS date, timestamp
    FROM check_ins WHERE type='salida' AND deleted_at IS NULL AND date(timestamp)>=? AND date(timestamp)<=?
    ORDER BY timestamp DESC
  `).all(from, to);
  const breaks = db.prepare(`
    SELECT employee_id, date(timestamp) AS date, timestamp, type
    FROM check_ins WHERE type IN ('inicio_descanso','fin_descanso') AND deleted_at IS NULL AND date(timestamp)>=? AND date(timestamp)<=?
    ORDER BY timestamp ASC
  `).all(from, to);
  const standbys = db.prepare("SELECT * FROM standby_records WHERE date >= ? AND date <= ?").all(from, to);
  const overrideMap = {};
  for (const o of overrides) overrideMap[`${o.employee_id}_${o.date}`] = o;
  const standbyMap = {};
  for (const s of standbys) standbyMap[`${s.employee_id}_${s.date}`] = s;
  const checkinMap = {};
  for (const ci of checkins) { const k=`${ci.employee_id}_${ci.date}`; if(!checkinMap[k])checkinMap[k]=ci; }
  const checkoutMap = {};
  for (const co of checkouts) { const k=`${co.employee_id}_${co.date}`; if(!checkoutMap[k])checkoutMap[k]=co; }
  // Empareja inicio/fin de descanso por empleado+dia (ya vienen ordenados ASC) y suma los minutos.
  // Tambien guarda el primer inicio y ultimo fin del dia para mostrarlos en el reporte
  // (igual que entrada/salida) — antes solo se sumaban los minutos, no se veian las horas.
  const breakMinsMap = {}, breakFirstInMap = {}, breakLastOutMap = {};
  { const open = {};
    for (const b of breaks) {
      const k = `${b.employee_id}_${b.date}`;
      if (b.type === 'inicio_descanso') {
        open[k] = b.timestamp;
        if (!breakFirstInMap[k]) breakFirstInMap[k] = b.timestamp;
      }
      else if (b.type === 'fin_descanso' && open[k]) {
        const mins = (new Date(b.timestamp.replace(' ','T')) - new Date(open[k].replace(' ','T'))) / 60000;
        if (mins > 0) breakMinsMap[k] = (breakMinsMap[k] || 0) + mins;
        breakLastOutMap[k] = b.timestamp;
        delete open[k];
      }
    }
  }
  const todayStr = new Date().toLocaleDateString('en-CA', { timeZone: getTimezone() });
  const report = emps.map(emp => {
    const days = dates.map(date => {
      const dow = DAY_NAMES[new Date(date+'T12:00:00').getDay()];
      const override = overrideMap[`${emp.id}_${date}`];
      const expected = override || emp;
      let shouldWork = false;
      // 'auto_grupo' tambien es dia de trabajo (solo que el turno exacto se detecta por
      // checada, no esta fijo de antemano) — por eso cuenta igual que 'trabajo' aqui.
      if (expected.sched_type==='trabajo' || expected.sched_type==='auto_grupo') {
        // Override explícito de fecha → el admin eligió este horario para ESE día específico
        if (override) { shouldWork = true; }
        else if (expected.days) { try { shouldWork = JSON.parse(expected.days).includes(dow); } catch {} }
      }
      const ci = checkinMap[`${emp.id}_${date}`];
      let status = 'no_aplica', detectedShiftName = null, deviation = false;
      // disponibilidad: no requiere checada, default = disponible (solo en días del horario)
      if (expected.sched_type === 'disponibilidad') {
        let shouldStandby = false;
        if (expected.days) { try { shouldStandby = JSON.parse(expected.days).includes(dow); } catch {} }
        if (shouldStandby) {
          const rec = standbyMap[`${emp.id}_${date}`];
          status = rec ? rec.status : 'disponible';
        }
        // días fuera del campo 'days' quedan como no_aplica
      // override explícito de tipo no-trabajo (descanso, vacaciones, incapacidad)
      } else if (override && override.sched_type !== 'trabajo') {
        status = override.sched_type || 'no_aplica';
      } else if (shouldWork) {
        if (!ci) {
          // No marcar falta en dias que aun no pasan ni en el dia de hoy
          // (todavia puede checar mas tarde) — solo dias estrictamente
          // anteriores a hoy cuentan como falta real.
          status = date < todayStr ? 'falta' : 'pendiente';
        }
        else {
          status = ci.attendance_status || 'a_tiempo';
          detectedShiftName = ci.detected_sched_name || null;
          if (ci.detected_schedule_id && expected.sched_id && ci.detected_schedule_id !== expected.sched_id) {
            // Si el horario esperado es un grupo automatico, el turno detectado es uno de
            // sus miembros por diseño — eso es el funcionamiento normal, no una desviación.
            let isGroupMember = false;
            if (expected.sched_type === 'auto_grupo') {
              try { isGroupMember = (JSON.parse(expected.group_shift_ids || '[]')).includes(ci.detected_schedule_id); } catch {}
            }
            if (!isGroupMember) deviation = true;
          }
        }
      }
      // si hay registro aunque el día no sea "shouldWork", mostrar igual
      if (!shouldWork && ci && status === 'no_aplica') {
        status = ci.attendance_status || 'a_tiempo';
        detectedShiftName = ci.detected_sched_name || null;
      }
      const co = checkoutMap[`${emp.id}_${date}`];
      const dayKey = `${emp.id}_${date}`;
      const breakMins = breakMinsMap[dayKey] || 0;
      const descansoIn = breakFirstInMap[dayKey] || null;
      const descansoOut = breakLastOutMap[dayKey] || null;
      let hours_worked = null, hours_break = null, hours_ordinary = null, hours_extra = null;
      if (ci && co) {
        const mins = (new Date(co.timestamp.replace(' ','T')) - new Date(ci.timestamp.replace(' ','T'))) / 60000 - breakMins;
        if (mins > 0) hours_worked = Math.round(mins / 6) / 10; // 1 decimal
        if (breakMins > 0) hours_break = Math.round(breakMins / 6) / 10;
        if (hours_worked != null) {
          const ordinary = ordinaryShiftHours(expected.check_in_time, expected.check_out_time);
          if (ordinary != null) {
            hours_extra = Math.max(0, Math.round((hours_worked - ordinary) * 10) / 10);
            hours_ordinary = Math.round(Math.min(hours_worked, ordinary) * 10) / 10;
          } else {
            hours_ordinary = hours_worked;
          }
        }
      }
      return { date, dow, status, checkin_time: ci ? ci.timestamp.slice(11,16) : null, salida_time: co ? co.timestamp.slice(11,16) : null, checkin_ts: ci ? ci.timestamp : null, salida_ts: co ? co.timestamp : null, descanso_in_time: descansoIn ? descansoIn.slice(11,16) : null, descanso_out_time: descansoOut ? descansoOut.slice(11,16) : null, hours_worked, hours_break, hours_ordinary, hours_extra, detectedShiftName, deviation, expectedShiftName: expected.sched_name || null, schedule_id: expected.sched_id || null, shouldWork };
    });
    const s = days.reduce((a,d)=>{ if(d.status==='a_tiempo')a.aT++; else if(d.status==='retardo')a.ret++; else if(d.status==='falta')a.falt++; if(d.deviation)a.dev++; if(d.hours_worked)a.totalHrs=Math.round((a.totalHrs+d.hours_worked)*10)/10; if(d.hours_break)a.totalBreakHrs=Math.round((a.totalBreakHrs+d.hours_break)*10)/10; if(d.hours_extra)a.totalExtraHrs=Math.round((a.totalExtraHrs+d.hours_extra)*10)/10; return a; },{aT:0,ret:0,falt:0,dev:0,totalHrs:0,totalBreakHrs:0,totalExtraHrs:0});
    return { id:emp.id, name:[emp.name,emp.last_name].filter(Boolean).join(' '), employee_number:emp.employee_number, photo:emp.photo, curp:emp.curp||null, rfc:emp.rfc||null, job_title:emp.job_title_name||null, defaultShift:emp.sched_name||'—', days, summary:s };
  });
  return { dates, report };
}

app.get("/api/attendance-report", auth, (req, res) => {
  const { from, to } = req.query;
  if (!from || !to) return res.status(400).json({ error: "from y to requeridos" });
  res.json(computeAttendanceReport(from, to));
});

// ── Reporte de incidencias: faltas/retardos (detectados por checada) +
// vacaciones/incapacidad/permiso (solicitudes aprobadas), todo junto por rango de fechas ──
app.get("/api/reports/incidencias", auth, (req, res) => {
  const { from, to } = req.query;
  if (!from || !to) return res.status(400).json({ error: "from y to requeridos" });
  const db = DB.getDb();
  const { report } = computeAttendanceReport(from, to);
  const incidents = [];
  for (const emp of report) {
    for (const d of emp.days) {
      if (d.status === "falta" || d.status === "retardo") {
        incidents.push({
          employee_id: emp.id, employee_name: emp.name, employee_number: emp.employee_number,
          date: d.date, date_end: null, type: d.status,
          detail: d.status === "retardo" && d.checkin_time ? `Entrada ${d.checkin_time}` : null,
        });
      }
    }
  }
  // Solicitudes aprobadas de vacaciones/incapacidad/permiso que caen dentro del rango
  const reqs = db.prepare(`
    SELECT vr.employee_id, e.name, e.last_name, e.employee_number, vr.start_date, vr.end_date, vr.days_count, vr.type, vr.notes
    FROM vacation_requests vr JOIN employees e ON vr.employee_id=e.id
    WHERE vr.status='approved' AND vr.start_date<=? AND vr.end_date>=?
    ORDER BY vr.start_date
  `).all(to, from);
  for (const r of reqs) {
    incidents.push({
      employee_id: r.employee_id, employee_name: [r.name, r.last_name].filter(Boolean).join(" "), employee_number: r.employee_number,
      date: r.start_date, date_end: r.end_date !== r.start_date ? r.end_date : null,
      type: r.type || "vacation", detail: r.notes || null, days_count: r.days_count,
    });
  }
  incidents.sort((a, b) => a.date < b.date ? -1 : a.date > b.date ? 1 : 0);
  res.json({ incidents });
});

app.get("/api/stats/week", auth, (req, res) => {
  const db = DB.getDb();
  const days = [];
  for (let i = 6; i >= 0; i--) {
    const d = new Date();
    d.setDate(d.getDate() - i);
    const date = d.toLocaleDateString('en-CA', { timeZone: getTimezone() });
    const present = db.prepare(
      "SELECT COUNT(DISTINCT employee_id) AS n FROM check_ins WHERE type='entrada' AND date(timestamp)=?"
    ).get(date).n;
    days.push({ date, present });
  }
  res.json(days);
});

app.get("/api/stats", auth, (req, res) => {
  const db = DB.getDb();
  const today = new Date().toLocaleDateString('en-CA', { timeZone: getTimezone() });
  const totalEmployees = db.prepare("SELECT COUNT(*) AS n FROM employees WHERE active=1").get().n;
  const presentToday   = db.prepare("SELECT COUNT(DISTINCT employee_id) AS n FROM check_ins WHERE type='entrada' AND date(timestamp)=?").get(today).n;
  const checkinsToday  = db.prepare("SELECT COUNT(*) AS n FROM check_ins WHERE date(timestamp)=?").get(today).n;
  const insideNow = db.prepare(`
    SELECT COUNT(*) AS n FROM employees e
    WHERE e.active=1 AND (
      SELECT type FROM check_ins WHERE employee_id=e.id AND date(timestamp)=?
      ORDER BY timestamp DESC LIMIT 1
    )='entrada'
  `).get(today).n;
  const insideList = db.prepare(`
    SELECT e.id, e.name, e.last_name, e.photo, e.employee_number,
           ci.timestamp AS last_checkin
    FROM employees e
    JOIN check_ins ci ON ci.employee_id=e.id
    WHERE ci.id=(
      SELECT id FROM check_ins WHERE employee_id=e.id AND date(timestamp)=?
      ORDER BY timestamp DESC LIMIT 1
    ) AND ci.type='entrada' AND e.active=1
    ORDER BY ci.timestamp DESC
  `).all(today);
  const absentToday = Math.max(0, totalEmployees - presentToday);
  res.json({ totalEmployees, presentToday, checkinsToday, insideNow, insideList, absentToday, date: today });
});

// ── Vacation ──────────────────────────────────────────

// LFT art. 76 reformado 27-12-2022
// Años 1-5: 12,14,16,18,20. Año 6+: 22 + 2 por cada 5 años adicionales
function lftDaysForYears(years) {
  if (years < 1)  return 0;
  if (years <= 5) return 10 + years * 2;          // 1→12 … 5→20
  return 22 + Math.floor((years - 6) / 5) * 2;   // 6-10→22, 11-15→24, 16-20→26…
}

function calcVacationBalance(db, employeeId, year) {
  const emp = db.prepare("SELECT hire_date FROM employees WHERE id=?").get(employeeId);
  let lft_days = 0;
  if (emp?.hire_date) {
    const hired    = new Date(emp.hire_date + 'T12:00:00');
    const yearEnd  = new Date(year + '-12-31T12:00:00');
    // Cap at today: don't count years not yet completed
    const refDate  = yearEnd < new Date() ? yearEnd : new Date();
    const years    = Math.floor((refDate - hired) / (365.25 * 24 * 3600 * 1000));
    lft_days = lftDaysForYears(years);
  }
  let bal = db.prepare("SELECT * FROM vacation_balances WHERE employee_id=? AND year=?").get(employeeId, year);
  if (!bal) {
    db.prepare("INSERT INTO vacation_balances (employee_id,year,days_granted,days_used) VALUES (?,?,?,0)")
      .run(employeeId, year, lft_days);
    bal = db.prepare("SELECT * FROM vacation_balances WHERE employee_id=? AND year=?").get(employeeId, year);
  } else if (lft_days >= 0 && bal.days_granted !== lft_days && (
      bal.days_granted < lft_days ||                           // LFT exige más → dar más
      (bal.days_granted > lft_days && bal.days_used === 0)    // calculado de más (bug año-fin) y sin días usados → corregir
    )) {
    db.prepare("UPDATE vacation_balances SET days_granted=? WHERE employee_id=? AND year=?")
      .run(lft_days, employeeId, year);
    bal = db.prepare("SELECT * FROM vacation_balances WHERE employee_id=? AND year=?").get(employeeId, year);
  }
  return { ...bal, days_available: Math.max(0, bal.days_granted - bal.days_used) };
}

app.get("/api/vacation/requests", auth, (req, res) => {
  const { status, employee_id } = req.query;
  let sql = `SELECT vr.*, e.name, e.last_name, e.employee_number, e.photo, e.hire_date,
             COALESCE(e.daily_salary, pc.monthly_salary/30.0) as daily_salary
             FROM vacation_requests vr JOIN employees e ON vr.employee_id=e.id
             LEFT JOIN payroll_config pc ON pc.employee_id=e.id WHERE 1=1`;
  const params = [];
  if (status) { sql += " AND vr.status=?"; params.push(status); }
  if (employee_id) { sql += " AND vr.employee_id=?"; params.push(employee_id); }
  sql += " ORDER BY vr.requested_at DESC";
  const rows = DB.getDb().prepare(sql).all(...params);
  // Attach prima_vacacional and art78_ok for each request
  const db = DB.getDb();
  rows.forEach(r => {
    r.prima_vacacional = r.daily_salary ? Math.round(r.daily_salary * r.days_count * 0.25 * 100) / 100 : null;
    // Art. 78: check if employee has any approved block of >= 12 days in this year
    const reqYear = new Date(r.start_date).getFullYear();
    const big = db.prepare(`SELECT COUNT(*) as c FROM vacation_requests WHERE employee_id=? AND status='approved' AND days_count>=12 AND strftime('%Y',start_date)=?`).get(r.employee_id, String(reqYear));
    r.art78_ok = big.c > 0;
  });
  res.json(rows);
});

app.post("/api/vacation/requests", auth, (req, res) => {
  const { employee_id, start_date, end_date, days_count, notes, type } = req.body;
  if (!employee_id || !start_date || !end_date || !days_count)
    return res.status(400).json({ error: "Datos incompletos" });
  const validType = ['vacation','incapacidad','permiso'].includes(type) ? type : 'vacation';
  const r = DB.getDb().prepare(
    "INSERT INTO vacation_requests (employee_id,start_date,end_date,days_count,notes,type) VALUES (?,?,?,?,?,?)"
  ).run(employee_id, start_date, end_date, days_count, notes||null, validType);
  res.json({ id: r.lastInsertRowid, ok: true });
});

app.put("/api/vacation/requests/:id", auth, (req, res) => {
  const { status, review_notes } = req.body;
  if (!['approved','rejected','pending'].includes(status))
    return res.status(400).json({ error: "status inválido" });
  const db = DB.getDb();
  const vr = db.prepare("SELECT * FROM vacation_requests WHERE id=?").get(req.params.id);
  if (!vr) return res.status(404).json({ error: "Solicitud no encontrada" });

  db.prepare("UPDATE vacation_requests SET status=?,reviewed_at=datetime('now','localtime'),review_notes=? WHERE id=?")
    .run(status, review_notes||null, req.params.id);

  if (status === 'approved' && vr.status !== 'approved') {
    // auto-assign vacaciones schedule to each day in range
    const vacSched = db.prepare("SELECT id FROM schedules WHERE type='vacaciones' LIMIT 1").get();
    if (vacSched) {
      const stmt = db.prepare("INSERT OR REPLACE INTO schedule_assignments (employee_id,date,schedule_id) VALUES (?,?,?)");
      const tx = db.transaction(() => {
        const cur = new Date(vr.start_date + 'T12:00:00');
        const endD = new Date(vr.end_date + 'T12:00:00');
        while (cur <= endD) {
          stmt.run(vr.employee_id, cur.toLocaleDateString('en-CA'), vacSched.id);
          cur.setDate(cur.getDate() + 1);
        }
      });
      tx();
    }
    // deduct from balance
    const year = new Date(vr.start_date).getFullYear();
    const bal = calcVacationBalance(db, vr.employee_id, year);
    db.prepare("UPDATE vacation_balances SET days_used=days_used+? WHERE employee_id=? AND year=?")
      .run(vr.days_count, vr.employee_id, year);
  }

  if (status === 'rejected' && vr.status === 'approved') {
    // refund days
    const year = new Date(vr.start_date).getFullYear();
    db.prepare("UPDATE vacation_balances SET days_used=MAX(0,days_used-?) WHERE employee_id=? AND year=?")
      .run(vr.days_count, vr.employee_id, year);
  }

  res.json({ ok: true });
});

app.get("/api/vacation/balance/:empId", auth, (req, res) => {
  const db = DB.getDb();
  const year = parseInt(req.query.year) || new Date().getFullYear();
  const bal = calcVacationBalance(db, req.params.empId, year);
  const history = db.prepare(
    "SELECT * FROM vacation_requests WHERE employee_id=? ORDER BY requested_at DESC LIMIT 50"
  ).all(req.params.empId);
  const emp = db.prepare(`SELECT e.hire_date, e.daily_salary, e.name, e.last_name, e.employee_number,
    COALESCE(e.daily_salary, pc.monthly_salary/30.0) as effective_daily_salary
    FROM employees e LEFT JOIN payroll_config pc ON pc.employee_id=e.id WHERE e.id=?`).get(req.params.empId);

  // Art. 81: deadline = anniversary in `year` + 6 months
  let deadline = null, years_of_service = 0, anniversary = null;
  if (emp?.hire_date) {
    const hired = new Date(emp.hire_date + 'T12:00:00');
    const anniv = new Date(year, hired.getMonth(), hired.getDate());
    anniversary = anniv.toISOString().slice(0, 10);
    deadline = new Date(anniv); deadline.setMonth(deadline.getMonth() + 6);
    deadline = deadline.toISOString().slice(0, 10);
    const yearEnd = new Date(year + '-12-31T12:00:00');
    const ref = yearEnd < new Date() ? yearEnd : new Date();
    years_of_service = Math.floor((ref - hired) / (365.25 * 24 * 3600 * 1000));
  }
  // Art. 78: has any approved block >= 12 days this year?
  const big12 = db.prepare(`SELECT COUNT(*) as c FROM vacation_requests WHERE employee_id=? AND status='approved' AND days_count>=12 AND strftime('%Y',start_date)=?`).get(req.params.empId, String(year));
  const art78_ok = big12.c > 0;

  // Prima vacacional (Art. 80) — use daily_salary or monthly_salary/30 from nómina
  const eff = emp?.effective_daily_salary || null;
  const prima_por_dia = eff ? Math.round(eff * 0.25 * 100) / 100 : null;

  res.json({ balance: bal, history, hire_date: emp?.hire_date || null, daily_salary: eff, years_of_service, anniversary, deadline, art78_ok, prima_por_dia });
});

app.post("/api/vacation/balance/:empId", auth, (req, res) => {
  const { year, days_granted, days_used } = req.body;
  const y = year || new Date().getFullYear();
  DB.getDb().prepare(
    "INSERT INTO vacation_balances (employee_id,year,days_granted,days_used) VALUES (?,?,?,?) ON CONFLICT(employee_id,year) DO UPDATE SET days_granted=excluded.days_granted, days_used=excluded.days_used"
  ).run(req.params.empId, y, days_granted ?? 0, days_used ?? 0);
  res.json({ ok: true });
});

// ── Vacation (mobile — employee self-service) ─────────
app.get("/api/mobile/vacation", (req, res) => {
  const { employee_id } = req.query;
  if (!employee_id) return res.status(400).json({ error: "employee_id requerido" });
  const db = DB.getDb();
  const year = new Date().getFullYear();
  const bal = calcVacationBalance(db, employee_id, year);
  const requests = db.prepare(
    "SELECT * FROM vacation_requests WHERE employee_id=? ORDER BY requested_at DESC LIMIT 20"
  ).all(employee_id);
  res.json({ balance: bal, requests });
});

app.post("/api/mobile/vacation/request", (req, res) => {
  const { employee_id, start_date, end_date, days_count, notes } = req.body;
  if (!employee_id || !start_date || !end_date || !days_count)
    return res.status(400).json({ error: "Datos incompletos" });
  const db = DB.getDb();
  const emp = db.prepare("SELECT id FROM employees WHERE id=? AND active=1").get(employee_id);
  if (!emp) return res.status(404).json({ error: "Empleado no encontrado" });
  // check balance
  const year = new Date(start_date).getFullYear();
  const bal = calcVacationBalance(db, employee_id, year);
  if (days_count > bal.days_available)
    return res.status(400).json({ error: "Saldo insuficiente de vacaciones" });
  const r = db.prepare(
    "INSERT INTO vacation_requests (employee_id,start_date,end_date,days_count,notes) VALUES (?,?,?,?,?)"
  ).run(employee_id, start_date, end_date, days_count, notes||null);
  res.json({ id: r.lastInsertRowid, ok: true });
});

// Incapacidad pedida por el empleado desde la app, con comprobante adjunto
// (foto o PDF en base64). No descuenta saldo de vacaciones — queda pendiente
// de revision del admin igual que una vacacion.
app.post("/api/mobile/incapacidad/request", (req, res) => {
  const { employee_id, start_date, end_date, days_count, notes, attachment, attachment_name } = req.body;
  if (!employee_id || !start_date || !end_date || !days_count)
    return res.status(400).json({ error: "Datos incompletos" });
  if (!attachment) return res.status(400).json({ error: "Comprobante requerido" });
  const db = DB.getDb();
  const emp = db.prepare("SELECT id FROM employees WHERE id=? AND active=1").get(employee_id);
  if (!emp) return res.status(404).json({ error: "Empleado no encontrado" });
  const r = db.prepare(
    "INSERT INTO vacation_requests (employee_id,start_date,end_date,days_count,notes,type,attachment,attachment_name) VALUES (?,?,?,?,?,'incapacidad',?,?)"
  ).run(employee_id, start_date, end_date, days_count, notes||null, attachment, attachment_name||null);
  res.json({ id: r.lastInsertRowid, ok: true });
});

// ── Push Notifications ────────────────────────────────
app.post("/api/mobile/push-token", (req, res) => {
  const { employee_id, token, platform } = req.body;
  if (!employee_id || !token) return res.status(400).json({ error: "Datos incompletos" });
  const db = DB.getDb();
  db.prepare(`INSERT INTO push_tokens (employee_id,token,platform,updated_at)
    VALUES (?,?,?,datetime('now','localtime'))
    ON CONFLICT(employee_id) DO UPDATE SET token=excluded.token,platform=excluded.platform,updated_at=datetime('now','localtime')`)
    .run(employee_id, token, platform || null);
  res.json({ ok: true });
});

app.get("/api/notifications", auth, (req, res) => {
  const db = DB.getDb();
  const rows = db.prepare("SELECT * FROM notifications ORDER BY sent_at DESC LIMIT 50").all();
  res.json(rows);
});

app.get("/api/push-tokens", auth, (req, res) => {
  const rows = DB.getDb().prepare("SELECT employee_id, platform, updated_at FROM push_tokens").all();
  res.json(rows);
});

app.post("/api/notifications/send", auth, async (req, res) => {
  const { title, body, employee_ids } = req.body;
  if (!title || !body) return res.status(400).json({ error: "Título y mensaje requeridos" });
  const db = DB.getDb();

  let tokens;
  if (!employee_ids || employee_ids.length === 0) {
    tokens = db.prepare("SELECT pt.token, pt.employee_id FROM push_tokens pt JOIN employees e ON e.id=pt.employee_id WHERE e.active=1").all();
  } else {
    const placeholders = employee_ids.map(() => "?").join(",");
    tokens = db.prepare(`SELECT token, employee_id FROM push_tokens WHERE employee_id IN (${placeholders})`).all(...employee_ids);
  }

  const notifId = db.prepare("INSERT INTO notifications (title,body,employee_ids,sent_count) VALUES (?,?,?,0)")
    .run(title, body, JSON.stringify(employee_ids || [])).lastInsertRowid;

  if (tokens.length === 0) return res.json({ ok: true, sent: 0, no_tokens: true, id: notifId });

  try {
    // Expo API limits 100 messages per request — chunk if needed
    const CHUNK = 100;
    const allResults = [];
    for (let i = 0; i < tokens.length; i += CHUNK) {
      const chunk = tokens.slice(i, i + CHUNK);
      const messages = chunk.map(t => ({ to: t.token, title, body, sound: "default", data: { type: "admin_notification" } }));
      const response = await fetch("https://exp.host/--/api/v2/push/send", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Accept": "application/json" },
        body: JSON.stringify(messages),
      });
      const result = await response.json();
      if (Array.isArray(result.data)) {
        result.data.forEach((r, j) => allResults.push({ ...r, employee_id: chunk[j].employee_id }));
      }
    }
    // Auto-clean tokens Expo rejected as DeviceNotRegistered
    const invalidIds = allResults
      .filter(r => r.status === "error" && r.details?.error === "DeviceNotRegistered")
      .map(r => r.employee_id).filter(Boolean);
    if (invalidIds.length > 0) {
      const ph = invalidIds.map(() => "?").join(",");
      db.prepare(`DELETE FROM push_tokens WHERE employee_id IN (${ph})`).run(...invalidIds);
    }
    const sent = allResults.filter(r => r.status === "ok").length;
    const errors = allResults.filter(r => r.status === "error").map(r => r.details?.error || r.message || "error");
    db.prepare("UPDATE notifications SET sent_count=? WHERE id=?").run(sent, notifId);
    res.json({ ok: true, sent, total: tokens.length, cleaned: invalidIds.length, errors: errors.length ? errors.slice(0,5) : undefined, id: notifId });
  } catch (e) {
    res.status(500).json({ error: "Error al enviar: " + e.message });
  }
});

// ── Wallet background rendering ───────────────────────
// CSS patterns mirrored from the frontend designer
const BG_PRESETS_SERVER = {
  carbon:  'repeating-linear-gradient(45deg,rgba(255,255,255,.05) 0,rgba(255,255,255,.05) 1px,transparent 1px,transparent 10px),repeating-linear-gradient(-45deg,rgba(255,255,255,.05) 0,rgba(255,255,255,.05) 1px,transparent 1px,transparent 10px)',
  cosmos:  'radial-gradient(circle,rgba(255,255,255,.18) 1px,transparent 1px) 0 0/20px 20px,radial-gradient(circle,rgba(255,255,255,.09) 1px,transparent 1px) 10px 10px/20px 20px',
  ocean:   'repeating-linear-gradient(0deg,rgba(255,255,255,.08) 0,rgba(255,255,255,.08) 1px,transparent 1px,transparent 20px)',
  mesh:    'linear-gradient(rgba(255,255,255,.07) 1px,transparent 1px) 0 0/26px 26px,linear-gradient(90deg,rgba(255,255,255,.07) 1px,transparent 1px) 0 0/26px 26px',
  aurora:  'repeating-linear-gradient(-55deg,rgba(255,255,255,.07) 0,rgba(255,255,255,.07) 1.5px,transparent 1.5px,transparent 18px)',
  diamond: 'repeating-linear-gradient(45deg,rgba(255,255,255,.09) 0,rgba(255,255,255,.09) 1px,transparent 1px,transparent 16px),repeating-linear-gradient(135deg,rgba(255,255,255,.09) 0,rgba(255,255,255,.09) 1px,transparent 1px,transparent 16px)',
  dots:    'radial-gradient(circle,rgba(255,255,255,.2) 1.5px,transparent 1.5px) 0 0/18px 18px',
  copper:  'repeating-linear-gradient(-45deg,rgba(255,255,255,.08) 0,rgba(255,255,255,.08) 1px,transparent 1px,transparent 9px)',
  glacier: 'radial-gradient(circle,rgba(255,255,255,.16) 1px,transparent 1px) 0 0/16px 16px,radial-gradient(circle,rgba(255,255,255,.08) 2px,transparent 2px) 8px 8px/32px 32px',
  ember:   'radial-gradient(ellipse at 50% 30%,rgba(255,255,255,.12) 0,transparent 60%)',
  slate:   'repeating-linear-gradient(90deg,rgba(255,255,255,.06) 0,rgba(255,255,255,.06) 1px,transparent 1px,transparent 22px),repeating-linear-gradient(0deg,rgba(255,255,255,.06) 0,rgba(255,255,255,.06) 1px,transparent 1px,transparent 22px)',
  waves:   'radial-gradient(farthest-side at 50% -30%,transparent 60%,rgba(255,255,255,.11) 61%,rgba(255,255,255,.11) 62%,transparent 63%) 0 0/26px 13px,radial-gradient(farthest-side at 50% -30%,transparent 60%,rgba(255,255,255,.11) 61%,rgba(255,255,255,.11) 62%,transparent 63%) 13px 6.5px/26px 13px',
  ripple:  'radial-gradient(circle,transparent 18%,rgba(255,255,255,.1) 19%,rgba(255,255,255,.1) 20%,transparent 21%,transparent 37%,rgba(255,255,255,.06) 38%,rgba(255,255,255,.06) 39%,transparent 40%) 0 0/36px 36px',
  hex:     'radial-gradient(circle,rgba(255,255,255,.13) 1.5px,transparent 1.5px) 0 0/18px 31px,radial-gradient(circle,rgba(255,255,255,.13) 1.5px,transparent 1.5px) 9px 15.5px/18px 31px',
  zigzag:  'repeating-linear-gradient(135deg,rgba(255,255,255,.09) 0,rgba(255,255,255,.09) 1.5px,transparent 1.5px,transparent 12px),repeating-linear-gradient(225deg,rgba(255,255,255,.09) 0,rgba(255,255,255,.09) 1.5px,transparent 1.5px,transparent 12px) 0 6px',
  stripe:  'repeating-linear-gradient(-22deg,rgba(255,255,255,.07) 0,rgba(255,255,255,.07) 4px,transparent 4px,transparent 22px)',
  fish:    'radial-gradient(farthest-side at 0% 50%,transparent 70%,rgba(255,255,255,.1) 71%,rgba(255,255,255,.1) 72%,transparent 73%) 0 0/22px 22px,radial-gradient(farthest-side at 100% 50%,transparent 70%,rgba(255,255,255,.1) 71%,rgba(255,255,255,.1) 72%,transparent 73%) 11px 11px/22px 22px',
  none:    '',
};

// Pure Node.js solid-color PNG generator (no deps, always works).
// Used as the reliable baseline; pattern is layered on top by renderBgPng.
function solidColorPng(cssColor, w = 360, h = 440) {
  const zlib = require("zlib");
  const m = cssColor.match(/rgb\((\d+)[,\s]+(\d+)[,\s]+(\d+)\)/);
  let r = 26, g = 26, b = 26;
  if (m) { r = +m[1]; g = +m[2]; b = +m[3]; }
  else if (cssColor.startsWith("#")) {
    const hx = cssColor.slice(1);
    r = parseInt(hx.slice(0,2),16); g = parseInt(hx.slice(2,4),16); b = parseInt(hx.slice(4,6),16);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w,0); ihdr.writeUInt32BE(h,4); ihdr[8]=8; ihdr[9]=2;
  const raw = Buffer.alloc((1 + w*3) * h);
  for (let y=0; y<h; y++) {
    const o = y*(1+w*3);
    for (let x=0; x<w; x++) { raw[o+1+x*3]=r; raw[o+1+x*3+1]=g; raw[o+1+x*3+2]=b; }
  }
  const idat = zlib.deflateSync(raw, {level:1});
  let crc = 0xFFFFFFFF;
  function crc32(buf) {
    crc = 0xFFFFFFFF;
    for (let i=0; i<buf.length; i++) { crc^=buf[i]; for(let j=0;j<8;j++) crc=(crc&1)?0xEDB88320^(crc>>>1):(crc>>>1); }
    return (crc^0xFFFFFFFF)>>>0;
  }
  function chunk(t, d) {
    const c = Buffer.alloc(12+d.length);
    c.writeUInt32BE(d.length,0); c.write(t,4,"ascii"); d.copy(c,8);
    c.writeUInt32BE(crc32(c.slice(4,8+d.length)), 8+d.length); return c;
  }
  return Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]), chunk("IHDR",ihdr), chunk("IDAT",idat), chunk("IEND",Buffer.alloc(0))]);
}

// Renders the CSS background pattern as PNG using Electron offscreen.
// Uses the paint event (more reliable than did-finish-load) and a temp file (avoids data: URL limits).
async function renderBgPng(bgCss, overlayColor, overlayOpacity) {
  try {
    const { BrowserWindow } = require("electron");
    const os = require("os");
    const W = 360, H = 440;
    const op = Math.max(0, Math.min(1, (parseFloat(overlayOpacity)||0)/100)).toFixed(3);
    const overlayDiv = parseFloat(op) > 0
      ? `<div style="position:absolute;inset:0;background:${overlayColor};opacity:${op}"></div>` : "";
    const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><style>*{margin:0;padding:0}body{width:${W}px;height:${H}px;overflow:hidden;position:relative}</style></head><body><div style="position:absolute;inset:0;background:${bgCss.replace(/'/g,'"')}"></div>${overlayDiv}</body></html>`;
    const tmpPath = path.join(os.tmpdir(), `dclock-bg-${Date.now()}.html`);
    fs.writeFileSync(tmpPath, html, "utf8");

    return await new Promise((resolve) => {
      let done = false;
      const cleanup = (result) => {
        if (done) return; done = true;
        try { win.destroy(); } catch {}
        try { fs.unlinkSync(tmpPath); } catch {}
        resolve(result);
      };
      const timeout = setTimeout(() => cleanup(null), 6000);
      const win = new BrowserWindow({ width: W, height: H, show: false,
        webPreferences: { offscreen: true, contextIsolation: true, sandbox: false } });
      win.webContents.on("paint", (e, dirty, image) => {
        clearTimeout(timeout);
        cleanup(image.isEmpty() ? null : image.toPNG());
      });
      win.webContents.setFrameRate(30);
      win.loadFile(tmpPath);
    });
  } catch (e) {
    console.error("renderBgPng error:", e.message);
    return null;
  }
}

// Genera strip.png 750×288px por empleado para pases storeCard.
// Strip = color de fondo + logo empresa translúcido de watermark + nombre en 2 líneas + foto cuadrada redondeada.
function _parseRgb(rgbStr) {
  const m = (rgbStr || "").match(/rgb\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*\)/);
  return m ? [parseInt(m[1]), parseInt(m[2]), parseInt(m[3])] : [26, 26, 26];
}

function _solidColorStrip(bgColor) {
  try {
    const { nativeImage } = require("electron");
    const W = 750, H = 288;
    const [r, g, b] = _parseRgb(bgColor);
    const pixels = Buffer.alloc(W * H * 4);
    for (let i = 0; i < W * H; i++) {
      pixels[i * 4] = r; pixels[i * 4 + 1] = g; pixels[i * 4 + 2] = b; pixels[i * 4 + 3] = 255;
    }
    const img = nativeImage.createFromBuffer(pixels, { width: W, height: H });
    const buf = img.toPNG();
    return buf.length > 0 ? buf : null;
  } catch (e) {
    console.error("_solidColorStrip error:", e.message);
    return null;
  }
}

async function renderStripPng({ bgColor, logoDataUri, photoDataUri, empName, empLastName, empTitle, fgColor }) {
  try {
    const { BrowserWindow } = require("electron");
    const os = require("os");
    const W = 750, H = 288;

    const photoEl = photoDataUri ? `<div class="photo"><img src="${photoDataUri}"></div>` : '';
    const fg      = fgColor || 'rgb(255,255,255)';

    const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><style>
*{margin:0;padding:0;box-sizing:border-box}
html,body{width:${W}px;height:${H}px;overflow:hidden}
.card{width:${W}px;height:${H}px;background:${bgColor.replace(/'/g,'"')};position:relative;display:flex;align-items:center;padding:26px 30px;gap:20px;overflow:hidden}
.info{position:relative;flex:1;min-width:0;color:${fg}}
.firstname{font-size:34px;font-weight:800;letter-spacing:-.6px;line-height:1.1;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.lastname{font-size:27px;font-weight:600;letter-spacing:-.4px;line-height:1.2;opacity:.88;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.sep{width:32px;height:2px;background:currentColor;opacity:.22;border-radius:2px;margin:8px 0 6px}
.jobtitle{font-size:16px;font-weight:500;letter-spacing:-.2px;opacity:.82;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;line-height:1.2}
.photo{position:relative;width:192px;height:226px;border-radius:16px;overflow:hidden;flex-shrink:0;box-shadow:0 6px 24px rgba(0,0,0,.4);border:2px solid rgba(255,255,255,.22)}
.line-top{position:absolute;top:0;left:0;right:0;height:1px;background:linear-gradient(90deg,transparent 0%,rgba(255,255,255,.55) 30%,rgba(255,255,255,.55) 70%,transparent 100%)}
.line-bottom{position:absolute;bottom:0;left:0;right:0;height:1px;background:linear-gradient(90deg,transparent 0%,rgba(255,255,255,.22) 30%,rgba(255,255,255,.22) 70%,transparent 100%)}
.photo img{width:100%;height:100%;object-fit:cover}
</style></head><body>
<div class="card">
  <div class="line-top"></div>
  <div class="info">
    <div class="firstname">${empName || ''}</div>
    <div class="lastname">${empLastName || ''}</div>
    <div class="sep"></div>
    ${empTitle ? `<div class="jobtitle">${empTitle}</div>` : ''}
  </div>
  ${photoEl}
  <div class="line-bottom"></div>
</div>
</body></html>`;

    const tmpPath = path.join(os.tmpdir(), `dclock-strip-${Date.now()}.html`);
    fs.writeFileSync(tmpPath, html, "utf8");

    return await new Promise((resolve) => {
      let done = false;
      const cleanup = (result) => {
        if (done) return; done = true;
        try { win.destroy(); } catch {}
        try { fs.unlinkSync(tmpPath); } catch {}
        resolve(result);
      };
      const timeout = setTimeout(() => cleanup(null), 12000);
      const win = new BrowserWindow({ width: W, height: H, show: false,
        webPreferences: { offscreen: true, contextIsolation: true, sandbox: false } });
      win.webContents.once("did-finish-load", () => {
        setTimeout(() => {
          win.webContents.capturePage().then(image => {
            clearTimeout(timeout);
            const buf = image.isEmpty() ? null : image.toPNG();
            console.log(`[Strip] capturePage: ${buf ? buf.length + " bytes" : "VACÍO"}`);
            cleanup(buf);
          }).catch(e => {
            console.error("[Strip] capturePage error:", e.message);
            clearTimeout(timeout); cleanup(null);
          });
        }, 500);
      });
      win.loadFile(tmpPath);
    });
  } catch (e) {
    console.error("renderStripPng error:", e.message);
    return null;
  }
}

// ── Wallet config ────────────────────────────────────
app.get("/api/wallet/config", auth, (req, res) => {
  const db = DB.getDb();
  const get = k => db.prepare("SELECT value FROM config WHERE key=?").get(k)?.value ?? null;
  res.json({
    pass_type_id:    get("wallet_pass_type_id"),
    team_id:         get("wallet_team_id"),
    bg_color:        get("wallet_bg_color")        || "rgb(26,26,26)",
    fg_color:        get("wallet_fg_color")        || "rgb(255,255,255)",
    label_color:     get("wallet_label_color")     || "rgb(170,170,170)",
    has_cert:        !!(get("wallet_signer_cert_pem")),
    has_key:         !!(get("wallet_signer_key_pem")),
    has_wwdr:        !!(get("wallet_wwdr_pem")),
    fields_config:   get("wallet_fields_config")   || null,
    bg_type:         get("wallet_bg_type")         || "preset",
    bg_preset:       get("wallet_bg_preset")       || "midnight",
    bg_image:        get("wallet_bg_image")        || null,
    overlay_color:   get("wallet_overlay_color")   || "#000000",
    overlay_opacity: get("wallet_overlay_opacity") || "0",
  });
});

app.post("/api/wallet/config", auth, (req, res) => {
  const db = DB.getDb();
  const set = (k, v) => { if (v !== undefined && v !== null) db.prepare("INSERT OR REPLACE INTO config VALUES (?,?)").run(k, v); };
  const { pass_type_id, team_id, bg_color, fg_color, label_color, signer_cert_pem, signer_key_pem, wwdr_pem, fields_config,
          bg_type, bg_preset, bg_image, overlay_color, overlay_opacity } = req.body;
  set("wallet_pass_type_id",    pass_type_id);
  set("wallet_team_id",         team_id);
  set("wallet_bg_color",        bg_color);
  set("wallet_fg_color",        fg_color);
  set("wallet_label_color",     label_color);
  set("wallet_fields_config",   fields_config);
  set("wallet_bg_type",         bg_type);
  set("wallet_bg_preset",       bg_preset);
  set("wallet_overlay_color",   overlay_color);
  set("wallet_overlay_opacity", overlay_opacity);
  if (bg_image !== undefined && bg_image !== null) set("wallet_bg_image", bg_image);
  if (signer_cert_pem) set("wallet_signer_cert_pem", signer_cert_pem);
  if (signer_key_pem)  set("wallet_signer_key_pem",  signer_key_pem);
  if (wwdr_pem)        set("wallet_wwdr_pem",         wwdr_pem);
  res.json({ ok: true });
});

// ── Fetch wallet certs from Railway (with local cache 7 days) ──
async function getWalletCerts() {
  const db  = DB.getDb();
  const get = k => db.prepare("SELECT value FROM config WHERE key=?").get(k)?.value ?? null;

  // Use local certs if available — fetch from Railway only when stale (>7 days)
  const certPem = get("wallet_signer_cert_pem");
  const keyPem  = get("wallet_signer_key_pem");
  const wwdrPem = get("wallet_wwdr_pem");
  if (certPem && keyPem && wwdrPem) {
    const cachedAt = get("wallet_certs_cached_at");
    const age = cachedAt ? Date.now() - new Date(cachedAt).getTime() : 0;
    if (age < 7 * 24 * 60 * 60 * 1000) {
      return {
        signer_cert_pem: certPem, signer_key_pem: keyPem, wwdr_pem: wwdrPem,
        pass_type_id: get("wallet_pass_type_id") || "pass.com.d99tech.dclock",
        team_id:      get("wallet_team_id")      || "56SBW74WX9",
      };
    }
  }

  // Fetch from Railway using the stored license key
  const licenseKey = get("license_key");
  if (!licenseKey) throw new Error("Licencia no activada");

  const { API_URL } = require("../config");
  const https = require("https");

  const certs = await new Promise((resolve, reject) => {
    const req = https.request(`${API_URL}/api/wallet/certs`, {
      method: "GET",
      headers: { "x-license-key": licenseKey },
    }, res => {
      let raw = "";
      res.on("data", c => raw += c);
      res.on("end", () => {
        try {
          const data = JSON.parse(raw);
          if (res.statusCode !== 200) reject(new Error(data.error || `HTTP ${res.statusCode}`));
          else resolve(data);
        } catch { reject(new Error("Respuesta inválida del servidor de licencias")); }
      });
    });
    req.on("error", reject);
    req.end();
  });

  // Save to local cache
  const set = (k, v) => db.prepare("INSERT OR REPLACE INTO config VALUES (?,?)").run(k, v);
  set("wallet_signer_cert_pem", certs.signer_cert_pem);
  set("wallet_signer_key_pem",  certs.signer_key_pem);
  set("wallet_wwdr_pem",        certs.wwdr_pem);
  set("wallet_pass_type_id",    certs.pass_type_id || "pass.com.d99tech.dclock");
  set("wallet_team_id",         certs.team_id      || "56SBW74WX9");
  set("wallet_certs_cached_at", new Date().toISOString());

  return certs;
}

// ── Public wallet display config (no auth — visual data only) ──
app.get("/api/wallet/display", (req, res) => {
  const db = DB.getDb();
  const get = k => db.prepare("SELECT value FROM config WHERE key=?").get(k)?.value ?? null;
  res.json({
    bg_type:         get("wallet_bg_type")         || "preset",
    bg_preset:       get("wallet_bg_preset")        || "midnight",
    bg_image:        get("wallet_bg_image")         || null,
    bg_color:        get("wallet_bg_color")         || "rgb(15,52,96)",
    fg_color:        get("wallet_fg_color")         || "rgb(255,255,255)",
    label_color:     get("wallet_label_color")      || "rgb(170,170,170)",
    overlay_color:   get("wallet_overlay_color")    || "#000000",
    overlay_opacity: get("wallet_overlay_opacity")  || "0",
    fields_config:   get("wallet_fields_config")    || null,
  });
});

// ── QR preview for wallet credential ──────────────────
app.get("/api/wallet-qr/:empId", auth, async (req, res) => {
  try {
    const QRCode = require("qrcode");
    const db2 = DB.getDb();
    const emp = db2.prepare("SELECT employee_number, id FROM employees WHERE id = ?").get(req.params.empId);
    if (!emp) return res.status(404).json({ error: "Not found" });
    const companyLogo = db2.prepare("SELECT value FROM config WHERE key='company_logo'").get()?.value || null;
    const data = emp.employee_number || String(emp.id);

    // Genera matriz QR con nivel H para soportar logo al centro
    const qr = QRCode.create(data, { errorCorrectionLevel: "H" });
    const size = qr.modules.size;
    const mods = qr.modules.data;
    const cell = 10;
    const svgPx = size * cell;
    const pad = 12;
    const total = svgPx + pad * 2;

    // Dots redondos para cada módulo oscuro
    let dots = "";
    const rnd = Math.round(cell * 0.32); // radio de esquinas ~30% del cell
    for (let r = 0; r < size; r++) {
      for (let c = 0; c < size; c++) {
        if (mods[r * size + c]) {
          const x = pad + c * cell + 1;
          const y = pad + r * cell + 1;
          const w = cell - 2;
          dots += `<rect x="${x}" y="${y}" width="${w}" height="${w}" rx="${rnd}" fill="white"/>`;
        }
      }
    }

    // Logo de empresa al centro (22% del area QR, nivel H soporta hasta 30%)
    let logoEl = "";
    if (companyLogo) {
      const ls = Math.round(svgPx * 0.22);
      const lx = pad + Math.round((svgPx - ls) / 2);
      const ly = pad + Math.round((svgPx - ls) / 2);
      const bg = ls + 8;
      const bgx = lx - 4, bgy = ly - 4;
      logoEl = `<rect x="${bgx}" y="${bgy}" width="${bg}" height="${bg}" rx="6" fill="#1c1c1e"/>
<image x="${lx}" y="${ly}" width="${ls}" height="${ls}" href="${companyLogo}" preserveAspectRatio="xMidYMid meet"/>`;
    }

    const svg = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 ${total} ${total}" width="${total}" height="${total}">
<rect width="${total}" height="${total}" rx="14" fill="#1c1c1e"/>
${dots}
${logoEl}
</svg>`;

    const dataUrl = `data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`;
    res.json({ dataUrl });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── Generate Apple Wallet pass ─────────────────────────
app.get("/api/employees/:id/pass.pkpass", async (req, res) => {
  try {
    const { PKPass } = require("passkit-generator");
    const db = DB.getDb();

    // Get certs from Railway (or local cache)
    let certs;
    try {
      certs = await getWalletCerts();
    } catch (e) {
      return res.status(503).json({ error: `No se pudieron obtener los certificados: ${e.message}` });
    }
    const certPem = certs.signer_cert_pem;
    const keyPem  = certs.signer_key_pem;
    const wwdrPem = certs.wwdr_pem;
    if (!certPem || !keyPem || !wwdrPem)
      return res.status(503).json({ error: "Certificados incompletos en el servidor." });

    const emp = db.prepare(`
      SELECT e.*, d.name AS dept, a.name AS area_name, j.name AS title
      FROM employees e
      LEFT JOIN departments d ON e.department_id=d.id
      LEFT JOIN areas       a ON e.area_id=a.id
      LEFT JOIN job_titles  j ON e.job_title_id=j.id
      WHERE e.id=? AND e.active=1
    `).get(req.params.id);
    if (!emp) return res.status(404).json({ error: "Empleado no encontrado" });

    const get = k => db.prepare("SELECT value FROM config WHERE key=?").get(k)?.value ?? null;
    const companyName = get("company_name")       || "D-CLOCK";
    const companyLogo = get("company_logo")       || null;
    const bgColor     = get("wallet_bg_color")    || "rgb(26,26,26)";
    const fgColor     = get("wallet_fg_color")    || "rgb(255,255,255)";
    const lblColor    = get("wallet_label_color") || "rgb(170,170,170)";
    const passTypeId  = certs.pass_type_id        || "pass.com.d99tech.dclock";
    const teamId      = certs.team_id             || "56SBW74WX9";

    const fullName = `${emp.name}${emp.last_name ? " " + emp.last_name : ""}`;

    // Layout fijo del storeCard — sin primaryFields (se encima al strip en Apple Wallet).
    // Todo el texto va debajo del strip: secondary + auxiliary.
    const fieldsConfig = { zones: {
      primary:   [],
      secondary: [{ dataKey: "area_name",       label: "ÁREA" },
                  { dataKey: "dept",            label: "DEPTO." }],
      auxiliary: [{ dataKey: "employee_number", label: "NO. EMPLEADO" }],
      back:      [{ dataKey: "fullName",         label: "EMPLEADO" },
                  { dataKey: "companyName",      label: "EMPRESA" },
                  { dataKey: "gender",           label: "GÉNERO" },
                  { dataKey: "email",            label: "EMAIL" },
                  { dataKey: "phone",            label: "TELÉFONO" }],
    }};

    function resolveField(dataKey) {
      const birthStr = emp.birth_date ? new Date(emp.birth_date).toLocaleDateString("es-MX") : "";
      const map = {
        fullName:        fullName,
        employee_number: emp.employee_number || "",
        title:           emp.title           || "",
        area_name:       emp.area_name       || "",
        dept:            emp.dept            || "",
        email:           emp.email           || "",
        phone:           emp.phone           || "",
        nss:             emp.nss             || "",
        rfc:             emp.rfc             || "",
        curp:            emp.curp            || "",
        birth_date:      birthStr,
        gender:          emp.gender          || "",
        companyName:     companyName,
      };
      return map[dataKey] ?? "";
    }

    const toPassFields = (zoneFields) =>
      (zoneFields || [])
        .map(f => ({ key: f.dataKey, label: f.label, value: resolveField(f.dataKey) || "—" }));

    const barcodeMsg = emp.employee_number || String(emp.id);

    const passJson = {
      formatVersion: 1,
      passTypeIdentifier: passTypeId,
      serialNumber: `DCLOCK-EMP-${emp.id}`,
      teamIdentifier: teamId,
      organizationName: companyName,
      description: `Credencial — ${fullName}`,
      backgroundColor: bgColor,
      foregroundColor: fgColor,
      labelColor: lblColor,
      suppressStripShine: true,
      barcodes: [{ message: barcodeMsg, format: "PKBarcodeFormatQR", messageEncoding: "iso-8859-1" }],
      storeCard: {
        secondaryFields: toPassFields(fieldsConfig.zones.secondary),
        auxiliaryFields: toPassFields(fieldsConfig.zones.auxiliary),
        backFields:      toPassFields(fieldsConfig.zones.back),
      },
    };

    function b64ToBuffer(dataUri) {
      if (!dataUri) return null;
      const b64 = dataUri.includes(",") ? dataUri.split(",")[1] : dataUri;
      return Buffer.from(b64, "base64");
    }

    // Apple Wallet requires images to be actual PNG — JPEG bytes named .png are silently ignored.
    // Use Electron's nativeImage to decode any format (JPEG/PNG/WebP) and re-encode as PNG.
    function toPngBuffer(buffer) {
      try {
        const { nativeImage } = require("electron");
        const ni = nativeImage.createFromBuffer(buffer);
        if (ni.isEmpty()) return buffer;
        return ni.toPNG();
      } catch {
        return buffer;
      }
    }

    const iconPath = path.join(__dirname, "..", "assets", "icon.png");
    const iconBuf  = fs.existsSync(iconPath) ? fs.readFileSync(iconPath) : null;

    const files = { "pass.json": Buffer.from(JSON.stringify(passJson)) };
    if (iconBuf) { files["icon.png"] = iconBuf; files["icon@2x.png"] = iconBuf; }

    // Logo para el pase (logo bar top-left)
    if (companyLogo) {
      const lb = b64ToBuffer(companyLogo);
      if (lb) { const png = toPngBuffer(lb); files["logo.png"] = png; files["logo@2x.png"] = png; }
    }

    // Strip.png — imagen diseñada por empleado (fondo+patrón+foto+info)
    const bgType         = get("wallet_bg_type")         || "preset";
    const bgPreset       = get("wallet_bg_preset")       || "none";
    const bgImage        = get("wallet_bg_image")        || null;
    const overlayColor   = get("wallet_overlay_color")   || "#000000";
    const overlayOpacity = get("wallet_overlay_opacity") || "0";

    const pattern = BG_PRESETS_SERVER[bgPreset] || "";
    let bgCss;
    if (bgType === "image" && bgImage) {
      bgCss = bgColor; // fondo sólido si el usuario eligió imagen (la imagen no aplica en strip)
    } else {
      bgCss = pattern ? `${pattern},${bgColor}` : bgColor;
    }

    const photoDataUri = emp.photo || null;

    const stripBuf = await renderStripPng({
      bgColor,
      logoDataUri:  companyLogo || null,
      photoDataUri,
      empName:      emp.name      || '',
      empLastName:  emp.last_name || '',
      empTitle:     emp.title     || '',
      fgColor,
    });

    if (stripBuf) {
      console.log(`[Pass] Strip HTML OK: ${stripBuf.length} bytes`);
      files["strip.png"]    = stripBuf;
      files["strip@2x.png"] = stripBuf;
    } else {
      console.warn("[Pass] Strip HTML falló — usando fallback color sólido");
      const fb = _solidColorStrip(bgColor);
      if (fb) { files["strip.png"] = fb; files["strip@2x.png"] = fb; }
    }

    const pass   = new PKPass(files, { wwdr: wwdrPem, signerCert: certPem, signerKey: keyPem });
    const buffer = await pass.getAsBuffer();

    res.set({
      "Content-Type": "application/vnd.apple.pkpass",
      "Content-Disposition": `attachment; filename="dclock-${emp.employee_number}.pkpass"`,
    });
    res.send(buffer);
  } catch (e) {
    console.error("Pass generation error:", e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── Equipos ───────────────────────────────────────────

const TEAM_SELECT = `
  SELECT t.id, t.name, t.description, t.created_at,
         t.admin_id,
         e.name AS admin_name, e.last_name AS admin_last_name,
         COUNT(DISTINCT tm.employee_id) AS member_count
  FROM teams t
  LEFT JOIN employees e ON e.id = t.admin_id
  LEFT JOIN team_members tm ON tm.team_id = t.id
  GROUP BY t.id ORDER BY t.name
`;

function teamTodayStats(db2, teamId) {
  const today = new Date().toLocaleDateString('en-CA', { timeZone: getTimezone() });
  // "presente" = último check-in del día es tipo "entrada"
  const present = db2.prepare(`
    SELECT COUNT(*) AS cnt FROM (
      SELECT ci.employee_id, ci.type
      FROM check_ins ci
      JOIN team_members tm ON tm.employee_id = ci.employee_id
      WHERE tm.team_id = ? AND date(ci.timestamp) = ?
      GROUP BY ci.employee_id
      HAVING ci.type = (SELECT type FROM check_ins WHERE employee_id = ci.employee_id
                        AND date(timestamp) = ? ORDER BY timestamp DESC LIMIT 1)
      AND ci.type = 'entrada'
    )
  `).get(teamId, today, today);
  return present?.cnt || 0;
}

// GET /api/teams — lista todos los equipos con stats
app.get("/api/teams", auth, (req, res) => {
  const db2 = DB.getDb();
  const teams = db2.prepare(TEAM_SELECT).all();
  const result = teams.map(t => ({ ...t, present_today: teamTodayStats(db2, t.id) }));
  res.json(result);
});

// POST /api/teams — crear equipo
app.post("/api/teams", auth, (req, res) => {
  const { name, description, admin_id } = req.body;
  if (!name?.trim()) return res.status(400).json({ error: "El nombre es requerido" });
  const db2 = DB.getDb();
  try {
    const info = db2.prepare(
      "INSERT INTO teams (name, description, admin_id) VALUES (?,?,?)"
    ).run(name.trim(), description?.trim() || null, admin_id || null);
    const team = db2.prepare(TEAM_SELECT + " HAVING t.id = ?").get(info.lastInsertRowid) ||
                 db2.prepare("SELECT * FROM teams WHERE id=?").get(info.lastInsertRowid);
    res.json(team);
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// GET /api/teams/:id — detalle del equipo con miembros y status de hoy
app.get("/api/teams/:id", auth, (req, res) => {
  const db2 = DB.getDb();
  const team = db2.prepare(`
    SELECT t.id, t.name, t.description, t.created_at, t.admin_id,
           e.name AS admin_name, e.last_name AS admin_last_name
    FROM teams t LEFT JOIN employees e ON e.id = t.admin_id
    WHERE t.id = ?
  `).get(req.params.id);
  if (!team) return res.status(404).json({ error: "Equipo no encontrado" });

  const today = new Date().toLocaleDateString('en-CA', { timeZone: getTimezone() });
  const members = db2.prepare(`
    SELECT e.id, e.employee_number, e.name, e.last_name, e.photo,
           d.name AS department, a.name AS area, j.name AS job_title,
           (SELECT type FROM check_ins
            WHERE employee_id = e.id AND date(timestamp) = ?
            ORDER BY timestamp DESC LIMIT 1) AS last_type,
           (SELECT timestamp FROM check_ins
            WHERE employee_id = e.id AND date(timestamp) = ?
            ORDER BY timestamp DESC LIMIT 1) AS last_time
    FROM team_members tm
    JOIN employees e ON e.id = tm.employee_id
    LEFT JOIN departments d ON d.id = e.department_id
    LEFT JOIN areas       a ON a.id = e.area_id
    LEFT JOIN job_titles  j ON j.id = e.job_title_id
    WHERE tm.team_id = ?
    ORDER BY e.name, e.last_name
  `).all(today, today, req.params.id);

  res.json({ ...team, members });
});

// PUT /api/teams/:id — actualizar equipo
app.put("/api/teams/:id", auth, (req, res) => {
  const { name, description, admin_id } = req.body;
  if (!name?.trim()) return res.status(400).json({ error: "El nombre es requerido" });
  const db2 = DB.getDb();
  db2.prepare("UPDATE teams SET name=?, description=?, admin_id=? WHERE id=?")
     .run(name.trim(), description?.trim() || null, admin_id || null, req.params.id);
  res.json({ ok: true });
});

// DELETE /api/teams/:id — eliminar equipo
app.delete("/api/teams/:id", auth, (req, res) => {
  DB.getDb().prepare("DELETE FROM teams WHERE id=?").run(req.params.id);
  res.json({ ok: true });
});

// POST /api/teams/:id/members — agregar miembro
app.post("/api/teams/:id/members", auth, (req, res) => {
  const { employee_id } = req.body;
  if (!employee_id) return res.status(400).json({ error: "employee_id requerido" });
  try {
    DB.getDb().prepare("INSERT OR IGNORE INTO team_members (team_id, employee_id) VALUES (?,?)")
      .run(req.params.id, employee_id);
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// DELETE /api/teams/:id/members/:empId — quitar miembro
app.delete("/api/teams/:id/members/:empId", auth, (req, res) => {
  DB.getDb().prepare("DELETE FROM team_members WHERE team_id=? AND employee_id=?")
    .run(req.params.id, req.params.empId);
  res.json({ ok: true });
});

// GET /api/mobile/my-team — equipo(s) donde el empleado es admin (para app móvil)
app.get("/api/mobile/my-team", (req, res) => {
  const { employee_id } = req.query;
  if (!employee_id) return res.status(400).json({ error: "employee_id requerido" });
  const db2 = DB.getDb();

  const teams = db2.prepare("SELECT id, name, description FROM teams WHERE admin_id=?").all(employee_id);
  if (!teams.length) return res.json([]);

  const today = new Date().toLocaleDateString('en-CA', { timeZone: getTimezone() });
  const memberQuery = db2.prepare(`
    SELECT e.id, e.employee_number, e.name, e.last_name, e.photo,
           j.name AS job_title,
           (SELECT type FROM check_ins
            WHERE employee_id = e.id AND date(timestamp) = ?
            ORDER BY timestamp DESC LIMIT 1) AS last_type,
           (SELECT timestamp FROM check_ins
            WHERE employee_id = e.id AND date(timestamp) = ?
            ORDER BY timestamp DESC LIMIT 1) AS last_time
    FROM team_members tm
    JOIN employees e ON e.id = tm.employee_id
    LEFT JOIN job_titles j ON j.id = e.job_title_id
    WHERE tm.team_id = ?
    ORDER BY e.name, e.last_name
  `);
  const result = teams.map(team => ({
    ...team,
    members: memberQuery.all(today, today, team.id),
    date: today,
  }));
  res.json(result);
});

// GET /api/mobile/my-team/history — historial del equipo por fecha
app.get("/api/mobile/my-team/history", (req, res) => {
  const { employee_id, date } = req.query;
  if (!employee_id || !date) return res.status(400).json({ error: "Parámetros requeridos" });
  const db2 = DB.getDb();

  const teams = db2.prepare("SELECT id, name FROM teams WHERE admin_id=?").all(employee_id);
  if (!teams.length) return res.json([]);

  const memberQuery = db2.prepare(`
    SELECT e.id, e.employee_number, e.name, e.last_name, e.photo,
           j.name AS job_title,
           (SELECT type FROM check_ins
            WHERE employee_id = e.id AND date(timestamp) = ?
            ORDER BY timestamp DESC LIMIT 1) AS last_type,
           (SELECT timestamp FROM check_ins
            WHERE employee_id = e.id AND date(timestamp) = ?
            ORDER BY timestamp DESC LIMIT 1) AS last_time
    FROM team_members tm
    JOIN employees e ON e.id = tm.employee_id
    LEFT JOIN job_titles j ON j.id = e.job_title_id
    WHERE tm.team_id = ?
    ORDER BY e.name, e.last_name
  `);
  const result = teams.map(team => ({
    ...team,
    members: memberQuery.all(date, date, team.id),
    date,
  }));
  res.json(result);
});

// ── Mobile: teams list (for transfer requests) ────────
app.get("/api/mobile/teams", (req, res) => {
  const rows = DB.getDb().prepare("SELECT id, name FROM teams ORDER BY name").all();
  res.json(rows);
});

// ── Mobile: absence notes ─────────────────────────────
app.get("/api/mobile/absence-notes", (req, res) => {
  const { employee_id, date } = req.query;
  if (!employee_id || !date) return res.status(400).json({ error: "employee_id y date requeridos" });
  const db2 = DB.getDb();
  // Only team admins can query absence notes
  const team = db2.prepare("SELECT 1 FROM teams WHERE admin_id=?").get(employee_id);
  if (!team) return res.status(403).json({ error: "Sin permisos" });
  const notes = db2.prepare(`
    SELECT n.*, e.name as emp_name, e.last_name as emp_last
    FROM absence_notes n JOIN employees e ON n.employee_id=e.id
    WHERE n.deleted_at IS NULL AND n.added_by=? AND n.date=?
    ORDER BY n.created_at DESC
  `).all(employee_id, date);
  res.json(notes);
});

app.post("/api/mobile/absence-note", (req, res) => {
  const { employee_id, member_id, date, note } = req.body;
  if (!employee_id || !member_id || !date || !note) return res.status(400).json({ error: "Datos incompletos" });
  const db2 = DB.getDb();
  // Validate team admin
  const team = db2.prepare("SELECT 1 FROM teams WHERE admin_id=? AND id IN (SELECT team_id FROM team_members WHERE employee_id=?)").get(employee_id, member_id);
  if (!team) return res.status(403).json({ error: "Sin permisos para este empleado" });
  const r = db2.prepare("INSERT INTO absence_notes (employee_id,date,note,added_by) VALUES (?,?,?,?)").run(member_id, date, note, employee_id);
  res.json({ ok: true, id: r.lastInsertRowid });
});

app.delete("/api/mobile/absence-note/:id", (req, res) => {
  const { employee_id } = req.body;
  if (!employee_id) return res.status(400).json({ error: "employee_id requerido" });
  const db = DB.getDb();
  const row = db.prepare("SELECT * FROM absence_notes WHERE id=? AND added_by=? AND deleted_at IS NULL").get(req.params.id, employee_id);
  if (!row) return res.status(404).json({ error: "Registro no encontrado" });
  db.prepare("UPDATE absence_notes SET deleted_at=datetime('now','localtime'), deleted_by=? WHERE id=?").run(String(employee_id), req.params.id);
  recordAudit("absence_note", row.id, "delete", row, String(employee_id));
  res.json({ ok: true });
});

// ── Mobile: transfer requests ─────────────────────────
app.get("/api/mobile/transfers", (req, res) => {
  const { employee_id } = req.query;
  if (!employee_id) return res.status(400).json({ error: "employee_id requerido" });
  const db2 = DB.getDb();
  const myTeam = db2.prepare("SELECT id FROM teams WHERE admin_id=?").get(employee_id);
  const rows = db2.prepare(`
    SELECT t.*, e.name as emp_name, e.last_name as emp_last,
      ft.name as from_team_name, tt.name as to_team_name
    FROM team_transfers t
    JOIN employees e ON t.employee_id=e.id
    LEFT JOIN teams ft ON t.from_team_id=ft.id
    JOIN teams tt ON t.to_team_id=tt.id
    WHERE t.requested_by=? OR (t.to_team_id=? AND t.status='pending')
    ORDER BY t.requested_at DESC LIMIT 50
  `).all(employee_id, myTeam?.id || 0);
  res.json(rows);
});

app.post("/api/mobile/transfer-request", (req, res) => {
  const { employee_id, member_id, to_team_id, notes } = req.body;
  if (!employee_id || !member_id || !to_team_id) return res.status(400).json({ error: "Datos incompletos" });
  const db2 = DB.getDb();
  const isMember = db2.prepare("SELECT 1 FROM team_members tm JOIN teams t ON tm.team_id=t.id WHERE t.admin_id=? AND tm.employee_id=?").get(employee_id, member_id);
  if (!isMember) return res.status(403).json({ error: "Sin permisos para este empleado" });
  const fromTeam = db2.prepare("SELECT team_id FROM team_members WHERE employee_id=? LIMIT 1").get(member_id);
  const r = db2.prepare("INSERT INTO team_transfers (employee_id,from_team_id,to_team_id,requested_by,status,notes) VALUES (?,?,?,?,?,?)").run(member_id, fromTeam?.team_id || null, to_team_id, employee_id, 'pending', notes || null);
  res.json({ ok: true, id: r.lastInsertRowid });
});

app.put("/api/mobile/transfers/:id/confirm", (req, res) => {
  const { employee_id } = req.body;
  if (!employee_id) return res.status(400).json({ error: "employee_id requerido" });
  const db2 = DB.getDb();
  const t = db2.prepare("SELECT * FROM team_transfers WHERE id=?").get(req.params.id);
  if (!t || t.status !== 'pending') return res.status(400).json({ error: "Transferencia no disponible" });
  db2.prepare("UPDATE team_transfers SET status='confirmed', confirmed_by=?, resolved_at=datetime('now','localtime') WHERE id=?").run(employee_id, t.id);
  if (t.from_team_id) db2.prepare("DELETE FROM team_members WHERE employee_id=? AND team_id=?").run(t.employee_id, t.from_team_id);
  db2.prepare("INSERT OR IGNORE INTO team_members (team_id,employee_id) VALUES (?,?)").run(t.to_team_id, t.employee_id);
  res.json({ ok: true });
});

// ── Server lifecycle ──────────────────────────────────
function configure(dir) { dataDir = dir; }

// Cámara del navegador solo funciona en "contexto seguro" (localhost o https).
// Como la camara de cada checador vive en otra computadora de la red (no en
// localhost), generamos un certificado autofirmado una sola vez (se guarda
// en dataDir y se reusa) y levantamos un segundo listener en HTTPS. El
// navegador avisa que el certificado no es de confianza la primera vez;
// al aceptarlo, la conexion ya cuenta como segura y getUserMedia funciona
// igual que en cualquier pagina real que pide la camara.
async function getOrCreateTlsCert() {
  const certPath = path.join(dataDir, "tls-cert.pem");
  const keyPath  = path.join(dataDir, "tls-key.pem");
  try {
    return { cert: fs.readFileSync(certPath, "utf8"), key: fs.readFileSync(keyPath, "utf8") };
  } catch {
    const pems = await selfsigned.generate([{ name: "commonName", value: "D-CLOCK" }], {
      keySize: 2048,
      days: 3650,
      algorithm: "sha256",
    });
    fs.writeFileSync(certPath, pems.cert);
    fs.writeFileSync(keyPath, pems.private);
    return { cert: pems.cert, key: pems.private };
  }
}

function start() {
  return new Promise((resolve, reject) => {
    if (serverInstance) { resolve(); return; }
    const { adminPassword, isFirstRun } = DB.init(dataDir);
    PhysicalSync.startAll(DB.getDb);
    // Persist company name from license.json so /api/info can serve it
    try {
      const lic = JSON.parse(fs.readFileSync(path.join(dataDir, "license.json"), "utf8"));
      if (lic?.company_name) {
        DB.getDb().prepare("INSERT OR REPLACE INTO config VALUES ('company_name',?)").run(lic.company_name);
      }
      if (lic?.razon_social) {
        DB.getDb().prepare("INSERT OR REPLACE INTO config VALUES ('razon_social',?)").run(lic.razon_social);
      }
      if (lic?.license_key) {
        DB.getDb().prepare("INSERT OR REPLACE INTO config VALUES ('license_key',?)").run(lic.license_key);
      }
    } catch {}
    // Refresca company_name/razón social contra el servidor de licencias — la razón
    // social normalmente se configura DESPUÉS de que el cliente ya activó su licencia,
    // así que no basta con el license.json cacheado al activar. No bloquea el arranque.
    refreshLicenseInfo().catch(() => {});
    serverInstance = app.listen(LOCAL_PORT, "0.0.0.0", () => {
      console.log(`  D-CLOCK server → :${LOCAL_PORT}`);
      resolve({ adminPassword, isFirstRun });
    });
    serverInstance.on("error", reject);
    getOrCreateTlsCert().then(({ cert, key }) => {
      httpsInstance = https.createServer({ cert, key }, app).listen(HTTPS_PORT, "0.0.0.0", () => {
        console.log(`  D-CLOCK server (https, para la cámara) → :${HTTPS_PORT}`);
      });
      httpsInstance.on("error", (e) => console.error("HTTPS server error:", e.message));
    }).catch((e) => {
      console.error("No se pudo iniciar el servidor HTTPS (checador por cámara seguirá sin funcionar en red):", e.message);
    });
  });
}

function stop() {
  return new Promise((resolve) => {
    PhysicalSync.stopAll().catch(() => {});
    if (httpsInstance) { try { httpsInstance.closeAllConnections?.(); httpsInstance.close(); } catch {} httpsInstance = null; }
    // Cierra la BD explícito (flush del WAL, suelta el handle del archivo) en vez de
    // dejar que el proceso la suelte solo al salir — importante en Windows, donde el
    // auto-update mata el proceso viejo para copiar archivos nuevos justo después.
    DB.closeDb();
    if (!serverInstance) { resolve(); return; }
    serverInstance.closeAllConnections?.(); // force-close keep-alive connections (Node 18+)
    serverInstance.close(() => { serverInstance = null; resolve(); });
  });
}

// ── API Externa (/ext/v1/) ────────────────────────────
function getOrCreateApiKey() {
  const db = DB.getDb();
  let row = db.prepare("SELECT value FROM config WHERE key='external_api_key'").get();
  if (!row) {
    const key = 'dck_' + crypto.randomBytes(24).toString('hex');
    db.prepare("INSERT INTO config(key,value) VALUES('external_api_key',?)").run(key);
    return key;
  }
  return row.value;
}

function extAuth(req, res, next) {
  const key = req.headers['x-api-key'] || req.query.api_key;
  const stored = DB.getDb()?.prepare("SELECT value FROM config WHERE key='external_api_key'").get()?.value;
  if (!stored || key !== stored) return res.status(401).json({ error: 'API key inválida' });
  next();
}

// Gestión de API key (solo admin interno)
app.get('/api/config/external-api-key', auth, (req, res) => {
  res.json({ api_key: getOrCreateApiKey() });
});
app.post('/api/config/external-api-key/regenerate', auth, (req, res) => {
  const db = DB.getDb();
  const key = 'dck_' + crypto.randomBytes(24).toString('hex');
  db.prepare("INSERT INTO config(key,value) VALUES('external_api_key',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(key);
  res.json({ api_key: key });
});

// GET /ext/v1/info
app.get('/ext/v1/info', extAuth, (req, res) => {
  const db = DB.getDb();
  const company = db.prepare("SELECT value FROM config WHERE key='company_name'").get()?.value || 'D-CLOCK';
  res.json({ app: 'D-CLOCK', version: APP_VERSION, company, timestamp: new Date().toISOString() });
});

// GET /ext/v1/employees[?active=1]
app.get('/ext/v1/employees', extAuth, (req, res) => {
  const db = DB.getDb();
  const onlyActive = req.query.active !== '0';
  const rows = db.prepare(`
    SELECT e.id, e.employee_number, e.name, e.last_name, e.email, e.phone,
           e.gender, e.birth_date, e.hire_date, e.nss, e.curp, e.rfc,
           e.active, e.is_admin,
           d.name AS department, a.name AS area, j.name AS job_title,
           s.name AS schedule
    FROM employees e
    LEFT JOIN departments d ON e.department_id = d.id
    LEFT JOIN areas       a ON e.area_id       = a.id
    LEFT JOIN job_titles  j ON e.job_title_id  = j.id
    LEFT JOIN schedules   s ON e.schedule_id   = s.id
    ${onlyActive ? 'WHERE e.active=1' : ''}
    ORDER BY e.name
  `).all();
  res.json({ total: rows.length, employees: rows });
});

// GET /ext/v1/attendance?from=YYYY-MM-DD&to=YYYY-MM-DD
app.get('/ext/v1/attendance', extAuth, (req, res) => {
  const { from, to } = req.query;
  if (!from || !to) return res.status(400).json({ error: 'Parámetros from y to requeridos (YYYY-MM-DD)' });
  const db = DB.getDb();
  const checkins = db.prepare(`
    SELECT ci.employee_id, ci.type, ci.timestamp, ci.latitude, ci.longitude,
           date(ci.timestamp) AS date,
           e.employee_number, e.name, e.last_name,
           d.name AS department, j.name AS job_title
    FROM check_ins ci
    JOIN employees e ON ci.employee_id = e.id
    LEFT JOIN departments d ON e.department_id = d.id
    LEFT JOIN job_titles  j ON e.job_title_id  = j.id
    WHERE date(ci.timestamp) BETWEEN ? AND ?
    ORDER BY ci.timestamp
  `).all(from, to);

  // Agrupar por empleado + día con entrada/salida
  const map = {};
  for (const r of checkins) {
    const k = `${r.employee_id}_${r.date}`;
    if (!map[k]) map[k] = {
      employee_id: r.employee_id, employee_number: r.employee_number,
      name: r.name, last_name: r.last_name,
      department: r.department, job_title: r.job_title,
      date: r.date, check_in: null, check_out: null
    };
    if (r.type === 'entrada' && !map[k].check_in)   map[k].check_in  = r.timestamp;
    if (r.type === 'salida')                         map[k].check_out = r.timestamp;
  }
  const records = Object.values(map);
  res.json({ from, to, total: records.length, records });
});

// ── HR DOCUMENTS ─────────────────────────────────────────────────────────────

app.post("/api/hr/documents", auth, (req, res) => {
  const { title, description, file_name, file_type, file_data, expires_at, employee_ids } = req.body;
  if (!title || !file_data || !employee_ids?.length) return res.status(400).json({ error: "Faltan datos" });
  const db = DB.getDb();
  const doc = db.prepare(
    "INSERT INTO hr_documents (title, description, file_name, file_type, file_data, created_by, expires_at) VALUES (?,?,?,?,?,?,?)"
  ).run(title, description||null, file_name||null, file_type||"application/pdf", file_data, "admin", expires_at||null);
  const ins = db.prepare("INSERT OR IGNORE INTO hr_document_recipients (document_id, employee_id) VALUES (?,?)");
  db.transaction((ids) => { for (const eid of ids) ins.run(doc.lastInsertRowid, eid); })(employee_ids);
  res.json({ ok: true, id: doc.lastInsertRowid });
});

app.get("/api/hr/documents", auth, (req, res) => {
  const docs = DB.getDb().prepare(`
    SELECT d.id, d.title, d.description, d.file_name, d.file_type, d.created_at, d.expires_at,
      COUNT(r.id) AS total_recipients,
      SUM(CASE WHEN r.signed_at IS NOT NULL THEN 1 ELSE 0 END) AS signed_count,
      SUM(CASE WHEN r.viewed_at IS NOT NULL AND r.signed_at IS NULL THEN 1 ELSE 0 END) AS viewed_count
    FROM hr_documents d LEFT JOIN hr_document_recipients r ON r.document_id=d.id
    GROUP BY d.id ORDER BY d.created_at DESC
  `).all();
  res.json(docs);
});

app.get("/api/hr/documents/:id", auth, (req, res) => {
  const db = DB.getDb();
  const doc = db.prepare("SELECT id,title,description,file_name,file_type,created_at,expires_at FROM hr_documents WHERE id=?").get(req.params.id);
  if (!doc) return res.status(404).json({ error: "No encontrado" });
  const recipients = db.prepare(`
    SELECT r.id,r.employee_id,r.sent_at,r.viewed_at,r.signed_at,r.signature_hash,r.device_info,
      e.name,e.last_name,e.employee_number
    FROM hr_document_recipients r JOIN employees e ON e.id=r.employee_id
    WHERE r.document_id=? ORDER BY e.name
  `).all(req.params.id);
  res.json({ ...doc, recipients });
});

app.get("/api/hr/documents/:id/file", auth, (req, res) => {
  const row = DB.getDb().prepare("SELECT file_name,file_type,file_data FROM hr_documents WHERE id=?").get(req.params.id);
  if (!row?.file_data) return res.status(404).end();
  const m = row.file_data.match(/^data:[^;]+;base64,(.+)$/);
  const buf = m ? Buffer.from(m[1],"base64") : Buffer.from(row.file_data,"base64");
  res.setHeader("Content-Type", row.file_type||"application/pdf");
  res.setHeader("Content-Disposition", `inline; filename="${row.file_name||"documento.pdf"}"`);
  res.send(buf);
});

app.delete("/api/hr/documents/:id", auth, (req, res) => {
  DB.getDb().prepare("DELETE FROM hr_documents WHERE id=?").run(req.params.id);
  res.json({ ok: true });
});

app.get("/api/hr/documents/:id/certificate/:empId", auth, (req, res) => {
  const r = DB.getDb().prepare(`
    SELECT r.*,e.name,e.last_name,e.employee_number,d.title
    FROM hr_document_recipients r
    JOIN employees e ON e.id=r.employee_id
    JOIN hr_documents d ON d.id=r.document_id
    WHERE r.document_id=? AND r.employee_id=?
  `).get(req.params.id, req.params.empId);
  if (!r?.signed_at) return res.status(404).json({ error: "No firmado" });
  res.json({
    document_title: r.title,
    employee_name: `${r.name} ${r.last_name||""}`.trim(),
    employee_number: r.employee_number,
    signed_at: r.signed_at,
    signature_hash: r.signature_hash,
    device_info: r.device_info ? JSON.parse(r.device_info) : null,
  });
});

app.get("/api/mobile/hr/documents", (req, res) => {
  const eid = parseInt(req.query.employee_id);
  if (!eid) return res.status(400).json({ error: "employee_id requerido" });
  const now = new Date().toLocaleDateString('en-CA', { timeZone: getTimezone() });
  const docs = DB.getDb().prepare(`
    SELECT d.id,d.title,d.description,d.file_name,d.file_type,d.expires_at,d.created_at,
      r.sent_at,r.viewed_at,r.signed_at
    FROM hr_document_recipients r JOIN hr_documents d ON d.id=r.document_id
    WHERE r.employee_id=? AND (d.expires_at IS NULL OR d.expires_at>=?)
    ORDER BY r.sent_at DESC
  `).all(eid, now);
  res.json(docs);
});

app.get("/api/mobile/hr/documents/:id/file", (req, res) => {
  const eid = parseInt(req.query.employee_id);
  if (!eid) return res.status(400).json({ error: "employee_id requerido" });
  const db = DB.getDb();
  const recip = db.prepare("SELECT id FROM hr_document_recipients WHERE document_id=? AND employee_id=?").get(req.params.id, eid);
  if (!recip) return res.status(403).end();
  db.prepare("UPDATE hr_document_recipients SET viewed_at=COALESCE(viewed_at,datetime('now','localtime')) WHERE document_id=? AND employee_id=?").run(req.params.id, eid);
  const row = db.prepare("SELECT file_name,file_type,file_data FROM hr_documents WHERE id=?").get(req.params.id);
  if (!row?.file_data) return res.status(404).end();
  const m = row.file_data.match(/^data:[^;]+;base64,(.+)$/);
  const buf = m ? Buffer.from(m[1],"base64") : Buffer.from(row.file_data,"base64");
  res.setHeader("Content-Type", row.file_type||"application/pdf");
  res.setHeader("Content-Disposition", `inline; filename="${row.file_name||"documento.pdf"}"`);
  res.send(buf);
});

app.post("/api/mobile/hr/documents/:id/sign", (req, res) => {
  const { employee_id, device_info } = req.body;
  if (!employee_id) return res.status(400).json({ error: "employee_id requerido" });
  const db = DB.getDb();
  const recip = db.prepare("SELECT id,signed_at FROM hr_document_recipients WHERE document_id=? AND employee_id=?").get(req.params.id, employee_id);
  if (!recip) return res.status(403).json({ error: "No autorizado" });
  if (recip.signed_at) return res.json({ ok: true, already: true });
  const signed_at = new Date().toISOString();
  const sig = crypto.createHash("sha256").update(`${req.params.id}:${employee_id}:${signed_at}`).digest("hex");
  db.prepare("UPDATE hr_document_recipients SET signed_at=?,signature_hash=?,device_info=?,viewed_at=COALESCE(viewed_at,?) WHERE document_id=? AND employee_id=?")
    .run(signed_at, sig, device_info ? JSON.stringify(device_info) : null, signed_at, req.params.id, employee_id);
  res.json({ ok: true, signature_hash: sig, signed_at });
});

function getPort()          { return LOCAL_PORT; }
function getHttpsPort()     { return HTTPS_PORT; }
function getAdminPassword()  { return DB.getDb()?.prepare("SELECT value FROM config WHERE key='admin_password'").get()?.value; }
function getNominaPassword() { return DB.getNominaPassword(); }
function resetNominaPassword() { return DB.resetNominaPassword(); }
function resetAdminPassword() { return DB.resetAdminPassword(); }
// Revisa cada minuto (llamado desde main.js) si algun horario de reporte por correo
// debe dispararse ahora mismo, segun hora configurada + frecuencia (diario/semanal/mensual).
async function checkDueReportSchedules() {
  const db = DB.getDb();
  if (!db) return;
  const now = new Date(nowMX().replace(' ', 'T'));
  const hhmm = now.toTimeString().slice(0, 5);
  // nowMX() ya viene en la zona de negocio; toISOString() aqui forzaria UTC y
  // desfasaria la fecha en horas de la tarde/noche (mismo bug que el de las checadas).
  const todayStr = nowMX().slice(0, 10);
  const due = db.prepare("SELECT * FROM report_email_schedules WHERE active=1 AND send_time=?").all(hhmm);
  for (const sched of due) {
    if (sched.last_sent_at && sched.last_sent_at.slice(0, 10) === todayStr) continue; // ya se mando hoy
    if (sched.frequency === "semanal" && sched.day_of_week != null && now.getDay() !== sched.day_of_week) continue;
    if (sched.frequency === "mensual" && sched.day_of_month != null) {
      const lastDayOfMonth = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
      const targetDom = Math.min(sched.day_of_month, lastDayOfMonth);
      if (now.getDate() !== targetDom) continue;
    }
    const { from, to } = reportDateRangeFor(sched.range_mode);
    try {
      await runReportSchedule(sched, { from, to });
      db.prepare("UPDATE report_email_schedules SET last_sent_at=?, last_sent_status='ok', last_error=NULL WHERE id=?").run(nowMX(), sched.id);
      console.log(`Reporte automatico enviado: "${sched.name}" (${sched.report_type}, ${from} a ${to})`);
    } catch (e) {
      db.prepare("UPDATE report_email_schedules SET last_sent_at=?, last_sent_status='error', last_error=? WHERE id=?").run(nowMX(), e.message, sched.id);
      console.error(`Reporte automatico fallo: "${sched.name}" —`, e.message);
    }
  }
}

function getStats() {
  const db = DB.getDb();
  if (!db) return { employees: 0, todayRecords: 0, devices: 0 };
  const today = new Date().toLocaleDateString('en-CA', { timeZone: getTimezone() });
  return {
    employees:    db.prepare("SELECT COUNT(*) as n FROM employees WHERE active=1").get()?.n || 0,
    todayRecords: db.prepare("SELECT COUNT(*) as n FROM check_ins WHERE date(timestamp)=?").get(today)?.n || 0,
    devices:      db.prepare("SELECT COUNT(*) as n FROM push_tokens").get()?.n || 0,
  };
}

module.exports = { configure, start, stop, getPort, getHttpsPort, getAdminPassword, getStats, getNominaPassword, resetNominaPassword, resetAdminPassword, checkDueReportSchedules, flushAuditOutbox, refreshLicenseInfo, purgeOldCheckinPhotos };
