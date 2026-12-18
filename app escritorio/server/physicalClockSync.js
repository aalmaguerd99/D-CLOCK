// Integracion con checadores fisicos de terceros (ej. IDEMIA) que guardan sus
// propias checadas en una BD SQL Server. Nos conectamos de solo-lectura a esa BD,
// leemos los registros nuevos y los importamos como check_ins normales de D-CLOCK.
// Pensado para soportar varios tipos/marcas de checador a futuro: por eso el query,
// las columnas y el mapeo de entrada/salida son configurables desde el panel, en vez
// de asumir el esquema fijo de una marca.
const sql = require("mssql");

const BATCH_SIZE = 1000;

let deps = { broadcast: () => {}, computeAttendanceStatus: () => ({ attendance_status: null, detected_schedule_id: null }), nextValidTypes: () => ["entrada"] };
const pools = new Map();   // sourceId -> mssql.ConnectionPool
const timers = new Map();  // sourceId -> interval handle

function init(injected) {
  deps = { ...deps, ...injected };
}

function poolConfig(src) {
  return {
    server: src.host,
    port: src.port ? Number(src.port) : 1433,
    database: src.database_name,
    user: src.username,
    password: src.password,
    options: {
      encrypt: !!src.encrypt,
      trustServerCertificate: true,
      // Evita que tedious reconvierta a UTC: necesitamos la hora de pared tal cual
      // la guardo el checador fisico (ver fmtLocal/parseLocal mas abajo).
      useUTC: false,
    },
    connectionTimeout: 8000,
    requestTimeout: 20000,
    pool: { max: 2, min: 0, idleTimeoutMillis: 30000 },
  };
}

async function closePool(sourceId) {
  const p = pools.get(sourceId);
  if (p) { try { await p.close(); } catch {} pools.delete(sourceId); }
}

async function getPool(src) {
  let p = pools.get(src.id);
  if (p && p.connected) return p;
  if (p) { try { await p.close(); } catch {} pools.delete(src.id); }
  p = await new sql.ConnectionPool(poolConfig(src)).connect();
  pools.set(src.id, p);
  return p;
}

// tedious con useUTC:false mete los componentes de hora local en los campos UTC del
// Date — hay que leerlos/escribirlos con los getters/setters UTC para no desfasar.
function fmtLocal(date) {
  const p = (n) => String(n).padStart(2, "0");
  return `${date.getUTCFullYear()}-${p(date.getUTCMonth() + 1)}-${p(date.getUTCDate())} ${p(date.getUTCHours())}:${p(date.getUTCMinutes())}:${p(date.getUTCSeconds())}`;
}
function parseLocal(str) {
  // acepta 'YYYY-MM-DD HH:MM:SS[.mmm]' o lo que Date ya entienda
  const d = new Date(String(str).replace(" ", "T") + (String(str).includes("Z") ? "" : "Z"));
  return d;
}

function baseSubquery(src) {
  return src.query.trim().replace(/;\s*$/, "");
}

// Acepta el nombre de columna con o sin corchetes (el usuario a veces los
// copia del query, ej. "[fecha_checada]") y siempre lo deja entre corchetes
// una sola vez — si no, "[" + "[fecha_checada]" + "]" truena el SQL.
function quoteCol(name) {
  return String(name).trim().replace(/^\[|\]$/g, "");
}

async function testConnection(src) {
  await closePool(src.id || "__test__");
  const pool = await new sql.ConnectionPool(poolConfig({ ...src, id: "__test__" })).connect();
  try {
    const q = `SELECT TOP 5 * FROM (${baseSubquery(src)}) d99src ORDER BY d99src.[${quoteCol(src.cursor_column)}] DESC`;
    const result = await pool.request().query(q);
    return { ok: true, columns: result.recordset.length ? Object.keys(result.recordset[0]) : [], sample: result.recordset };
  } finally {
    try { await pool.close(); } catch {}
  }
}

function cursorParam(request, src, value) {
  if (src.cursor_type === "int") {
    request.input("lastCursor", sql.BigInt, BigInt(Math.trunc(Number(value))));
  } else {
    request.input("lastCursor", sql.DateTime2, parseLocal(value));
  }
}

async function seedInitialCursor(pool, src) {
  if (src.start_from) return src.start_from;
  // Sin backlog configurado: arranca desde el maximo actual para solo traer checadas
  // nuevas de aqui en adelante, no todo el historico del checador.
  const q = `SELECT MAX(d99src.[${quoteCol(src.cursor_column)}]) AS mx FROM (${baseSubquery(src)}) d99src`;
  const r = await pool.request().query(q);
  const mx = r.recordset[0]?.mx;
  if (mx == null) return src.cursor_type === "int" ? "0" : fmtLocal(new Date());
  return src.cursor_type === "int" ? String(mx) : fmtLocal(mx instanceof Date ? mx : new Date(mx));
}

