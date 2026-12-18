const Database = require("better-sqlite3");
const bcrypt    = require("bcryptjs");
const crypto    = require("crypto");
const path      = require("path");
const fs        = require("fs");

let db = null;

function rndPassword(len = 12) {
  const chars = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
  const bytes = crypto.randomBytes(len);
  return Array.from({ length: len }, (_, i) => chars[bytes[i] % chars.length]).join("");
}

function init(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true });
  db = new Database(path.join(dataDir, "dclock.db"));
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");

  db.exec(`
    CREATE TABLE IF NOT EXISTS config (
      key   TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS sessions (
      token      TEXT PRIMARY KEY,
      expires_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS departments (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      name       TEXT NOT NULL UNIQUE,
      created_at TEXT DEFAULT (datetime('now','localtime'))
    );

    CREATE TABLE IF NOT EXISTS job_titles (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      name       TEXT NOT NULL UNIQUE,
      created_at TEXT DEFAULT (datetime('now','localtime'))
    );

    CREATE TABLE IF NOT EXISTS areas (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      name          TEXT NOT NULL,
      type          TEXT NOT NULL DEFAULT 'oficina',
      department_id INTEGER REFERENCES departments(id) ON DELETE SET NULL,
      created_at    TEXT DEFAULT (datetime('now','localtime'))
    );

    CREATE TABLE IF NOT EXISTS schedules (
      id                INTEGER PRIMARY KEY AUTOINCREMENT,
      name              TEXT NOT NULL,
      type              TEXT NOT NULL DEFAULT 'trabajo',
      color             TEXT NOT NULL DEFAULT 'morning',
      check_in_time     TEXT NOT NULL DEFAULT '09:00',
      check_out_time    TEXT NOT NULL DEFAULT '18:00',
      days              TEXT NOT NULL DEFAULT '["lun","mar","mie","jue","vie"]',
      tolerance_minutes INTEGER DEFAULT 15,
      created_at        TEXT DEFAULT (datetime('now','localtime'))
    );

    CREATE TABLE IF NOT EXISTS geofences (
      id             INTEGER PRIMARY KEY AUTOINCREMENT,
      name           TEXT NOT NULL,
      latitude       REAL NOT NULL,
      longitude      REAL NOT NULL,
      radius_meters  INTEGER NOT NULL DEFAULT 100,
      active         INTEGER DEFAULT 1,
      created_at     TEXT DEFAULT (datetime('now','localtime'))
    );

    CREATE TABLE IF NOT EXISTS employees (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      employee_number TEXT UNIQUE NOT NULL,
      name            TEXT NOT NULL,
      last_name       TEXT,
      email           TEXT,
      phone           TEXT,
      nss             TEXT,
      curp            TEXT,
      rfc             TEXT,
      gender          TEXT,
      birth_date      TEXT,
      address         TEXT,
      department_id   INTEGER REFERENCES departments(id)  ON DELETE SET NULL,
      area_id         INTEGER REFERENCES areas(id)        ON DELETE SET NULL,
      job_title_id    INTEGER REFERENCES job_titles(id)   ON DELETE SET NULL,
      schedule_id     INTEGER REFERENCES schedules(id)    ON DELETE SET NULL,
      geofence_id     INTEGER REFERENCES geofences(id)    ON DELETE SET NULL,
      pin             TEXT,
      photo           TEXT,
      active          INTEGER DEFAULT 1,
      created_at      TEXT DEFAULT (datetime('now','localtime')),
      hire_date      TEXT
    );

    CREATE TABLE IF NOT EXISTS schedule_assignments (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      employee_id INTEGER NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
      date        TEXT NOT NULL,
      schedule_id INTEGER NOT NULL REFERENCES schedules(id) ON DELETE CASCADE,
      created_at  TEXT DEFAULT (datetime('now','localtime')),
      UNIQUE(employee_id, date)
    );

    CREATE TABLE IF NOT EXISTS check_ins (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      employee_id INTEGER NOT NULL REFERENCES employees(id),
      type        TEXT NOT NULL CHECK(type IN ('entrada','salida')),
      timestamp   TEXT NOT NULL DEFAULT (datetime('now','localtime')),
      latitude    REAL,
      longitude   REAL,
      geofence_id INTEGER REFERENCES geofences(id),
      device_id   TEXT,
      on_time     INTEGER DEFAULT 1
    );

    CREATE TABLE IF NOT EXISTS teams (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      name        TEXT NOT NULL,
      description TEXT,
      admin_id    INTEGER REFERENCES employees(id) ON DELETE SET NULL,
      created_at  TEXT DEFAULT (datetime('now','localtime'))
    );

    CREATE TABLE IF NOT EXISTS team_members (
      team_id     INTEGER NOT NULL REFERENCES teams(id)     ON DELETE CASCADE,
      employee_id INTEGER NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
      PRIMARY KEY (team_id, employee_id)
    );

    CREATE TABLE IF NOT EXISTS vacation_balances (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      employee_id  INTEGER NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
      year         INTEGER NOT NULL,
      days_granted INTEGER NOT NULL DEFAULT 0,
      days_used    INTEGER NOT NULL DEFAULT 0,
      UNIQUE(employee_id, year)
    );

    CREATE TABLE IF NOT EXISTS vacation_requests (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      employee_id  INTEGER NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
      start_date   TEXT NOT NULL,
      end_date     TEXT NOT NULL,
      days_count   INTEGER NOT NULL,
      status       TEXT NOT NULL DEFAULT 'pending',
      notes        TEXT,
      requested_at TEXT DEFAULT (datetime('now','localtime')),
      reviewed_at  TEXT,
      review_notes TEXT
    );

    CREATE TABLE IF NOT EXISTS push_tokens (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      employee_id INTEGER NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
      token       TEXT NOT NULL,
      platform    TEXT,
      updated_at  TEXT DEFAULT (datetime('now','localtime')),
      UNIQUE(employee_id)
    );

    CREATE TABLE IF NOT EXISTS notifications (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      title        TEXT NOT NULL,
      body         TEXT NOT NULL,
      employee_ids TEXT,
      sent_count   INTEGER DEFAULT 0,
      sent_at      TEXT DEFAULT (datetime('now','localtime'))
    );

    CREATE INDEX IF NOT EXISTS idx_ci_emp    ON check_ins(employee_id);
    CREATE INDEX IF NOT EXISTS idx_ci_time   ON check_ins(timestamp);
    CREATE INDEX IF NOT EXISTS idx_sa_emp    ON schedule_assignments(employee_id);
    CREATE INDEX IF NOT EXISTS idx_sa_date   ON schedule_assignments(date);
    CREATE INDEX IF NOT EXISTS idx_tm_team   ON team_members(team_id);
    CREATE INDEX IF NOT EXISTS idx_tm_emp    ON team_members(employee_id);
  `);

  // Migrations for existing databases (ignore errors if column already exists)
  const migrations = [
    "ALTER TABLE schedules ADD COLUMN type  TEXT NOT NULL DEFAULT 'trabajo'",
    "ALTER TABLE schedules ADD COLUMN color TEXT NOT NULL DEFAULT 'morning'",
    "ALTER TABLE employees ADD COLUMN area_id INTEGER REFERENCES areas(id) ON DELETE SET NULL",
    "ALTER TABLE employees ADD COLUMN photo TEXT",
    "CREATE TABLE IF NOT EXISTS job_titles (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE, created_at TEXT DEFAULT (datetime('now','localtime')))",
    "ALTER TABLE employees ADD COLUMN last_name TEXT",
    "ALTER TABLE employees ADD COLUMN rfc TEXT",
    "ALTER TABLE employees ADD COLUMN gender TEXT",
    "ALTER TABLE employees ADD COLUMN birth_date TEXT",
    "ALTER TABLE employees ADD COLUMN address TEXT",
    "ALTER TABLE employees ADD COLUMN job_title_id INTEGER REFERENCES job_titles(id) ON DELETE SET NULL",
    "ALTER TABLE check_ins ADD COLUMN photo TEXT",
    "ALTER TABLE employees ADD COLUMN face_descriptor TEXT DEFAULT NULL",
    "ALTER TABLE employees ADD COLUMN is_admin INTEGER DEFAULT 0",
    "ALTER TABLE check_ins ADD COLUMN face_verified INTEGER DEFAULT NULL",
    "ALTER TABLE schedules ADD COLUMN falta_minutes INTEGER DEFAULT 60",
    "ALTER TABLE check_ins ADD COLUMN attendance_status TEXT DEFAULT NULL",
    "ALTER TABLE check_ins ADD COLUMN detected_schedule_id INTEGER REFERENCES schedules(id) ON DELETE SET NULL",
    "ALTER TABLE employees ADD COLUMN hire_date TEXT",
    "CREATE TABLE IF NOT EXISTS vacation_balances (id INTEGER PRIMARY KEY AUTOINCREMENT, employee_id INTEGER NOT NULL REFERENCES employees(id) ON DELETE CASCADE, year INTEGER NOT NULL, days_granted INTEGER NOT NULL DEFAULT 0, days_used INTEGER NOT NULL DEFAULT 0, UNIQUE(employee_id, year))",
    "CREATE TABLE IF NOT EXISTS vacation_requests (id INTEGER PRIMARY KEY AUTOINCREMENT, employee_id INTEGER NOT NULL REFERENCES employees(id) ON DELETE CASCADE, start_date TEXT NOT NULL, end_date TEXT NOT NULL, days_count INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'pending', notes TEXT, requested_at TEXT DEFAULT (datetime('now','localtime')), reviewed_at TEXT, review_notes TEXT)",
    "CREATE TABLE IF NOT EXISTS push_tokens (id INTEGER PRIMARY KEY AUTOINCREMENT, employee_id INTEGER NOT NULL REFERENCES employees(id) ON DELETE CASCADE, token TEXT NOT NULL, platform TEXT, updated_at TEXT DEFAULT (datetime('now','localtime')), UNIQUE(employee_id))",
    "CREATE TABLE IF NOT EXISTS notifications (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, body TEXT NOT NULL, employee_ids TEXT, sent_count INTEGER DEFAULT 0, sent_at TEXT DEFAULT (datetime('now','localtime')))",
    "ALTER TABLE employees ADD COLUMN daily_salary REAL DEFAULT NULL",
    // v1.4 tables
    "CREATE TABLE IF NOT EXISTS payroll_config (id INTEGER PRIMARY KEY AUTOINCREMENT, employee_id INTEGER NOT NULL REFERENCES employees(id) ON DELETE CASCADE, monthly_salary REAL NOT NULL DEFAULT 0, payment_freq TEXT NOT NULL DEFAULT 'monthly', updated_at TEXT DEFAULT (datetime('now','localtime')), UNIQUE(employee_id))",
    "CREATE TABLE IF NOT EXISTS area_transfers (id INTEGER PRIMARY KEY AUTOINCREMENT, employee_id INTEGER NOT NULL REFERENCES employees(id) ON DELETE CASCADE, from_area_id INTEGER REFERENCES areas(id) ON DELETE SET NULL, to_area_id INTEGER NOT NULL REFERENCES areas(id) ON DELETE CASCADE, requested_by INTEGER REFERENCES employees(id) ON DELETE SET NULL, confirmed_by INTEGER REFERENCES employees(id) ON DELETE SET NULL, status TEXT NOT NULL DEFAULT 'pending', notes TEXT, requested_at TEXT DEFAULT (datetime('now','localtime')), resolved_at TEXT)",
    "CREATE TABLE IF NOT EXISTS absence_notes (id INTEGER PRIMARY KEY AUTOINCREMENT, employee_id INTEGER NOT NULL REFERENCES employees(id) ON DELETE CASCADE, date TEXT NOT NULL, note TEXT NOT NULL, added_by INTEGER REFERENCES employees(id) ON DELETE SET NULL, created_at TEXT DEFAULT (datetime('now','localtime')))",
    "ALTER TABLE employees ADD COLUMN is_team_leader INTEGER DEFAULT 0",
    // v1.4.3 — tipo de ausencia pagada en vacation_requests
    "ALTER TABLE vacation_requests ADD COLUMN type TEXT DEFAULT 'vacation'",
    // v1.5.1 — transferencias por equipo (reemplaza área destino)
    "CREATE TABLE IF NOT EXISTS team_transfers (id INTEGER PRIMARY KEY AUTOINCREMENT, employee_id INTEGER NOT NULL REFERENCES employees(id) ON DELETE CASCADE, from_team_id INTEGER REFERENCES teams(id) ON DELETE SET NULL, to_team_id INTEGER NOT NULL REFERENCES teams(id) ON DELETE CASCADE, requested_by INTEGER REFERENCES employees(id) ON DELETE SET NULL, confirmed_by INTEGER REFERENCES employees(id) ON DELETE SET NULL, status TEXT NOT NULL DEFAULT 'pending', notes TEXT, requested_at TEXT DEFAULT (datetime('now','localtime')), resolved_at TEXT)",
    // v1.5.5 — estado de revisión en notas de ausencia
    "ALTER TABLE absence_notes ADD COLUMN status TEXT DEFAULT 'pending'",
    // v1.5.68 — registro de pagos de nómina
    "CREATE TABLE IF NOT EXISTS payroll_payments (id INTEGER PRIMARY KEY AUTOINCREMENT, employee_id INTEGER NOT NULL REFERENCES employees(id) ON DELETE CASCADE, period_from TEXT NOT NULL, period_to TEXT NOT NULL, payment_date TEXT NOT NULL, amount REAL NOT NULL DEFAULT 0, payment_freq TEXT, notes TEXT, created_at TEXT DEFAULT (datetime('now','localtime')))",
    // v1.5.73 — disponibilidad (standby) sin checada
    "CREATE TABLE IF NOT EXISTS standby_records (id INTEGER PRIMARY KEY AUTOINCREMENT, employee_id INTEGER NOT NULL REFERENCES employees(id) ON DELETE CASCADE, date TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'no_disponible', notes TEXT, created_at TEXT DEFAULT (datetime('now','localtime')), UNIQUE(employee_id, date))",
    // v1.5.91 — documentos RH con firma electrónica simple
    "CREATE TABLE IF NOT EXISTS hr_documents (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, description TEXT, file_name TEXT, file_type TEXT, file_data TEXT, created_by TEXT, created_at TEXT DEFAULT (datetime('now','localtime')), expires_at TEXT)",
    "CREATE TABLE IF NOT EXISTS hr_document_recipients (id INTEGER PRIMARY KEY AUTOINCREMENT, document_id INTEGER NOT NULL REFERENCES hr_documents(id) ON DELETE CASCADE, employee_id INTEGER NOT NULL REFERENCES employees(id), sent_at TEXT DEFAULT (datetime('now','localtime')), viewed_at TEXT, signed_at TEXT, signature_hash TEXT, device_info TEXT, UNIQUE(document_id, employee_id))",
    // v1.5.95 — checadas offline: cola local en el celular que sincroniza al recuperar señal
    "ALTER TABLE check_ins ADD COLUMN client_id TEXT",
    "ALTER TABLE check_ins ADD COLUMN offline INTEGER DEFAULT 0",
    "ALTER TABLE check_ins ADD COLUMN synced_at TEXT",
    "CREATE UNIQUE INDEX IF NOT EXISTS idx_checkins_client_id ON check_ins(client_id) WHERE client_id IS NOT NULL",
    // v1.6.0 — horarios: exigir geocerca para poder checar (evita checadas desde casa)
    "ALTER TABLE schedules ADD COLUMN require_geofence INTEGER DEFAULT 0",
    // v1.7.23 — correos automaticos de reportes (asistencia/nomina) por horario
    `CREATE TABLE IF NOT EXISTS report_email_schedules (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      name            TEXT NOT NULL,
      report_type     TEXT NOT NULL DEFAULT 'asistencia',
      recipients      TEXT NOT NULL,
      frequency       TEXT NOT NULL DEFAULT 'diario',
      send_time       TEXT NOT NULL DEFAULT '08:00',
      day_of_week     INTEGER,
      day_of_month    INTEGER,
      range_mode      TEXT NOT NULL DEFAULT 'dia_anterior',
      active          INTEGER DEFAULT 1,
      last_sent_at    TEXT,
      last_sent_status TEXT,
      last_error      TEXT,
      created_at      TEXT DEFAULT (datetime('now','localtime'))
    )`,
    "ALTER TABLE schedules ADD COLUMN group_shift_ids TEXT DEFAULT NULL",
    // v1.7.38 — integracion con checadores fisicos de terceros (conexion a su BD, ej. IDEMIA)
    `CREATE TABLE IF NOT EXISTS physical_clock_sources (
      id                    INTEGER PRIMARY KEY AUTOINCREMENT,
      name                  TEXT NOT NULL,
      db_type               TEXT NOT NULL DEFAULT 'mssql',
      host                  TEXT NOT NULL,
      port                  INTEGER DEFAULT 1433,
      database_name         TEXT NOT NULL,
      username              TEXT NOT NULL,
      password              TEXT NOT NULL,
      encrypt               INTEGER DEFAULT 0,
      query                 TEXT NOT NULL,
      cursor_column         TEXT NOT NULL,
      cursor_type           TEXT NOT NULL DEFAULT 'datetime',
      employee_column       TEXT NOT NULL,
      timestamp_column      TEXT NOT NULL,
      type_column           TEXT,
      type_value_entrada    TEXT,
      type_value_salida     TEXT,
      device_column         TEXT,
      start_from            TEXT,
      last_cursor_value     TEXT,
      poll_interval_minutes INTEGER NOT NULL DEFAULT 5,
      active                INTEGER DEFAULT 1,
      last_sync_at          TEXT,
      last_sync_status      TEXT,
      last_sync_count       INTEGER DEFAULT 0,
      last_sync_unmatched   INTEGER DEFAULT 0,
      last_error            TEXT,
      created_at            TEXT DEFAULT (datetime('now','localtime'))
    )`,
    "ALTER TABLE check_ins ADD COLUMN source_id INTEGER REFERENCES physical_clock_sources(id) ON DELETE SET NULL",
    "ALTER TABLE check_ins ADD COLUMN external_ref TEXT",
    "CREATE UNIQUE INDEX IF NOT EXISTS idx_checkins_source_extref ON check_ins(source_id, external_ref) WHERE source_id IS NOT NULL AND external_ref IS NOT NULL",
    // v1.7.42 — turnos que no dan derecho a vale de despensa aunque se trabajen
    "ALTER TABLE schedules ADD COLUMN vale_despensa_exempt INTEGER DEFAULT 0",
    // v1.7.43 — fecha de alta en seguro social y tipo de sangre
    "ALTER TABLE employees ADD COLUMN imss_date TEXT",
    "ALTER TABLE employees ADD COLUMN blood_type TEXT",
    // v1.7.44 — auditoría legal: los registros nunca se borran de verdad (soft-delete),
    // quedan ocultos pero siguen en la base + se reportan a servidor externo (inalterable
    // desde este equipo) para servir como evidencia ante una demanda.
    "ALTER TABLE check_ins ADD COLUMN deleted_at TEXT",
    "ALTER TABLE check_ins ADD COLUMN deleted_by TEXT",
    "ALTER TABLE absence_notes ADD COLUMN deleted_at TEXT",
    "ALTER TABLE absence_notes ADD COLUMN deleted_by TEXT",
    "ALTER TABLE payroll_payments ADD COLUMN deleted_at TEXT",
    "ALTER TABLE payroll_payments ADD COLUMN deleted_by TEXT",
    "ALTER TABLE vacation_requests ADD COLUMN deleted_at TEXT",
    "ALTER TABLE vacation_requests ADD COLUMN deleted_by TEXT",
    `CREATE TABLE IF NOT EXISTS audit_log (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      entity_type   TEXT NOT NULL,
      entity_id     INTEGER NOT NULL,
      action        TEXT NOT NULL,
      snapshot      TEXT,
      performed_by  TEXT,
      performed_at  TEXT DEFAULT (datetime('now','localtime')),
      synced_at     TEXT
    )`,
    // v1.7.46 — usuarios del sistema (ademas de la clave maestra), para saber
    // quien hizo cada cambio en la auditoria
    `CREATE TABLE IF NOT EXISTS system_users (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      username      TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      display_name  TEXT,
      active        INTEGER NOT NULL DEFAULT 1,
      created_at    TEXT DEFAULT (datetime('now','localtime')),
      created_by    TEXT
    )`,
    "ALTER TABLE sessions ADD COLUMN username TEXT",
    // v1.7.46 — incapacidad pedida desde la app, con comprobante adjunto
    // (mismo flujo/tabla que vacaciones, type='incapacidad' ya existia del lado admin)
    "ALTER TABLE vacation_requests ADD COLUMN attachment TEXT",
    "ALTER TABLE vacation_requests ADD COLUMN attachment_name TEXT",
    // v1.7.46 — jornada maxima legal: bloquear marcar entrada si ya se cubrio
    // el limite de horas del dia (configurable, ver config.max_daily_hours)
    "INSERT OR IGNORE INTO config (key,value) VALUES ('max_daily_hours','12')",
    // v1.7.46 — aviso de privacidad de datos biometricos (ley de registro electronico
    // de jornada laboral, DOF 16/12/2026, Decima): antes de usar reconocimiento facial
    // hay que informar al trabajador. Se registra cuando cada empleado lo acepta.
    "ALTER TABLE employees ADD COLUMN privacy_notice_accepted_at TEXT",
    // v1.7.47 — modo "agente local" para checadores fisicos cuya BD esta en una red
    // privada inalcanzable desde el servidor de D-CLOCK (ej. VPS vs LAN del cliente):
    // en vez de que D-CLOCK se conecte a su BD, un agente dentro de su red lee y empuja
    // los checadas por HTTPS. Las credenciales de su BD nunca se guardan aqui.
    "ALTER TABLE physical_clock_sources ADD COLUMN mode TEXT NOT NULL DEFAULT 'pull'",
    "ALTER TABLE physical_clock_sources ADD COLUMN agent_token TEXT",
  ];
  for (const sql of migrations) {
    try { db.exec(sql); } catch {}
  }

  // v1.7.0 — permitir inicio/fin de descanso ademas de entrada/salida. SQLite no deja
  // alterar un CHECK constraint existente, asi que hay que rehacer la tabla completa.
  const breakTypesApplied = db.prepare("SELECT value FROM config WHERE key='checkin_break_types_v1'").get();
  if (!breakTypesApplied) {
    db.exec(`
      CREATE TABLE check_ins_new (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        employee_id INTEGER NOT NULL REFERENCES employees(id),
        type        TEXT NOT NULL CHECK(type IN ('entrada','salida','inicio_descanso','fin_descanso')),
        timestamp   TEXT NOT NULL DEFAULT (datetime('now','localtime')),
        latitude    REAL,
        longitude   REAL,
        geofence_id INTEGER REFERENCES geofences(id),
        device_id   TEXT,
        on_time     INTEGER DEFAULT 1,
        photo       TEXT,
        face_verified INTEGER DEFAULT NULL,
        attendance_status TEXT DEFAULT NULL,
        detected_schedule_id INTEGER REFERENCES schedules(id) ON DELETE SET NULL,
        client_id   TEXT,
        offline     INTEGER DEFAULT 0,
        synced_at   TEXT
      );
      INSERT INTO check_ins_new (id,employee_id,type,timestamp,latitude,longitude,geofence_id,device_id,on_time,photo,face_verified,attendance_status,detected_schedule_id,client_id,offline,synced_at)
        SELECT id,employee_id,type,timestamp,latitude,longitude,geofence_id,device_id,on_time,photo,face_verified,attendance_status,detected_schedule_id,client_id,offline,synced_at FROM check_ins;
      DROP TABLE check_ins;
      ALTER TABLE check_ins_new RENAME TO check_ins;
      CREATE INDEX IF NOT EXISTS idx_ci_emp ON check_ins(employee_id);
      CREATE INDEX IF NOT EXISTS idx_ci_time ON check_ins(timestamp);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_checkins_client_id ON check_ins(client_id) WHERE client_id IS NOT NULL;
    `);
    db.prepare("INSERT OR REPLACE INTO config VALUES ('checkin_break_types_v1','applied')").run();
  }

  // One-time fix: add +1 hour to check_ins stored with wrong UTC-7 timezone
  const fixApplied = db.prepare("SELECT value FROM config WHERE key='timestamp_fix_v1'").get();
  if (!fixApplied) {
    const count = db.prepare("SELECT COUNT(*) AS n FROM check_ins").get().n;
    if (count > 0) {
      db.prepare("UPDATE check_ins SET timestamp = datetime(timestamp, '+1 hour')").run();
    }
    db.prepare("INSERT OR REPLACE INTO config VALUES ('timestamp_fix_v1','applied')").run();
  }

  // Create admin on first run
  let plain = db.prepare("SELECT value FROM config WHERE key='admin_password'").get()?.value;
  const isFirstRun = !plain;
  if (isFirstRun) {
    plain = rndPassword();
    const hash = bcrypt.hashSync(plain, 10);
    db.prepare("INSERT OR REPLACE INTO config VALUES ('admin_username','admin')").run();
    db.prepare("INSERT OR REPLACE INTO config VALUES ('admin_password_hash',?)").run(hash);
    db.prepare("INSERT OR REPLACE INTO config VALUES ('admin_password',?)").run(plain);
  }

  // Nomina password (separate from admin)
  let nominaPlain = db.prepare("SELECT value FROM config WHERE key='nomina_password'").get()?.value;
  if (!nominaPlain) {
    nominaPlain = rndPassword();
    const nominaHash = bcrypt.hashSync(nominaPlain, 10);
    db.prepare("INSERT OR REPLACE INTO config VALUES ('nomina_password_hash',?)").run(nominaHash);
    db.prepare("INSERT OR REPLACE INTO config VALUES ('nomina_password',?)").run(nominaPlain);
  }

  return { db, adminPassword: plain, isFirstRun, nominaPassword: nominaPlain };
}

