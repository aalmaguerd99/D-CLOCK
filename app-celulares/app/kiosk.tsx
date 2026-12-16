import {
  View, Text, StyleSheet, TouchableOpacity, Modal, TextInput,
  Alert, ActivityIndicator, Platform, ScrollView,
} from "react-native";
import { useEffect, useRef, useState, useCallback } from "react";
import { useRouter } from "expo-router";
import { CameraView, useCameraPermissions } from "expo-camera";
import { useKeepAwake } from "expo-keep-awake";
import * as Location from "expo-location";
import { kioskScan, kioskConfirm, authEmployee, acceptPrivacyNotice, KioskScanResult, CheckinType } from "@/lib/api";
import { getServerUrl, getKioskDeviceName, setKioskDeviceName, setKioskMode } from "@/lib/storage";

const SCAN_INTERVAL_MS = 2500;
const SUCCESS_DISPLAY_MS = 4500;
const BLOCKED_DISPLAY_MS = 5000;
const CHOICE_TIMEOUT_MS = 20000;
const EXIT_TAPS_NEEDED = 5;
const EXIT_TAP_WINDOW_MS = 3000;
const LOCATION_REFRESH_MS = 2 * 60 * 1000;

// Con 4 tipos de checada ya no se puede adivinar solo (desde "entrada" hay dos
// acciones validas: salida o iniciar descanso), asi que cuando el backend manda
// needs_choice el kiosko le pregunta al empleado en vez de registrar directo.
const TYPE_LABEL: Record<CheckinType, string> = {
  in: "ENTRADA", out: "SALIDA", break_start: "INICIO DE DESCANSO", break_end: "FIN DE DESCANSO",
};

