import {
  View, Text, StyleSheet, ScrollView, Alert, ActivityIndicator,
  TouchableOpacity, Image, Modal,
} from "react-native";
import { useState, useCallback } from "react";
import { useFocusEffect } from "expo-router";
import * as Location from "expo-location";
import * as ImagePicker from "expo-image-picker";
import {
  getSession, getCompanyInfo, saveCompanyInfo, EmployeeSession,
  cacheLastCheckinToday, getCachedLastCheckinToday,
} from "@/lib/storage";
import { fetchTodayCheckins, registerCheckin, fetchInfo, fetchPrivacyNotice, acceptPrivacyNotice, Checkin, CheckinType } from "@/lib/api";
import { enqueueCheckin, flushQueue, getQueueCount, makeClientId } from "@/lib/offlineQueue";

// Que boton(es) ofrecer segun la ultima checada del dia. Con 4 tipos ya no se puede
// adivinar solo (desde "entrada" hay dos acciones validas: salida o iniciar descanso),
// por eso el empleado elige entre 1-2 botones en vez del boton unico de antes.
const ACTION_LABELS: Record<CheckinType, { title: string; sub: string; log: string; color: string }> = {
  in:          { title: "ENTRADA",  sub: "Toca para tomar foto y fichar", log: "ENTRADA",         color: "#1a1a1a" },
  out:         { title: "SALIDA",   sub: "Toca para tomar foto y fichar", log: "SALIDA",           color: "#1a1a1a" },
  break_start: { title: "DESCANSO", sub: "Inicia tu descanso",            log: "INICIO DE DESCANSO", color: "#b45309" },
  break_end:   { title: "REGRESO",  sub: "Termina tu descanso",           log: "FIN DE DESCANSO",  color: "#1a1a1a" },
};
function nextActions(lastType: CheckinType | null): CheckinType[] {
  switch (lastType) {
    case null:         return ["in"];
    case "in":          return ["break_start", "out"];
    case "break_start": return ["break_end"];
    case "break_end":   return ["break_start", "out"];
    case "out":         return ["in"];
    default:            return ["in"];
  }
}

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

