import { NextRequest, NextResponse } from "next/server";
import pool from "@/lib/db";

// Recibe eventos de auditoría (borrados/ediciones) que la app de escritorio
// reporta desde cada cliente. Es solo-escritura desde aquí: no hay GET ni
// DELETE en esta ruta — la auditoría se consulta únicamente desde el panel
// de licencias (servidor interno de D99-TECH), nunca desde el equipo del
// cliente, para que el registro no pueda ser alterado por quien lo generó.
export async function POST(req: NextRequest) {
  try {
    const licenseKey = req.headers.get("x-license-key");
    if (!licenseKey) {
      return NextResponse.json({ error: "license_key requerida" }, { status: 401 });
    }

    const body = await req.json();
    const events = Array.isArray(body?.events) ? body.events : [body];
    if (!events.length) {
      return NextResponse.json({ error: "events requerido" }, { status: 400 });
    }

    const key = licenseKey.trim().toUpperCase();
    const client = await pool.connect();
    try {
      const { rows } = await client.query(
        `SELECT l.status, l.company_id FROM licenses l WHERE l.license_key = $1`,
        [key]
      );
      if (!rows.length) {
        return NextResponse.json({ error: "Licencia no encontrada" }, { status: 404 });
      }
      if (rows[0].status !== "active") {
        return NextResponse.json({ error: "Licencia no activa" }, { status: 403 });
      }
      const companyId = rows[0].company_id;

      let inserted = 0;
      for (const ev of events) {
        const { entity_type, entity_id, action, snapshot, performed_by, performed_at } = ev || {};
        if (!entity_type || !entity_id || !action) continue;
        await client.query(
          `INSERT INTO audit_log (company_id, entity_type, entity_id, action, snapshot, performed_by, performed_at)
           VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7)`,
          [
            companyId, String(entity_type), Number(entity_id), String(action),
            JSON.stringify(snapshot ?? {}), performed_by ? String(performed_by) : null,
            performed_at || null,
          ]
        );
        inserted++;
      }

      return NextResponse.json({ ok: true, inserted });
    } finally {
      client.release();
    }
  } catch (err) {
    console.error("[audit/ingest]", err);
    return NextResponse.json({ error: "Error interno del servidor" }, { status: 500 });
  }
}
