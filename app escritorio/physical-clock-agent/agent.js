// Agente local para checadores fisicos cuya BD esta en una red privada que el
// servidor de D-CLOCK no puede alcanzar (ej. D-CLOCK en un VPS, BD en la LAN del
// cliente). Corre DENTRO de esa red: lee la BD con la configuracion de abajo y
// empuja los renglones nuevos a D-CLOCK por HTTPS (conexion saliente, no requiere
// abrir ningun puerto). Las credenciales de la BD solo viven en config.json, nunca
// se mandan ni se guardan en D-CLOCK.
//
// Diseñado para ejecutarse una vez y salir — prograpramalo en el Programador de
// tareas de Windows cada N minutos (mismo intervalo que "Cada cuantos minutos" en
// D-CLOCK). No necesita quedarse corriendo como servicio.
//
// Uso:
//   1. npm install
//   2. copia config.example.json a config.json y llena tus datos
//   3. node agent.js   (o agenda esto en el Programador de tareas)
const fs = require("fs");
const path = require("path");
const sql = require("mssql");

const CONFIG_PATH = path.join(__dirname, "config.json");
const BATCH_SIZE = 1000;

function loadConfig() {
  if (!fs.existsSync(CONFIG_PATH)) {
    throw new Error(`No existe ${CONFIG_PATH} — copia config.example.json a config.json y llenalo`);
  }
  return JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
}

async function fetchJson(url, opts) {
  const res = await fetch(url, opts);
  const text = await res.text();
  let body; try { body = text ? JSON.parse(text) : {}; } catch { body = { raw: text }; }
  if (!res.ok) throw new Error(`${opts?.method || "GET"} ${url} -> ${res.status}: ${body.error || text}`);
  return body;
}

function baseSubquery(query) {
  return query.trim().replace(/;\s*$/, "");
}

async function seedInitialCursor(pool, cfg) {
  if (cfg.start_from) return cfg.start_from;
  const q = `SELECT MAX(d99src.[${cfg.cursor_column}]) AS mx FROM (${baseSubquery(cfg.query)}) d99src`;
  const r = await pool.request().query(q);
  const mx = r.recordset[0]?.mx;
  if (mx == null) return cfg.cursor_type === "int" ? "0" : new Date().toISOString();
  return cfg.cursor_type === "int" ? String(mx) : (mx instanceof Date ? mx.toISOString() : String(mx));
}

async function main() {
  const local = loadConfig();
  if (!local.dclock_url || !local.source_id || !local.agent_token) {
    throw new Error("config.json incompleto: faltan dclock_url, source_id o agent_token");
  }
  const base = local.dclock_url.replace(/\/+$/, "");
  const headers = { "X-Agent-Token": local.agent_token, "Content-Type": "application/json" };

  console.log(`[agent] pidiendo configuracion de la fuente ${local.source_id} a D-CLOCK...`);
  const cfg = await fetchJson(`${base}/api/agent/physical-sources/${local.source_id}/config`, { headers });

  if (!cfg.active) {
    console.log("[agent] fuente inactiva en D-CLOCK, no hago nada.");
    return;
  }

  console.log(`[agent] conectando a ${local.sql.host}:${local.sql.port}/${local.sql.database}...`);
  const pool = await new sql.ConnectionPool({
    server: local.sql.host,
    port: Number(local.sql.port) || 1433,
    database: local.sql.database,
    user: local.sql.user,
    password: local.sql.password,
    options: {
      encrypt: !!local.sql.encrypt,
      trustServerCertificate: true,
      useUTC: false, // igual que D-CLOCK: queremos la hora de pared tal cual la guardo el checador
    },
    connectionTimeout: 8000,
    requestTimeout: 20000,
    pool: { max: 2, min: 0, idleTimeoutMillis: 30000 },
  }).connect();

  try {
    const lastCursor = cfg.last_cursor_value || await seedInitialCursor(pool, cfg);
    const request = pool.request();
    if (cfg.cursor_type === "int") request.input("lastCursor", sql.BigInt, BigInt(Math.trunc(Number(lastCursor))));
    else request.input("lastCursor", sql.DateTime2, new Date(String(lastCursor).replace(" ", "T") + (String(lastCursor).includes("Z") ? "" : "Z")));

    const q = `
      SELECT TOP (${BATCH_SIZE}) * FROM (${baseSubquery(cfg.query)}) d99src
      WHERE d99src.[${cfg.cursor_column}] > @lastCursor
      ORDER BY d99src.[${cfg.cursor_column}] ASC
    `;
    const result = await request.query(q);
    const rows = result.recordset;
    console.log(`[agent] ${rows.length} renglon(es) nuevo(s) desde el ultimo cursor. Empujando a D-CLOCK...`);

    const push = await fetchJson(`${base}/api/agent/physical-sources/${local.source_id}/push`, {
      method: "POST",
      headers,
      body: JSON.stringify({ rows }),
    });
    console.log(`[agent] listo: importados=${push.imported} sin_coincidencia=${push.unmatched} ambiguos=${push.skippedAmbiguous}`);
  } finally {
    await pool.close();
  }
}

main().catch((e) => {
  console.error("[agent] ERROR:", e.message);
  process.exit(1);
});
