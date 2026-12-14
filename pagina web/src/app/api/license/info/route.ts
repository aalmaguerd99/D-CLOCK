import { NextRequest, NextResponse } from "next/server";
import pool from "@/lib/db";

// Lectura de solo consulta (sin activar ni tocar machine_id) para que la app de
// escritorio pueda refrescar periódicamente datos de la licencia — como
// razón social o nombre comercial — que el panel de licencias puede editar
// en cualquier momento después de la activación inicial.
export async function GET(req: NextRequest) {
  try {
    const licenseKey = req.headers.get("x-license-key");
    if (!licenseKey) {
      return NextResponse.json({ error: "license_key requerida" }, { status: 401 });
    }

    const key = licenseKey.trim().toUpperCase();
    const { rows } = await pool.query(
      `SELECT l.status, l.tier, l.max_employees, l.expires_at,
              c.name AS company_name, c.razon_social
       FROM licenses l
       JOIN companies c ON c.id = l.company_id
       WHERE l.license_key = $1`,
      [key]
    );

    if (!rows.length) {
      return NextResponse.json({ error: "Licencia no encontrada" }, { status: 404 });
    }

    const lic = rows[0];
    return NextResponse.json({
      status: lic.status,
      tier: lic.tier,
      max_employees: lic.max_employees,
      expires_at: lic.expires_at,
      company_name: lic.company_name,
      razon_social: lic.razon_social,
    });
  } catch (err) {
    console.error("[license/info]", err);
    return NextResponse.json({ error: "Error interno del servidor" }, { status: 500 });
  }
}