function getDb()  { return db; }
function closeDb() { try { db?.close(); } catch {} }

function createSession(username = "admin") {
  const token   = crypto.randomBytes(32).toString("hex");
  const expires = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
  db.prepare("INSERT INTO sessions (token, expires_at, username) VALUES (?,?,?)").run(token, expires, username);
  return token;
}

function validateSession(token) {
  if (!token) return false;
  return !!db.prepare("SELECT 1 FROM sessions WHERE token=? AND expires_at>datetime('now')").get(token);
}

function getSessionUser(token) {
  if (!token) return null;
  return db.prepare("SELECT username FROM sessions WHERE token=? AND expires_at>datetime('now')").get(token)?.username || null;
}

function deleteSession(token) {
  db.prepare("DELETE FROM sessions WHERE token=?").run(token);
}

function getNominaPassword() { return db.prepare("SELECT value FROM config WHERE key='nomina_password'").get()?.value; }
function resetNominaPassword() {
  const plain = rndPassword();
  const hash = bcrypt.hashSync(plain, 10);
  db.prepare("INSERT OR REPLACE INTO config VALUES ('nomina_password_hash',?)").run(hash);
  db.prepare("INSERT OR REPLACE INTO config VALUES ('nomina_password',?)").run(plain);
  return plain;
}

// Genera una contraseña de admin nueva y cierra todas las sesiones activas (del panel
// web y de la nomina), para que nadie quede conectado con la credencial anterior.
function resetAdminPassword() {
  const plain = rndPassword();
  const hash = bcrypt.hashSync(plain, 10);
  db.prepare("INSERT OR REPLACE INTO config VALUES ('admin_password_hash',?)").run(hash);
  db.prepare("INSERT OR REPLACE INTO config VALUES ('admin_password',?)").run(plain);
  db.prepare("DELETE FROM sessions").run();
  db.prepare("DELETE FROM config WHERE key='nomina_session'").run();
  return plain;
}

module.exports = { init, getDb, closeDb, createSession, validateSession, deleteSession, getSessionUser, getNominaPassword, resetNominaPassword, resetAdminPassword };
