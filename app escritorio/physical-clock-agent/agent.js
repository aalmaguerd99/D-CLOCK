// Agente local para checadores fisicos cuya BD esta en una red privada que el
// servidor de D-CLOCK no puede alcanzar (ej. D-CLOCK en un VPS, BD en la LAN del
// cliente). Corre DENTRO de esa red: lee la BD con la configuracion de abajo y
// empuja los renglones nuevos a D-CLOCK por HTTPS (conexion saliente, no requiere
// abrir ningun puerto). Las credenciales de la BD solo viven en config.json, nunca
// se mandan ni se guardan en D-CLOCK.
//
// Se distribuye como un .exe empacado (ver package.json, script "build") que ya
// trae Node adentro — no requiere tener Node instalado en la PC del cliente.
//
// Primer uso (doble clic, o "DClockAgent.exe"): si config.json no tiene credenciales
// de la BD, pide los datos por consola, los guarda, se registra solo en el
// Programador de tareas de Windows (cada N minutos) y hace una primera sincronizada.
// Usos siguientes: el Programador de tareas lo vuelve a llamar con "--task" (sin
// preguntas, sin pausa) cada N minutos. Correrlo de nuevo a mano (doble clic) sin
// "--task" hace una sincronizada de prueba y muestra el resultado.
const fs = require("fs");
const path = require("path");
const readline = require("readline/promises");
const { execFileSync } = require("child_process");
const sql = require("mssql");

const EXE_PATH = process.pkg ? process.execPath : __filename;
const BASE_DIR = path.dirname(EXE_PATH);
const CONFIG_PATH = path.join(BASE_DIR, "config.json");
const TASK_NAME = "D-CLOCK Agente Checador Fisico";
const BATCH_SIZE = 1000;
const isTaskRun = process.argv.includes("--task");
const isUninstall = process.argv.includes("--uninstall");

function loadConfig() {
  if (!fs.existsSync(CONFIG_PATH)) {
    throw new Error(`No existe ${CONFIG_PATH} — vuelve a descargar el agente desde D-CLOCK`);
  }
  return JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
}
function saveConfig(cfg) {
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2));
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

// Acepta el nombre de columna con o sin corchetes (ej. "[fecha_checada]",
// copiado del query) y lo deja entre corchetes una sola vez.
function quoteCol(name) {
  return String(name).trim().replace(/^\[|\]$/g, "");
}

async function seedInitialCursor(pool, cfg) {
  if (cfg.start_from) return cfg.start_from;
  const q = `SELECT MAX(d99src.[${quoteCol(cfg.cursor_column)}]) AS mx FROM (${baseSubquery(cfg.query)}) d99src`;
  const r = await pool.request().query(q);
  const mx = r.recordset[0]?.mx;
  if (mx == null) return cfg.cursor_type === "int" ? "0" : new Date().toISOString();
  return cfg.cursor_type === "int" ? String(mx) : (mx instanceof Date ? mx.toISOString() : String(mx));
}

// ── Asistente de primera instalacion: pide las credenciales de la BD del
// checador, las guarda y registra la tarea programada. No toca nada de D-CLOCK
// (dclock_url/source_id/agent_token ya vienen listos en el config.json del zip).
async function installWizard(cfg) {
  console.log("=== Instalacion del agente D-CLOCK ===");
  console.log(`Fuente: ${cfg.dclock_url} (id ${cfg.source_id})`);
  console.log("Faltan los datos de conexion al SQL Server del checador fisico.\n");

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const ask = async (q, def) => {
    const a = (await rl.question(def ? `${q} [${def}]: ` : `${q}: `)).trim();
    return a || def || "";
  };
  cfg.sql = cfg.sql || {};
  cfg.sql.host = await ask("Host o IP del SQL Server", cfg.sql.host);
  cfg.sql.port = Number(await ask("Puerto", String(cfg.sql.port || 1433))) || 1433;
  cfg.sql.database = await ask("Base de datos", cfg.sql.database);
  cfg.sql.user = await ask("Usuario", cfg.sql.user);
  cfg.sql.password = await ask("Contraseña", cfg.sql.password);
  cfg.sql.encrypt = /^s(i|í)?$/i.test(await ask("¿Usa cifrado (encrypt)? s/n", cfg.sql.encrypt ? "s" : "n"));
  rl.close();

  saveConfig(cfg);
  console.log("\nConfiguracion guardada.");

  try {
    registerScheduledTask(cfg.poll_interval_minutes || 5);
    console.log(`Tarea programada "${TASK_NAME}" creada (cada ${cfg.poll_interval_minutes || 5} min).\n`);
  } catch (e) {
    console.log(`\n[aviso] No se pudo crear la tarea programada automaticamente (${e.message.trim()}).`);
    console.log(`Hazlo a mano: clic derecho sobre "${path.basename(EXE_PATH)}" -> Ejecutar como administrador, o crea`);
    console.log(`la tarea en el Programador de tareas apuntando a este .exe con el argumento --task.\n`);
  }
  return cfg;
}