function resolveType(db, employeeId, src, row, ts) {
  if (src.type_column) {
    const raw = String(row[quoteCol(src.type_column)] ?? "").trim().toUpperCase();
    if (src.type_value_salida && raw === String(src.type_value_salida).trim().toUpperCase()) return "salida";
    if (src.type_value_entrada && raw === String(src.type_value_entrada).trim().toUpperCase()) return "entrada";
    return null; // valor no reconocido -> se omite el registro en vez de adivinar direccion
  }
  const dateStr = ts.slice(0, 10);
  const last = db.prepare(
    "SELECT type FROM check_ins WHERE employee_id=? AND date(timestamp)=? ORDER BY timestamp DESC, id DESC LIMIT 1"
  ).get(employeeId, dateStr);
  const valid = deps.nextValidTypes(last ? last.type : null);
  return valid[0];
}

// Logica compartida entre modo "pull" (D-CLOCK se conecta a la BD) y modo "push"
// (un agente dentro de la red del cliente lee la BD y empuja los renglones por HTTPS).
// En ambos casos ya se tienen los renglones crudos del query configurado — solo falta
// emparejar empleado, resolver entrada/salida e insertar el check_in.
function applyRows(db, src, rows) {
  let imported = 0, unmatched = 0, skippedAmbiguous = 0, maxCursorSeen = src.last_cursor_value;

  const insertStmt = db.prepare(
    "INSERT OR IGNORE INTO check_ins (employee_id, type, timestamp, device_id, source_id, external_ref, face_verified) VALUES (?, ?, ?, ?, ?, ?, 0)"
  );
  const updStatus = db.prepare("UPDATE check_ins SET attendance_status=?, detected_schedule_id=? WHERE id=?");

  const applyAll = db.transaction((rows) => {
    for (const row of rows) {
      const cursorVal = row[quoteCol(src.cursor_column)];
      // cursorRepr pagina el query (siguiente corrida pide "> cursorRepr") — debe ser
      // SOLO el valor de la columna cursor. external_ref en cambio dedupe-a el renglon
      // ya importado: si el cursor es una fecha/folio compartido entre varios empleados
      // (lo normal), usar solo cursorRepr como external_ref chocaria entre checadas de
      // distintos empleados al mismo tiempo y una se perderia por el indice unico.
      const cursorRepr = cursorVal instanceof Date ? fmtLocal(cursorVal) : String(cursorVal);

      const empCode = row[quoteCol(src.employee_column)];
      if (empCode === null || empCode === undefined || String(empCode).trim() === "") { unmatched++; continue; }
      const emp = db.prepare("SELECT id FROM employees WHERE UPPER(TRIM(employee_number))=UPPER(TRIM(?))").get(String(empCode));
      if (!emp) { unmatched++; continue; }

      const rawTs = row[quoteCol(src.timestamp_column)];
      const ts = fmtLocal(rawTs instanceof Date ? rawTs : new Date(rawTs));

      const dbType = resolveType(db, emp.id, src, row, ts);
      if (!dbType) { skippedAmbiguous++; continue; }

      const deviceVal = src.device_column ? row[quoteCol(src.device_column)] : null;
      const deviceTag = `idemia:${src.name}${deviceVal ? ":" + deviceVal : ""}`;
      const extRef = `${String(empCode).trim()}|${cursorRepr}${deviceVal ? "|" + deviceVal : ""}`;

      const info = insertStmt.run(emp.id, dbType, ts, deviceTag, src.id, extRef);
      if (info.changes > 0) {
        imported++;
        const { attendance_status, detected_schedule_id } = deps.computeAttendanceStatus(db, emp.id, ts, dbType);
        if (attendance_status) updStatus.run(attendance_status, detected_schedule_id, info.lastInsertRowid);
      }

      // el query ya viene ORDER BY cursor ASC, asi que el ultimo renglon procesado
      // siempre trae el cursor mas alto del lote (evita comparar como texto, que
      // ordena mal numeros de distinta longitud, ej. "9" > "10").
      maxCursorSeen = cursorRepr;
    }
  });
  applyAll(rows);

  return { imported, unmatched, skippedAmbiguous, maxCursorSeen };
}