export default function KioskScreen() {
  useKeepAwake();
  const router = useRouter();
  const [permission, requestPermission] = useCameraPermissions();
  const camRef = useRef<CameraView>(null);
  const [cameraReady, setCameraReady] = useState(false);

  const [deviceName, setDeviceNameState] = useState<string | null | undefined>(undefined);
  const [nameDraft, setNameDraft] = useState("");

  // Activar el Modo Checador Fisico tambien requiere un admin — si no, cualquiera
  // con la app podria convertir su celular en un checador fisico sin autorizacion.
  const [activatorAuthed, setActivatorAuthed] = useState(false);
  const [activatorEmpNumber, setActivatorEmpNumber] = useState("");
  const [activatorPin, setActivatorPin] = useState("");
  const [activatorLoading, setActivatorLoading] = useState(false);
  const [activatorError, setActivatorError] = useState<string | null>(null);

  const [now, setNow] = useState(new Date());
  const [status, setStatus] = useState<"scanning" | "busy" | "choice" | "result" | "blocked" | "privacy">("scanning");
  const [result, setResult] = useState<KioskScanResult | null>(null);
  const [blockedMsg, setBlockedMsg] = useState<string | null>(null);
  const [pendingPhoto, setPendingPhoto] = useState<string | null>(null);
  const busyRef = useRef(false);
  const choiceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const coordsRef = useRef<{ lat: number | null; lng: number | null; accuracy: number | null }>({
    lat: null, lng: null, accuracy: null,
  });

  const [exitModal, setExitModal] = useState(false);
  const [exitEmpNumber, setExitEmpNumber] = useState("");
  const [exitPin, setExitPin] = useState("");
  const [exitLoading, setExitLoading] = useState(false);
  const tapCountRef = useRef(0);
  const tapTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    (async () => {
      const url = await getServerUrl();
      if (!url) { router.replace("/setup"); return; }
      const name = await getKioskDeviceName();
      setDeviceNameState(name);
    })();
  }, []);

  useEffect(() => {
    const t = setInterval(() => setNow(new Date()), 1000);
    return () => clearInterval(t);
  }, []);

  // El checador fisico tambien debe respetar la geocerca del horario: sin esto, un
  // celular puesto en modo kiosko podria "casarse" con el checador y dejar checar
  // desde cualquier lado. Se captura la ubicacion aqui (no en cada escaneo, para no
  // hacer lenta la camara) y se manda con cada checada.
  useEffect(() => {
    if (!deviceName) return;
    let cancelled = false;
    async function refreshLocation() {
      try {
        const { status: locStatus } = await Location.requestForegroundPermissionsAsync();
        if (locStatus !== "granted") return;
        const loc = await Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.Balanced });
        if (!cancelled) {
          coordsRef.current = { lat: loc.coords.latitude, lng: loc.coords.longitude, accuracy: loc.coords.accuracy ?? null };
        }
      } catch {
        // si falla se reintenta en el siguiente ciclo; el servidor solo bloquea
        // si el horario exige geocerca y no hay ninguna coordenada reciente
      }
    }
    refreshLocation();
    const t = setInterval(refreshLocation, LOCATION_REFRESH_MS);
    return () => { cancelled = true; clearInterval(t); };
  }, [deviceName]);

  const doScan = useCallback(async () => {
    if (busyRef.current || !cameraReady || !camRef.current) return;
    busyRef.current = true;
    try {
      const photo = await camRef.current.takePictureAsync({ quality: 0.4, base64: true, skipProcessing: true });
      if (!photo?.base64) return;
      const dataUri = `data:image/jpeg;base64,${photo.base64}`;
      const res = await kioskScan(dataUri, deviceName ?? null, coordsRef.current);
      if (res.needs_privacy_notice && res.employee) {
        setResult(res);
        setStatus("privacy");
      } else if (res.needs_choice && res.employee) {
        setPendingPhoto(dataUri);
        setResult(res);
        setStatus("choice");
        if (choiceTimerRef.current) clearTimeout(choiceTimerRef.current);
        choiceTimerRef.current = setTimeout(() => { setStatus("scanning"); setResult(null); setPendingPhoto(null); }, CHOICE_TIMEOUT_MS);
      } else if (res.matched) {
        setResult(res);
        setStatus("result");
        setTimeout(() => { setStatus("scanning"); setResult(null); }, SUCCESS_DISPLAY_MS);
      }
    } catch (e: any) {
      if (e?.message === "fuera_de_geocerca") {
        setBlockedMsg("Este dispositivo esta fuera de la zona de trabajo. No se puede registrar asistencia aqui.");
        setStatus("blocked");
        setTimeout(() => { setStatus("scanning"); setBlockedMsg(null); }, BLOCKED_DISPLAY_MS);
      } else if (e?.message === "limite_horas_alcanzado") {
        setBlockedMsg("Ya se alcanzó la jornada máxima de horas permitida hoy.");
        setStatus("blocked");
        setTimeout(() => { setStatus("scanning"); setBlockedMsg(null); }, BLOCKED_DISPLAY_MS);
      }
      // otros errores: fallo silencioso, se reintenta en el siguiente ciclo (corre desatendido)
    } finally {
      busyRef.current = false;
    }
  }, [cameraReady, deviceName]);

  async function handleChoice(type: CheckinType) {
    if (choiceTimerRef.current) clearTimeout(choiceTimerRef.current);
    const empId = result?.employee?.id;
    if (!empId || !pendingPhoto) return;
    setStatus("busy");
    try {
      const res = await kioskConfirm(empId, type, pendingPhoto, deviceName ?? null, coordsRef.current);
      if (res.needs_privacy_notice) {
        setResult(res);
        setStatus("privacy");
        return;
      }
      setResult(res);
      setStatus("result");
      setTimeout(() => { setStatus("scanning"); setResult(null); setPendingPhoto(null); }, SUCCESS_DISPLAY_MS);
    } catch (e: any) {
      setPendingPhoto(null);
      if (e?.message === "fuera_de_geocerca") {
        setBlockedMsg("Este dispositivo esta fuera de la zona de trabajo. No se puede registrar asistencia aqui.");
        setStatus("blocked");
        setTimeout(() => { setStatus("scanning"); setBlockedMsg(null); }, BLOCKED_DISPLAY_MS);
      } else if (e?.message === "limite_horas_alcanzado") {
        setBlockedMsg("Ya se alcanzó la jornada máxima de horas permitida hoy.");
        setStatus("blocked");
        setTimeout(() => { setStatus("scanning"); setBlockedMsg(null); }, BLOCKED_DISPLAY_MS);
      } else {
        setStatus("scanning"); setResult(null);
      }
    }
  }

  useEffect(() => {
    if (!deviceName || status !== "scanning") return;
    const t = setInterval(doScan, SCAN_INTERVAL_MS);
    return () => clearInterval(t);
  }, [deviceName, status, doScan]);

  // Aviso de privacidad de datos biometricos — se muestra una sola vez por empleado
  // antes de usar su rostro, requerido por ley (DOF 16/12/2026, Decima).
  async function handleAcceptPrivacyNotice() {
    const empId = result?.employee?.id;
    setStatus("scanning");
    setResult(null);
    setPendingPhoto(null);
    if (!empId) return;
    try { await acceptPrivacyNotice(empId); } catch {}
  }

  function handleCornerTap() {
    tapCountRef.current += 1;
    if (tapTimerRef.current) clearTimeout(tapTimerRef.current);
    tapTimerRef.current = setTimeout(() => { tapCountRef.current = 0; }, EXIT_TAP_WINDOW_MS);
    if (tapCountRef.current >= EXIT_TAPS_NEEDED) {
      tapCountRef.current = 0;
      setExitModal(true);
    }
  }

  async function handleExitConfirm() {
    if (!exitEmpNumber.trim() || !exitPin.trim()) return;
    setExitLoading(true);
    try {
      const emp = await authEmployee(exitEmpNumber.trim(), exitPin.trim());
      if (!emp.is_admin) {
        Alert.alert("No autorizado", "Solo un administrador puede salir del Modo Checador Fisico.");
        return;
      }
      await setKioskMode(false);
      setExitModal(false);
      setExitEmpNumber(""); setExitPin("");
      router.replace("/login");
    } catch (e: any) {
      Alert.alert("Error", e?.message ?? "No se pudo verificar");
    } finally {
      setExitLoading(false);
    }
  }

  async function activateKiosk() {
    if (!nameDraft.trim()) return;
    await setKioskDeviceName(nameDraft.trim());
    await setKioskMode(true);
    setDeviceNameState(nameDraft.trim());
  }

  async function handleActivatorAuth() {
    if (!activatorEmpNumber.trim() || !activatorPin.trim()) return;
    setActivatorLoading(true);
    setActivatorError(null);
    try {
      const emp = await authEmployee(activatorEmpNumber.trim(), activatorPin.trim());
      if (!emp.is_admin) {
        setActivatorError("Solo un administrador puede activar el Modo Checador Fisico.");
        return;
      }
      setActivatorAuthed(true);
    } catch (e: any) {
      setActivatorError(e?.message ?? "No se pudo verificar");
    } finally {
      setActivatorLoading(false);
    }
  }

  const timeStr = now.toLocaleTimeString("es-MX", { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: true });
  const dateStr = now.toLocaleDateString("es-MX", { weekday: "long", day: "numeric", month: "long" });

  // ── Paso 0: solo un administrador puede activar el Modo Checador Fisico ──
  if (deviceName === null && !activatorAuthed) {
    return (
      <View style={styles.setupContainer}>
        <Text style={styles.setupTitle}>Modo Checador Fisico</Text>
        <Text style={styles.setupSub}>
          Activar este modo requiere numero de empleado y PIN de un administrador.
        </Text>
        <TextInput
          style={styles.setupInput}
          placeholder="Numero de empleado"
          placeholderTextColor="#999"
          value={activatorEmpNumber}
          onChangeText={setActivatorEmpNumber}
          autoCapitalize="characters"
        />
        <TextInput
          style={styles.setupInput}
          placeholder="PIN"
          placeholderTextColor="#999"
          value={activatorPin}
          onChangeText={setActivatorPin}
          secureTextEntry
          keyboardType="number-pad"
        />
        {activatorError ? <Text style={styles.setupErrorText}>{activatorError}</Text> : null}
        <TouchableOpacity
          style={[styles.setupBtn, (!activatorEmpNumber.trim() || !activatorPin.trim()) && styles.setupBtnDisabled]}
          onPress={handleActivatorAuth}
          disabled={activatorLoading || !activatorEmpNumber.trim() || !activatorPin.trim()}
        >
          {activatorLoading ? <ActivityIndicator color="#fff" /> : <Text style={styles.setupBtnText}>Verificar</Text>}
        </TouchableOpacity>
        <TouchableOpacity style={styles.setupCancel} onPress={() => router.replace("/login")}>
          <Text style={styles.setupCancelText}>Cancelar</Text>
        </TouchableOpacity>
      </View>
    );
  }

  // ── Paso 1: nombrar el dispositivo antes de activar el kiosko ──
  if (deviceName === null) {
    return (
      <View style={styles.setupContainer}>
        <Text style={styles.setupTitle}>Modo Checador Fisico</Text>
        <Text style={styles.setupSub}>
          Dale un nombre a este dispositivo para identificarlo en los reportes (ej. "Entrada Principal").
        </Text>
        <TextInput
          style={styles.setupInput}
          placeholder="Nombre del dispositivo"
          placeholderTextColor="#999"
          value={nameDraft}
          onChangeText={setNameDraft}
          autoCapitalize="words"
        />
        <TouchableOpacity style={styles.setupBtn} onPress={activateKiosk} disabled={!nameDraft.trim()}>
          <Text style={styles.setupBtnText}>Activar Modo Checador Fisico</Text>
        </TouchableOpacity>
        <TouchableOpacity style={styles.setupCancel} onPress={() => router.replace("/login")}>
          <Text style={styles.setupCancelText}>Cancelar</Text>
        </TouchableOpacity>
      </View>
    );
  }

  if (deviceName === undefined) {
    return <View style={styles.loadingContainer}><ActivityIndicator size="large" color="#fff" /></View>;
  }

  if (!permission) {
    return <View style={styles.loadingContainer}><ActivityIndicator size="large" color="#fff" /></View>;
  }

  if (!permission.granted) {
    return (
      <View style={styles.setupContainer}>
        <Text style={styles.setupTitle}>Camara requerida</Text>
        <Text style={styles.setupSub}>El Modo Checador Fisico necesita acceso a la camara para reconocer a los empleados.</Text>
        <TouchableOpacity style={styles.setupBtn} onPress={requestPermission}>
          <Text style={styles.setupBtnText}>Activar camara</Text>
        </TouchableOpacity>
      </View>
    );
  }

  return (
    <View style={styles.container}>
      <CameraView
        ref={camRef}
        style={StyleSheet.absoluteFill}
        facing="front"
        onCameraReady={() => setCameraReady(true)}
      />

      {/* Overlay oscuro con guia */}
      <View style={styles.overlay} pointerEvents="none">
        <View style={[styles.faceGuide, status !== "scanning" && styles.faceGuideSuccess]} />
      </View>

      {/* Header */}
      <View style={styles.header} pointerEvents="none">
        <Text style={styles.deviceLabel}>{deviceName}</Text>
        <Text style={styles.clock}>{timeStr}</Text>
        <Text style={styles.dateLabel}>{dateStr}</Text>
      </View>

      {/* Estado */}
      {status === "scanning" && (
        <View style={styles.statusCard} pointerEvents="none">
          <Text style={styles.statusText}>Colocate frente a la camara para registrar tu asistencia</Text>
        </View>
      )}

      {status === "result" && result?.employee && (
        <View style={styles.resultCard} pointerEvents="none">
          <Text style={styles.resultName}>
            {result.employee.name}{result.employee.last_name ? ` ${result.employee.last_name}` : ""}
          </Text>
          <Text style={[styles.resultType, (result.type === "out" || result.type === "break_start") ? styles.resultOut : styles.resultIn]}>
            {result.already ? `YA REGISTRADO (${TYPE_LABEL[result.type ?? "in"]})` : `${TYPE_LABEL[result.type ?? "in"]} REGISTRADA`}
          </Text>
          {result.timestamp ? (
            <Text style={styles.resultTime}>
              {new Date(result.timestamp).toLocaleTimeString("es-MX", { hour: "2-digit", minute: "2-digit", hour12: true })}
            </Text>
          ) : null}
        </View>
      )}

      {status === "choice" && result?.employee && (
        <View style={styles.resultCard}>
          <Text style={styles.resultName}>
            {result.employee.name}{result.employee.last_name ? ` ${result.employee.last_name}` : ""}
          </Text>
          <Text style={styles.choicePrompt}>¿Qué vas a registrar?</Text>
          <View style={styles.choiceRow}>
            {(result.options ?? []).map(opt => (
              <TouchableOpacity key={opt.type} style={styles.choiceBtn} onPress={() => handleChoice(opt.type)}>
                <Text style={styles.choiceBtnText}>{opt.label}</Text>
              </TouchableOpacity>
            ))}
          </View>
        </View>
      )}

      {status === "privacy" && result?.employee && (
        <View style={styles.privacyCard}>
          <Text style={styles.resultName}>
            {result.employee.name}{result.employee.last_name ? ` ${result.employee.last_name}` : ""}
          </Text>
          <ScrollView style={styles.privacyScroll}>
            <Text style={styles.privacyText}>{result.notice}</Text>
          </ScrollView>
          <TouchableOpacity style={styles.privacyBtn} onPress={handleAcceptPrivacyNotice}>
            <Text style={styles.choiceBtnText}>Entendido, acepto</Text>
          </TouchableOpacity>
        </View>
      )}

      {status === "busy" && (
        <View style={styles.resultCard} pointerEvents="none">
          <ActivityIndicator color="#fff" size="large" />
        </View>
      )}

      {status === "blocked" && (
        <View style={styles.resultCard} pointerEvents="none">
          <Text style={styles.blockedTitle}>FUERA DE ZONA</Text>
          <Text style={styles.blockedText}>{blockedMsg}</Text>
        </View>
      )}

      {/* Salida oculta: 5 toques en la esquina (se deja como respaldo) */}
      <TouchableOpacity style={styles.exitCorner} onPress={handleCornerTap} activeOpacity={1} />

      {/* Boton visible para salir — antes solo existia el toque oculto y nadie
          sabia como regresar; sigue pidiendo PIN de administrador abajo */}
      <TouchableOpacity style={styles.exitBtn} onPress={() => setExitModal(true)}>
        <Text style={styles.exitBtnText}>‹ Salir</Text>
      </TouchableOpacity>

      <Modal visible={exitModal} transparent animationType="fade" onRequestClose={() => setExitModal(false)}>
        <View style={styles.modalBackdrop}>
          <View style={styles.modalCard}>
            <Text style={styles.modalTitle}>Salir del Modo Checador Fisico</Text>
            <Text style={styles.modalSub}>Requiere numero de empleado y PIN de un administrador.</Text>
            <TextInput
              style={styles.modalInput}
              placeholder="Numero de empleado"
              placeholderTextColor="#999"
              value={exitEmpNumber}
              onChangeText={setExitEmpNumber}
              autoCapitalize="characters"
            />
            <TextInput
              style={styles.modalInput}
              placeholder="PIN"
              placeholderTextColor="#999"
              value={exitPin}
              onChangeText={setExitPin}
              secureTextEntry
              keyboardType="number-pad"
            />
            <View style={styles.modalRow}>
              <TouchableOpacity style={styles.modalCancelBtn} onPress={() => { setExitModal(false); setExitEmpNumber(""); setExitPin(""); }}>
                <Text style={styles.modalCancelText}>Cancelar</Text>
              </TouchableOpacity>
              <TouchableOpacity style={styles.modalConfirmBtn} onPress={handleExitConfirm} disabled={exitLoading}>
                {exitLoading ? <ActivityIndicator color="#fff" /> : <Text style={styles.modalConfirmText}>Salir</Text>}
              </TouchableOpacity>
            </View>
          </View>
        </View>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: "#000" },
  loadingContainer: { flex: 1, backgroundColor: "#000", justifyContent: "center", alignItems: "center" },

  setupContainer: { flex: 1, backgroundColor: "#1a1a1a", justifyContent: "center", paddingHorizontal: 40 },
  setupTitle: { fontSize: 26, fontWeight: "900", color: "#fff", textAlign: "center", marginBottom: 12 },
  setupSub: { fontSize: 14, color: "#aaa", textAlign: "center", marginBottom: 28, lineHeight: 20 },
  setupInput: {
    borderWidth: 1.5, borderColor: "#444", borderRadius: 10, paddingHorizontal: 18, paddingVertical: 16,
    fontSize: 16, color: "#fff", backgroundColor: "#262626", marginBottom: 20, textAlign: "center",
  },
  setupBtn: { backgroundColor: "#2563EB", borderRadius: 10, paddingVertical: 18, alignItems: "center" },
  setupBtnDisabled: { opacity: 0.5 },
  setupBtnText: { color: "#fff", fontSize: 15, fontWeight: "800", letterSpacing: 0.5 },
  setupCancel: { marginTop: 20, alignItems: "center" },
  setupCancelText: { color: "#777", fontSize: 13 },
  setupErrorText: { color: "#ef4444", fontSize: 13, textAlign: "center", marginBottom: 14 },

  overlay: { ...StyleSheet.absoluteFillObject, justifyContent: "center", alignItems: "center" },
  faceGuide: {
    width: 260, height: 320, borderRadius: 140, borderWidth: 3, borderColor: "rgba(255,255,255,0.55)",
  },
  faceGuideSuccess: { borderColor: "#22c55e" },

  header: { position: "absolute", top: Platform.OS === "ios" ? 64 : 36, alignSelf: "center", alignItems: "center" },
  deviceLabel: { color: "rgba(255,255,255,0.6)", fontSize: 12, fontWeight: "700", letterSpacing: 2, marginBottom: 6, textTransform: "uppercase" },
  clock: { color: "#fff", fontSize: 40, fontWeight: "900" },
  dateLabel: { color: "rgba(255,255,255,0.7)", fontSize: 13, marginTop: 2, textTransform: "capitalize" },

  statusCard: {
    position: "absolute", bottom: 70, alignSelf: "center",
    backgroundColor: "rgba(0,0,0,0.55)", paddingHorizontal: 24, paddingVertical: 14, borderRadius: 14,
  },
  statusText: { color: "#fff", fontSize: 15, fontWeight: "600", textAlign: "center" },

  resultCard: {
    position: "absolute", bottom: 60, alignSelf: "center",
    backgroundColor: "rgba(0,0,0,0.75)", paddingHorizontal: 32, paddingVertical: 24, borderRadius: 18,
    alignItems: "center", minWidth: 280,
  },
  resultName: { color: "#fff", fontSize: 22, fontWeight: "900", marginBottom: 8, textAlign: "center" },
  resultType: { fontSize: 14, fontWeight: "800", letterSpacing: 1.5, marginBottom: 6 },
  resultIn: { color: "#22c55e" },
  resultOut: { color: "#ef4444" },
  resultTime: { color: "rgba(255,255,255,0.6)", fontSize: 13, fontVariant: ["tabular-nums"] },
  blockedTitle: { color: "#ef4444", fontSize: 16, fontWeight: "900", letterSpacing: 1, marginBottom: 8 },
  blockedText: { color: "#fff", fontSize: 14, textAlign: "center", lineHeight: 20 },

  choicePrompt: { color: "rgba(255,255,255,0.7)", fontSize: 13, marginBottom: 14, textAlign: "center" },
  choiceRow: { flexDirection: "row", gap: 10 },
  choiceBtn: { backgroundColor: "#2563EB", borderRadius: 10, paddingVertical: 14, paddingHorizontal: 18 },
  choiceBtnText: { color: "#fff", fontSize: 14, fontWeight: "800", letterSpacing: 0.3 },

  privacyCard: {
    position: "absolute", bottom: 60, alignSelf: "center",
    backgroundColor: "rgba(0,0,0,0.88)", paddingHorizontal: 24, paddingVertical: 22, borderRadius: 18,
    alignItems: "center", width: "86%", maxHeight: "70%",
  },
  privacyScroll: { maxHeight: 220, marginBottom: 14 },
  privacyText: { color: "rgba(255,255,255,0.85)", fontSize: 13, lineHeight: 19 },
  privacyBtn: { backgroundColor: "#2563EB", borderRadius: 10, paddingVertical: 14, paddingHorizontal: 28 },

  exitCorner: { position: "absolute", top: 0, left: 0, width: 70, height: 70 },
  exitBtn: {
    position: "absolute", top: Platform.OS === "ios" ? 60 : 32, left: 16,
    backgroundColor: "rgba(0,0,0,0.4)", borderRadius: 20, paddingVertical: 8, paddingHorizontal: 14,
  },
  exitBtnText: { color: "rgba(255,255,255,0.75)", fontSize: 13, fontWeight: "700" },

  modalBackdrop: { flex: 1, backgroundColor: "rgba(0,0,0,0.7)", justifyContent: "center", alignItems: "center" },
  modalCard: { width: "85%", backgroundColor: "#1f1f1f", borderRadius: 16, padding: 24 },
  modalTitle: { color: "#fff", fontSize: 18, fontWeight: "800", marginBottom: 6 },
  modalSub: { color: "#999", fontSize: 13, marginBottom: 18, lineHeight: 18 },
  modalInput: {
    borderWidth: 1.5, borderColor: "#444", borderRadius: 10, paddingHorizontal: 16, paddingVertical: 13,
    fontSize: 15, color: "#fff", backgroundColor: "#2a2a2a", marginBottom: 14,
  },
  modalRow: { flexDirection: "row", gap: 12, marginTop: 4 },
  modalCancelBtn: { flex: 1, paddingVertical: 14, alignItems: "center", borderRadius: 10, backgroundColor: "#333" },
  modalCancelText: { color: "#ccc", fontWeight: "700" },
  modalConfirmBtn: { flex: 1, paddingVertical: 14, alignItems: "center", borderRadius: 10, backgroundColor: "#dc2626" },
  modalConfirmText: { color: "#fff", fontWeight: "700" },
});
