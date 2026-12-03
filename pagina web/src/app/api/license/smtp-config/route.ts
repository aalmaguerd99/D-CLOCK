import { NextRequest, NextResponse } from "next/server";
import pool from "@/lib/db";

export async function GET(req: NextRequest) {
  try {
    const licenseKey = req.headers.get("x-license-key");
    if (!licenseKey) {
      return NextResponse.json({ error: "license_key requerida" }, { status: 401 });
    }

    const key = licenseKey.trim().toUpperCase();
    const { rows } = await pool.query(
      `SELECT status FROM licenses WHERE license_key = $1`,
      [key]
    );
    if (!rows.length) {
      return NextResponse.json({ error: "Licencia no encontrada" }, { status: 404 });
    }
    if (rows[0].status !== "active") {
      return NextResponse.json({ error: "Licencia no activa" }, { status: 403 });
    }

    const host = process.env.REPORTS_SMTP_HOST;
    const user = process.env.REPORTS_SMTP_USER;
    const pass = process.env.REPORTS_SMTP_PASS;
    const fromEmail = process.env.REPORTS_SMTP_FROM_EMAIL;
    if (!host || !user || !pass || !fromEmail) {
      return NextResponse.json({ error: "SMTP no configurado en el servidor" }, { status: 503 });
    }

    return NextResponse.json({
      host,
      port: process.env.REPORTS_SMTP_PORT || "587",
      secure: process.env.REPORTS_SMTP_SECURE === "1",
      user,
      pass,
      from_name: process.env.REPORTS_SMTP_FROM_NAME || "D-CLOCK Reportes",
      from_email: fromEmail,
    });
  } catch (err) {
    console.error("[license/smtp-config]", err);
    return NextResponse.json({ error: "Error interno del servidor" }, { status: 500 });
  }
}
