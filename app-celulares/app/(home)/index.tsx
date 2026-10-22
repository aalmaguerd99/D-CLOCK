import {
  View, Text, StyleSheet, ScrollView, Alert, ActivityIndicator,
  TouchableOpacity, Image,
} from "react-native";
import { useState, useCallback } from "react";
import { useFocusEffect } from "expo-router";
import * as Location from "expo-location";
import * as ImagePicker from "expo-image-picker";
import { getSession, getCompanyInfo, saveCompanyInfo, EmployeeSession } from "@/lib/storage";
import { fetchTodayCheckins, registerCheckin, fetchInfo, Checkin } from "@/lib/api";
import { enqueueCheckin, flushQueue, getQueueCount } from "@/lib/offlineQueue";

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("timeout")), ms);
    promise.then(v => { clearTimeout(t); resolve(v); }, e => { clearTimeout(t); reject(e); });
  });
}

// Sin servidor configurado no hay a donde sincronizar despues: eso no es un problema
// de red pasajero, hay que avisarle al empleado de una vez en vez de guardarlo en la cola.
function isConnectivityError(e: any): boolean {
  const msg = e?.message || "";
  if (msg === "NO_SERVER") return false;
  return msg === "timeout_servidor" || e?.name === "TypeError" || /network/i.test(msg);
}

async function getLocationFast(): Promise<{ latitude: number; longitude: number }> {
  // GPS puro (Accuracy.High) es lento o falla dentro de edificios/oficinas.
  // Balanced usa WiFi/red celular ademas de GPS: mucho mas rapido y confiable en interiores.
  try {
    const loc = await withTimeout(
      Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.Balanced }),
      8000
    );
    return loc.coords;
  } catch {
    // Ultimo recurso: usar ubicacion en cache si es reciente (evita bloquear al empleado)
    const last = await Location.getLastKnownPositionAsync({ maxAge: 5 * 60 * 1000 });
    if (last) return last.coords;
    throw new Error("location_failed");
  }
}