function registerScheduledTask(intervalMinutes) {
  const exe = EXE_PATH;
  try { execFileSync("schtasks", ["/delete", "/tn", TASK_NAME, "/f"], { stdio: "ignore" }); } catch {}
  // Sin /rl highest: ese nivel pide permisos de administrador (Acceso denegado si
  // se corre como usuario normal) y no lo necesitamos, la tarea solo lee la BD y
  // hace peticiones HTTPS.
  execFileSync("schtasks", [
    "/create", "/tn", TASK_NAME,
    "/tr", `"${exe}" --task`,
    "/sc", "minute", "/mo", String(Math.max(1, Number(intervalMinutes) || 5)),
    "/f",
  ]);
}
function unregisterScheduledTask() {
  execFileSync("schtasks", ["/delete", "/tn", TASK_NAME, "/f"], { stdio: "ignore" });
}

async function runOnce(cfg) {
  const base = cfg.dclock_url.replace(/\/+$/, "");
  const headers = { "X-Agent-Token": cfg.agent_token, "Content-Type": "application/json" };

  console.log(`[agent] pidiendo configuracion de la fuente ${cfg.source_id} a D-CLOCK...`);
  const remote = await fetchJson(`${base}/api/agent/physical-sources/${cfg.source_id}/config`, { headers });

  if (!remote.active) {
    console.log("[agent] fuente inactiva en D-CLOCK, no hago nada.");
    return;
  }

  console.log(`[agent] conectando a ${cfg.sql.host}:${cfg.sql.port}/${cfg.sql.database}...`);
  const pool = await new sql.ConnectionPool({
    server: cfg.sql.host,
    port: Number(cfg.sql.port) || 1433,
    database: cfg.sql.database,
    user: cfg.sql.user,
    password: cfg.sql.password,
    options: {
      encrypt: !!cfg.sql.encrypt,
      trustServerCertificate: true,
      useUTC: false, // igual que D-CLOCK: queremos la hora de pared tal cual la guardo el checador
    },
    connectionTimeout: 8000,
    requestTimeout: 20000,
    pool: { max: 2, min: 0, idleTimeoutMillis: 30000 },
  }).connect();

  try {
    const lastCursor = remote.last_cursor_value || await seedInitialCursor(pool, remote);
    const request = pool.request();
    if (remote.cursor_type === "int") request.input("lastCursor", sql.BigInt, BigInt(Math.trunc(Number(lastCursor))));
    else request.input("lastCursor", sql.DateTime2, new Date(String(lastCursor).replace(" ", "T") + (String(lastCursor).includes("Z") ? "" : "Z")));

    const q = `
      SELECT TOP (${BATCH_SIZE}) * FROM (${baseSubquery(remote.query)}) d99src
      WHERE d99src.[${quoteCol(remote.cursor_column)}] > @lastCursor
      ORDER BY d99src.[${quoteCol(remote.cursor_column)}] ASC
    `;
    const result = await request.query(q);
    const rows = result.recordset;
    console.log(`[agent] ${rows.length} renglon(es) nuevo(s) desde el ultimo cursor. Empujando a D-CLOCK...`);

    const push = await fetchJson(`${base}/api/agent/physical-sources/${cfg.source_id}/push`, {
      method: "POST",
      headers,
      body: JSON.stringify({ rows }),
    });
    console.log(`[agent] listo: importados=${push.imported} sin_coincidencia=${push.unmatched} ambiguos=${push.skippedAmbiguous}`);
  } finally {
    await pool.close();
  }
}

async function pause() {
  if (isTaskRun) return; // corrida desatendida (Programador de tareas): no hay quien lea la pausa
  try {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    await rl.question("\nPresiona Enter para cerrar...");
    rl.close();
  } catch {}
}

async function main() {
  if (isUninstall) {
    unregisterScheduledTask();
    console.log(`Tarea programada "${TASK_NAME}" eliminada. Borra esta carpeta si ya no vas a usar el agente.`);
    return;
  }

  let cfg = loadConfig();
  if (!cfg.dclock_url || !cfg.source_id || !cfg.agent_token) {
    throw new Error("config.json incompleto: faltan dclock_url, source_id o agent_token — vuelve a descargar el agente desde D-CLOCK");
  }

  if (!cfg.sql?.host) {
    if (isTaskRun) throw new Error("Falta configurar la conexion a la BD — corre el agente sin --task para completar la instalacion");
    cfg = await installWizard(cfg);
  }

  await runOnce(cfg);
}

main()
  .then(() => pause())
  .catch(async (e) => {
    console.error("[agent] ERROR:", e.message);
    await pause();
    process.exit(1);
  });