async function getLocationFast(): Promise<{ latitude: number; longitude: number; accuracy: number | null }> {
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
  const [offlineLastType, setOfflineLastType] = useState<CheckinType | null>(null);
  const [now, setNow] = useState(new Date());
  const [companyName, setCompanyName] = useState("D-CLOCK");
  const [companyLogo, setCompanyLogo] = useState<string | null>(null);
  const [pendingCount, setPendingCount] = useState(0);
  const [privacyNoticeText, setPrivacyNoticeText] = useState<string | null>(null);

  // Aviso de privacidad de datos biometricos — requerido por ley (DOF 16/12/2026,
  // Decima) antes de usar reconocimiento facial. No bloquea la checada (ya se
  // registro); solo se muestra una vez, en cuanto el servidor avisa que falta aceptar.
  async function showPrivacyNoticeIfPending() {
    try {
      const { text } = await fetchPrivacyNotice();
      setPrivacyNoticeText(text);
    } catch {}
  }
  async function handleAcceptPrivacyNotice() {
    setPrivacyNoticeText(null);
    if (session) { try { await acceptPrivacyNotice(session.id); } catch {} }
  }

  async function syncPending() {
    const { synced, dropped } = await flushQueue();
    setPendingCount(await getQueueCount());
    if (synced > 0 || dropped > 0) await loadData();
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
        if (rows.length > 0) await cacheLastCheckinToday(rows[rows.length - 1].type);
        setOfflineLastType(null); // datos frescos del servidor mandan sobre lo guardado local
      }
    } catch {
      // Sin conexion al abrir la app: NO bloqueamos el checador (eso es justo lo que
      // impedia checar sin datos). Usamos el ultimo estado guardado en el celular para
      // seguir ofreciendo los botones correctos, y avisamos con un aviso chico, no bloqueante.
      setFetchError(true);
      setCheckins([]);
      setOfflineLastType((await getCachedLastCheckinToday()) as CheckinType | null);
    }
    finally { setRefreshing(false); }
  }

  const lastType: CheckinType | null = checkins.length > 0 ? checkins[checkins.length - 1].type : offlineLastType;
  const actions = nextActions(lastType);

  async function handleCheckin(type: CheckinType) {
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
    let accuracy: number | null = null;

    // ── Obtener ubicación ────────────────────────────
    try {
      const coords = await getLocationFast();
      lat = coords.latitude;
      lng = coords.longitude;
      accuracy = coords.accuracy ?? null;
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
    // Un solo client_id por intento, reusado si hace falta reintentar (offline o
    // timeout del lado del cliente): el servidor es idempotente por client_id, asi
    // que un timeout que en realidad SI llego a registrarse del otro lado no se
    // duplica cuando el usuario reintenta o cuando se encola para subir despues.
    const client_id = makeClientId(session.id, type);
    try {
      const b64 = result.assets[0].base64;
      const photo = b64 ? `data:image/jpeg;base64,${b64}` : null;

      let res;
      try {
        res = await registerCheckin(session.id, type, lat, lng, photo, client_id, undefined, accuracy);
      } catch (netErr: any) {
        if (!isConnectivityError(netErr)) throw netErr;
        // Sin conexion: se guarda localmente con la hora de ahora y se sube sola despues.
        // Tambien actualizamos el estado local YA (sin esperar al servidor) para que el
        // checador siga ofreciendo los botones correctos aunque sigan sin señal despues.
        await enqueueCheckin({ employee_id: session.id, type, lat, lng, photo, client_timestamp, client_id });
        await cacheLastCheckinToday(type);
        setOfflineLastType(type);
        setCheckins(prev => [...prev, {
          id: -Date.now(), employee_id: session.id, type, timestamp: client_timestamp,
          latitude: lat, longitude: lng, photo, geofence_name: null, face_verified: null,
        }]);
        setPendingCount(await getQueueCount());
        const horaLocal = new Date(client_timestamp).toLocaleTimeString("es-MX", { hour: "2-digit", minute: "2-digit", hour12: true });
        Alert.alert(
          "Guardado sin conexion",
          `Tu ${ACTION_LABELS[type].log.toLowerCase()} de las ${horaLocal} se guardo en el celular y se subira sola en cuanto haya señal.`
        );
        return;
      }

      await loadData();
      const geoMsg = res.geofence_name
        ? `Ubicación: ${res.geofence_name}`
        : "Ubicación fuera de geocercas registradas";
      Alert.alert(`${ACTION_LABELS[type].log} registrada`, geoMsg);
      if (res.privacy_notice_pending) await showPrivacyNoticeIfPending();
    } catch (e: any) {
      const code = e?.message;
      if (code === "timeout_servidor") {
        Alert.alert("Sin respuesta del servidor", "La conexion tardo demasiado. Verifica tu red e intenta de nuevo.");
      } else if (code === "location_required") {
        Alert.alert("Ubicación requerida", "Activa la ubicación en Configuración para poder registrar tu asistencia.");
      } else if (code === "fuera_de_geocerca") {
        Alert.alert("Fuera de tu zona de trabajo", "Tu horario requiere que estés dentro de la zona de trabajo para poder registrar tu asistencia.");
      } else if (code === "limite_horas_alcanzado") {
        Alert.alert("Jornada máxima alcanzada", "Ya alcanzaste el límite de horas permitidas por hoy. No se puede registrar otra entrada.");
      } else if (code === "no_face_detected") {
        Alert.alert("Rostro no detectado", "No se detectó ningún rostro en la foto.\n\nAsegúrate de que tu cara esté visible y bien iluminada frente a la cámara.");
      } else if (code === "face_mismatch") {
        Alert.alert("Verificación fallida", "No se pudo verificar tu identidad.\n\nMira directo a la cámara con buena iluminación e inténtalo de nuevo.");
      } else if (code === "photo_required") {
        Alert.alert("Foto requerida", "Se requiere foto para verificar tu identidad.");
      } else if (code === "estado_desactualizado") {
        // El servidor ya tiene una checada mas reciente que la pantalla no reflejaba
        // (otro dispositivo, u otra checada que si llego). Refrescamos para mostrar
        // los botones correctos en vez de dejar que el empleado reintente a ciegas.
        await loadData();
        Alert.alert("Actualizado", "Tu checada mas reciente ya estaba registrada. Revisa el boton y vuelve a intentar.");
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

  const statusMeta =
    lastType === "break_start" ? { label: "EN DESCANSO", color: "#d97706" } :
    (lastType === "in" || lastType === "break_end") ? { label: "DENTRO DEL TURNO", color: "#22c55e" } :
    lastType === "out" ? { label: "TURNO CERRADO", color: "#555" } :
    { label: "SIN REGISTRO", color: "#555" };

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
        <View style={[styles.statusDot, { backgroundColor: statusMeta.color }]} />
        <Text style={styles.statusText}>{statusMeta.label}</Text>
      </View>

      {fetchError && (
        <View style={styles.offlineBanner}>
          <Text style={styles.offlineBannerText}>Sin conexión — puedes checar igual, se guarda en el celular</Text>
          <TouchableOpacity onPress={loadData}><Text style={styles.offlineBannerRetry}>Reintentar</Text></TouchableOpacity>
        </View>
      )}

      {pendingCount > 0 && (
        <View style={styles.pendingBanner}>
          <ActivityIndicator size="small" color="#92640a" />
          <Text style={styles.pendingText}>
            {pendingCount === 1 ? "1 registro guardado localmente" : `${pendingCount} registros guardados localmente`} — se subira{pendingCount === 1 ? "" : "n"} solo{pendingCount === 1 ? "" : "s"} al recuperar señal
          </Text>
        </View>
      )}

      {/* Action button(s) — 1 si la accion es obvia, 2 si hay que elegir (ej. salida o descanso) */}
      <View style={actions.length > 1 ? styles.actionRow : undefined}>
        {actions.map(a => (
          <TouchableOpacity
            key={a}
            style={[
              actions.length > 1 ? styles.actionBtnHalf : styles.actionBtn,
              { backgroundColor: ACTION_LABELS[a].color },
              (loading || refreshing) && styles.actionBtnDisabled,
            ]}
            onPress={() => handleCheckin(a)}
            activeOpacity={0.88}
            disabled={loading || refreshing}
          >
            {loading || refreshing ? (
              <ActivityIndicator color="#fff" size="large" />
            ) : (
              <>
                <Text style={styles.actionLabel}>{ACTION_LABELS[a].title}</Text>
                <Text style={styles.actionSub}>{ACTION_LABELS[a].sub}</Text>
              </>
            )}
          </TouchableOpacity>
        ))}
      </View>

      {/* Today's log */}
      <View style={styles.logSection}>
        <Text style={styles.logTitle}>REGISTROS HOY</Text>
        {checkins.length === 0 ? (
          <Text style={styles.emptyText}>Sin registros aún</Text>
        ) : (
          [...checkins].reverse().map((c) => (
            <View key={c.id} style={styles.logRow}>
              <View style={styles.logLeft}>
                <View style={[styles.logDot, { backgroundColor: c.type === "out" ? "#8a8a8a" : c.type === "break_start" ? "#d97706" : "#22c55e" }]} />
                <Text style={styles.logType}>{ACTION_LABELS[c.type]?.log ?? c.type}</Text>
              </View>
              <Text style={styles.logTime}>{fmtTime(c.timestamp)}</Text>
            </View>
          ))
        )}
      </View>

      <Modal visible={!!privacyNoticeText} transparent animationType="fade" onRequestClose={() => {}}>
        <View style={styles.privacyOverlay}>
          <View style={styles.privacyBox}>
            <Text style={styles.privacyTitle}>Aviso de privacidad</Text>
            <ScrollView style={styles.privacyScroll}>
              <Text style={styles.privacyText}>{privacyNoticeText}</Text>
            </ScrollView>
            <TouchableOpacity style={styles.privacyBtn} onPress={handleAcceptPrivacyNotice}>
              <Text style={styles.privacyBtnText}>Entendido, acepto</Text>
            </TouchableOpacity>
          </View>
        </View>
      </Modal>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: "#F5F1EB" },

  privacyOverlay: { flex: 1, backgroundColor: "rgba(0,0,0,0.6)", justifyContent: "center", alignItems: "center", padding: 24 },
  privacyBox: { backgroundColor: "#fff", borderRadius: 16, padding: 20, width: "100%", maxWidth: 420, maxHeight: "80%" },
  privacyTitle: { fontSize: 16, fontWeight: "800", color: "#1a1a1a", marginBottom: 10 },
  privacyScroll: { maxHeight: 280, marginBottom: 16 },
  privacyText: { fontSize: 13, lineHeight: 19, color: "#444" },
  privacyBtn: { backgroundColor: "#2563EB", borderRadius: 10, paddingVertical: 14, alignItems: "center" },
  privacyBtnText: { color: "#fff", fontSize: 14, fontWeight: "800" },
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

  offlineBanner: {
    flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8,
    backgroundColor: "#fef2f2", borderRadius: 10, padding: 12, marginTop: -16, marginBottom: 16,
  },
  offlineBannerText: { flex: 1, fontSize: 12, color: "#991b1b", fontWeight: "600", lineHeight: 16 },
  offlineBannerRetry: { fontSize: 12, color: "#991b1b", fontWeight: "900", textDecorationLine: "underline" },

  pendingBanner: {
    flexDirection: "row", alignItems: "center", gap: 8,
    backgroundColor: "#fdf3dd", borderRadius: 10, padding: 12, marginTop: -16, marginBottom: 24,
  },
  pendingText: { flex: 1, fontSize: 12, color: "#92640a", fontWeight: "600", lineHeight: 16 },

  actionRow: { flexDirection: "row", gap: 12, marginBottom: 40 },
  actionBtn: {
    backgroundColor: "#1a1a1a",
    borderRadius: 12,
    paddingVertical: 36,
    alignItems: "center",
    marginBottom: 40,
  },
  actionBtnHalf: {
    flex: 1,
    borderRadius: 12,
    paddingVertical: 28,
    alignItems: "center",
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
  logType: { fontSize: 12, fontWeight: "700", color: "#1a1a1a", letterSpacing: 1 },
  logTime: { fontSize: 14, color: "#555", fontVariant: ["tabular-nums"] },
});