async function runSync(getDb, sourceId) {
  const db = getDb();
  const src = db.prepare("SELECT * FROM physical_clock_sources WHERE id=?").get(sourceId);
  if (!src) throw new Error("fuente_no_encontrada");
  if (!src.active) return { skipped: true };
  if (src.mode === "push") throw new Error("Esta fuente usa modo agente: el agente local es quien sincroniza, no D-CLOCK.");

  let pool;
  try {
    pool = await getPool(src);
  } catch (e) {
    db.prepare("UPDATE physical_clock_sources SET last_sync_status='error', last_error=?, last_sync_at=datetime('now','localtime') WHERE id=?")
      .run(`Conexion: ${e.message}`, src.id);
    throw e;
  }

  try {
    const lastCursor = src.last_cursor_value || await seedInitialCursor(pool, src);
    const request = pool.request();
    cursorParam(request, src, lastCursor);
    const q = `
      SELECT TOP (${BATCH_SIZE}) * FROM (${baseSubquery(src)}) d99src
      WHERE d99src.[${quoteCol(src.cursor_column)}] > @lastCursor
      ORDER BY d99src.[${quoteCol(src.cursor_column)}] ASC
    `;
    const result = await request.query(q);
    const rows = result.recordset;

    const { imported, unmatched, skippedAmbiguous, maxCursorSeen } = applyRows(db, src, rows);

    db.prepare(`UPDATE physical_clock_sources SET
      last_cursor_value=?, last_sync_at=datetime('now','localtime'), last_sync_status='ok',
      last_sync_count=?, last_sync_unmatched=?, last_error=NULL WHERE id=?`
    ).run(maxCursorSeen ?? lastCursor, imported, unmatched, src.id);

    if (imported > 0) deps.broadcast("data-changed", { resource: "check_ins" });
    return { imported, unmatched, skippedAmbiguous, total: rows.length };
  } catch (e) {
    db.prepare("UPDATE physical_clock_sources SET last_sync_status='error', last_error=?, last_sync_at=datetime('now','localtime') WHERE id=?")
      .run(e.message?.slice(0, 500) || "error desconocido", src.id);
    throw e;
  }
}

// Modo agente: el agente ya trae los renglones (via su propia conexion local a la BD
// del cliente) y solo los empuja aqui. No hay pool/credenciales que manejar.
function pushRows(getDb, sourceId, rows) {
  const db = getDb();
  const src = db.prepare("SELECT * FROM physical_clock_sources WHERE id=?").get(sourceId);
  if (!src) throw new Error("fuente_no_encontrada");
  if (src.mode !== "push") throw new Error("Esta fuente no esta configurada en modo agente");
  if (!src.active) return { skipped: true };

  try {
    const { imported, unmatched, skippedAmbiguous, maxCursorSeen } = applyRows(db, src, rows || []);

    db.prepare(`UPDATE physical_clock_sources SET
      last_cursor_value=?, last_sync_at=datetime('now','localtime'), last_sync_status='ok',
      last_sync_count=?, last_sync_unmatched=?, last_error=NULL WHERE id=?`
    ).run(maxCursorSeen ?? src.last_cursor_value, imported, unmatched, src.id);

    if (imported > 0) deps.broadcast("data-changed", { resource: "check_ins" });
    return { imported, unmatched, skippedAmbiguous, total: (rows || []).length };
  } catch (e) {
    db.prepare("UPDATE physical_clock_sources SET last_sync_status='error', last_error=?, last_sync_at=datetime('now','localtime') WHERE id=?")
      .run(e.message?.slice(0, 500) || "error desconocido", src.id);
    throw e;
  }
}

function unschedule(sourceId) {
  const t = timers.get(sourceId);
  if (t) { clearInterval(t); timers.delete(sourceId); }
}

function schedule(getDb, src) {
  unschedule(src.id);
  if (!src.active || src.mode === "push") return; // modo agente: nadie que D-CLOCK deba llamar por su cuenta
  const ms = Math.max(1, Number(src.poll_interval_minutes) || 5) * 60 * 1000;
  const t = setInterval(() => {
    runSync(getDb, src.id).catch((e) => console.error(`[physical-sync] fuente ${src.id} (${src.name}):`, e.message));
  }, ms);
  timers.set(src.id, t);
}

function startAll(getDb) {
  const db = getDb();
  const sources = db.prepare("SELECT * FROM physical_clock_sources WHERE active=1").all();
  for (const src of sources) schedule(getDb, src);
}

async function stopAll() {
  for (const id of [...timers.keys()]) unschedule(id);
  for (const id of [...pools.keys()]) await closePool(id);
}

module.exports = { init, testConnection, runSync, pushRows, schedule, unschedule, startAll, stopAll, closePool };