export default function CheckinScreen() {
  const [session, setSession] = useState<EmployeeSession | null>(null);
  const [checkins, setCheckins] = useState<Checkin[]>([]);
  const [loading, setLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(true);
  const [fetchError, setFetchError] = useState(false);
  const [now, setNow] = useState(new Date());
  const [companyName, setCompanyName] = useState("D-CLOCK");
  const [companyLogo, setCompanyLogo] = useState<string | null>(null);
  const [pendingCount, setPendingCount] = useState(0);

  async function syncPending() {
    const { synced } = await flushQueue();
    setPendingCount(await getQueueCount());
    if (synced > 0) await loadData();
  }

  useFocusEffect(
    useCallback(() => {
      loadData();
      syncPending();
      const t = setInterval(() => {
        setNow(new Date());
        syncPending();
      }, 30000);
      return () => clearInterval(t);
    }, [])
  );

  async function loadData() {
    setRefreshing(true);
    setFetchError(false);
    try {
      const [s, cached] = await Promise.all([getSession(), getCompanyInfo()]);
      setSession(s);
      setCompanyName(cached.company_name);
      setCompanyLogo(cached.logo);
      fetchInfo().then(fresh => {
        setCompanyName(fresh.company_name);
        setCompanyLogo(fresh.logo);
        saveCompanyInfo(fresh).catch(() => null);
      }).catch(() => null);
      if (s) {
        const rows = await fetchTodayCheckins(s.id);
        setCheckins(rows);
      }
    } catch {
      setFetchError(true);
    }
    finally { setRefreshing(false); }
  }

  const lastType = checkins.length > 0 ? checkins[checkins.length - 1].type : null;
  const nextType: "in" | "out" = lastType === "in" ? "out" : "in";

  async function handleCheckin() {
    if (!session) return;

    // ── Verificar permiso de cámara ──────────────────
    const { status: camStatus } = await ImagePicker.requestCameraPermissionsAsync();
    if (camStatus !== "granted") {
      Alert.alert(
        "Cámara desactivada",
        "D-CLOCK necesita acceso a la cámara para tomar la foto de verificación.\n\nVe a Configuración › Aplicaciones › D-CLOCK › Permisos y activa la Cámara.",
        [{ text: "Entendido" }]
      );
      return;
    }

    // ── Verificar permiso de ubicación ───────────────
    const { status: locStatus } = await Location.requestForegroundPermissionsAsync();
    if (locStatus !== "granted") {
      Alert.alert(
        "Ubicación desactivada",
        "D-CLOCK necesita tu ubicación para confirmar que estás en el área de trabajo.\n\nVe a Configuración › Aplicaciones › D-CLOCK › Permisos y activa la Ubicación.",
        [{ text: "Entendido" }]
      );
      return;
    }

    // ── Tomar foto ───────────────────────────────────
    const result = await ImagePicker.launchCameraAsync({
      cameraType: ImagePicker.CameraType.front,
      quality: 0.5,
      base64: true,
      exif: false,
      allowsEditing: false,
    });

    if (result.canceled) return;

    setLoading(true);
    let lat: number | null = null;
    let lng: number | null = null;

    // ── Obtener ubicación ────────────────────────────
    try {
      const coords = await getLocationFast();
      lat = coords.latitude;
      lng = coords.longitude;
    } catch {
      Alert.alert(
        "Error de ubicación",
        "No se pudo obtener tu ubicación. Verifica que el GPS esté activado, acercate a una ventana e inténtalo de nuevo.",
        [{ text: "Entendido" }]
      );
      setLoading(false);
      return;
    }

    // ── Registrar check-in ───────────────────────────
    const client_timestamp = new Date().toISOString();
    try {
      const b64 = result.assets[0].base64;
      const photo = b64 ? `data:image/jpeg;base64,${b64}` : null;

      let res;
      try {
        res = await registerCheckin(session.id, nextType, lat, lng, photo);
      } catch (netErr: any) {
        if (!isConnectivityError(netErr)) throw netErr;
        // Sin conexion: se guarda localmente con la hora de ahora y se sube solo despues
        await enqueueCheckin({ employee_id: session.id, type: nextType, lat, lng, photo, client_timestamp });
        setPendingCount(await getQueueCount());
        const horaLocal = new Date(client_timestamp).toLocaleTimeString("es-MX", { hour: "2-digit", minute: "2-digit", hour12: true });
        Alert.alert(
          "Guardado sin conexion",
          `Tu ${nextType === "in" ? "entrada" : "salida"} de las ${horaLocal} se guardo en el celular y se subira sola en cuanto haya señal.`
        );
        return;
      }

      await loadData();
      const geoMsg = res.geofence_name
        ? `Ubicación: ${res.geofence_name}`
        : "Ubicación fuera de geocercas registradas";
      Alert.alert(nextType === "in" ? "Entrada registrada" : "Salida registrada", geoMsg);
    } catch (e: any) {
      const code = e?.message;
      if (code === "timeout_servidor") {
        Alert.alert("Sin respuesta del servidor", "La conexion tardo demasiado. Verifica tu red e intenta de nuevo.");
      } else if (code === "location_required") {
        Alert.alert("Ubicación requerida", "Activa la ubicación en Configuración para poder registrar tu asistencia.");
      } else if (code === "no_face_detected") {
        Alert.alert("Rostro no detectado", "No se detectó ningún rostro en la foto.\n\nAsegúrate de que tu cara esté visible y bien iluminada frente a la cámara.");
      } else if (code === "face_mismatch") {
        Alert.alert("Verificación fallida", "No se pudo verificar tu identidad.\n\nMira directo a la cámara con buena iluminación e inténtalo de nuevo.");
      } else if (code === "photo_required") {
        Alert.alert("Foto requerida", "Se requiere foto para verificar tu identidad.");
      } else {
        Alert.alert("Error al registrar", code ?? "Error desconocido");
      }
    } finally {
      setLoading(false);
    }
  }

  const timeStr = now.toLocaleTimeString("es-MX", { hour: "2-digit", minute: "2-digit", hour12: true });
  const dateStr = now.toLocaleDateString("es-MX", { weekday: "long", day: "numeric", month: "long" });

  function fmtTime(ts: string) {
    return new Date(ts).toLocaleTimeString("es-MX", { hour: "2-digit", minute: "2-digit", hour12: true });
  }

  if (refreshing && !session) {
    return <View style={styles.center}><ActivityIndicator size="large" color="#1a1a1a" /></View>;
  }

  const isIn = nextType === "in";

  return (
    <ScrollView style={styles.container} contentContainerStyle={styles.content}>

      {/* Company mini-header */}
      <View style={styles.companyRow}>
        <Image
          source={companyLogo ? { uri: companyLogo } : require("@/assets/icon.png")}
          style={styles.companyLogo}
          resizeMode="contain"
        />
        <Text style={styles.companyName}>{companyName}</Text>
      </View>

      {/* Clock header */}
      <View style={styles.clockBlock}>
        <Text style={styles.clock}>{timeStr}</Text>
        <Text style={styles.dateLabel}>{dateStr}</Text>
      </View>

      {/* Employee */}
      <View style={styles.empBlock}>
        <Text style={styles.empName}>{session?.name ?? "—"}{session?.last_name ? ` ${session.last_name}` : ""}</Text>
        <Text style={styles.empSub}>
          {session?.employee_number ?? ""}
          {session?.job_title_name ? `  ·  ${session.job_title_name}` : ""}
        </Text>
      </View>

      {/* Status */}
      <View style={styles.statusRow}>
        <View style={[styles.statusDot, { backgroundColor: lastType === "in" ? "#22c55e" : "#555" }]} />
        <Text style={styles.statusText}>
          {lastType === "in" ? "DENTRO DEL TURNO" : lastType === "out" ? "TURNO CERRADO" : "SIN REGISTRO"}
        </Text>
      </View>

      {pendingCount > 0 && (
        <View style={styles.pendingBanner}>
          <ActivityIndicator size="small" color="#92640a" />
          <Text style={styles.pendingText}>
            {pendingCount === 1 ? "1 registro guardado localmente" : `${pendingCount} registros guardados localmente`} — se subira{pendingCount === 1 ? "" : "n"} solo{pendingCount === 1 ? "" : "s"} al recuperar señal
          </Text>
        </View>
      )}

      {/* Action button */}
      {fetchError ? (
        <TouchableOpacity style={[styles.actionBtn, styles.actionBtnDisabled]} onPress={loadData} activeOpacity={0.88}>
          <Text style={styles.actionLabel}>Sin conexion al servidor</Text>
          <Text style={styles.actionSub}>Toca para reintentar</Text>
        </TouchableOpacity>
      ) : (
        <TouchableOpacity
          style={[styles.actionBtn, (loading || refreshing) && styles.actionBtnDisabled]}
          onPress={handleCheckin}
          activeOpacity={0.88}
          disabled={loading || refreshing}
        >
          {loading || refreshing ? (
            <ActivityIndicator color="#fff" size="large" />
          ) : (
            <>
              <Text style={styles.actionLabel}>{isIn ? "REGISTRAR ENTRADA" : "REGISTRAR SALIDA"}</Text>
              <Text style={styles.actionSub}>Toca para tomar foto y fichar</Text>
            </>
          )}
        </TouchableOpacity>
      )}

      {/* Today's log */}
      <View style={styles.logSection}>
        <Text style={styles.logTitle}>REGISTROS HOY</Text>
        {checkins.length === 0 ? (
          <Text style={styles.emptyText}>Sin registros aún</Text>
        ) : (
          [...checkins].reverse().map((c) => (
            <View key={c.id} style={styles.logRow}>
              <View style={styles.logLeft}>
                <View style={[styles.logDot, c.type === "in" ? styles.dotIn : styles.dotOut]} />
                <Text style={styles.logType}>{c.type === "in" ? "ENTRADA" : "SALIDA"}</Text>
              </View>
              <Text style={styles.logTime}>{fmtTime(c.timestamp)}</Text>
            </View>
          ))
        )}
      </View>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: "#F5F1EB" },
  content: { paddingHorizontal: 24, paddingTop: 56, paddingBottom: 32 },
  center: { flex: 1, justifyContent: "center", alignItems: "center", backgroundColor: "#F5F1EB" },

  companyRow: {
    flexDirection: "row", alignItems: "center", gap: 8, marginBottom: 24,
  },
  companyLogo: { width: 28, height: 28, borderRadius: 7 },
  companyName: { fontSize: 12, fontWeight: "700", color: "#aaa", letterSpacing: 1.5 },

  clockBlock: { marginBottom: 28 },
  clock: { fontSize: 48, fontWeight: "900", color: "#1a1a1a", letterSpacing: -1 },
  dateLabel: { fontSize: 13, color: "#888", marginTop: 2, textTransform: "capitalize" },

  empBlock: { marginBottom: 16 },
  empName: { fontSize: 22, fontWeight: "800", color: "#1a1a1a", letterSpacing: 0.3 },
  empSub: { fontSize: 12, color: "#888", marginTop: 3, letterSpacing: 0.5 },

  statusRow: { flexDirection: "row", alignItems: "center", marginBottom: 32 },
  statusDot: { width: 7, height: 7, borderRadius: 4, marginRight: 8 },
  statusText: { fontSize: 11, fontWeight: "700", color: "#555", letterSpacing: 1.5 },

  pendingBanner: {
    flexDirection: "row", alignItems: "center", gap: 8,
    backgroundColor: "#fdf3dd", borderRadius: 10, padding: 12, marginTop: -16, marginBottom: 24,
  },
  pendingText: { flex: 1, fontSize: 12, color: "#92640a", fontWeight: "600", lineHeight: 16 },

  actionBtn: {
    backgroundColor: "#1a1a1a",
    borderRadius: 12,
    paddingVertical: 36,
    alignItems: "center",
    marginBottom: 40,
  },
  actionBtnDisabled: { opacity: 0.5 },
  actionLabel: { fontSize: 16, fontWeight: "900", color: "#fff", letterSpacing: 2 },
  actionSub: { fontSize: 11, color: "rgba(255,255,255,0.5)", marginTop: 6, letterSpacing: 0.5 },

  logSection: {},
  logTitle: { fontSize: 10, fontWeight: "700", color: "#aaa", letterSpacing: 2, marginBottom: 12 },
  emptyText: { fontSize: 13, color: "#bbb" },
  logRow: {
    flexDirection: "row", alignItems: "center", justifyContent: "space-between",
    paddingVertical: 14, borderBottomWidth: 1, borderBottomColor: "#e8e4de",
  },
  logLeft: { flexDirection: "row", alignItems: "center", gap: 10 },
  logDot: { width: 8, height: 8, borderRadius: 4 },
  dotIn: { backgroundColor: "#22c55e" },
  dotOut: { backgroundColor: "#ef4444" },
  logType: { fontSize: 12, fontWeight: "700", color: "#1a1a1a", letterSpacing: 1 },
  logTime: { fontSize: 14, color: "#555", fontVariant: ["tabular-nums"] },
});
