import {
  View, Text, StyleSheet, ScrollView, TouchableOpacity,
  Image, ActivityIndicator, RefreshControl, Modal,
  TextInput, KeyboardAvoidingView, Platform, Alert,
} from "react-native";
import { useState, useCallback } from "react";
import { useFocusEffect } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Ionicons } from "@expo/vector-icons";
import { getSession } from "@/lib/storage";
import {
  fetchMyTeam, TeamMember, MyTeam,
  fetchAbsenceNotes, postAbsenceNote, AbsenceNote,
  fetchTeams, fetchTransfers, submitTransferRequest, confirmTransfer,
  TeamOption, TransferRequest,
} from "@/lib/api";

const DAYS_ES   = ["Dom","Lun","Mar","Mié","Jue","Vie","Sáb"];
const MONTHS_ES = ["ene","feb","mar","abr","may","jun","jul","ago","sep","oct","nov","dic"];

function dateLabel(d: Date) {
  const today = new Date();
  const isToday = d.toDateString() === today.toDateString();
  if (isToday) return `Hoy · ${DAYS_ES[d.getDay()]} ${d.getDate()} ${MONTHS_ES[d.getMonth()]}`;
  return `${DAYS_ES[d.getDay()]} ${d.getDate()} ${MONTHS_ES[d.getMonth()]}`;
}

function toDateStr(d: Date): string {
  return d.toLocaleDateString("en-CA");
}

function fmtTime(iso: string | null): string {
  if (!iso) return "—";
  return new Date(iso).toLocaleTimeString("es-MX", { hour: "2-digit", minute: "2-digit", hour12: true });
}

// last_type trae el tipo crudo de la ultima checada del dia: puede ser entrada/salida
// o inicio_descanso/fin_descanso (checada de descanso). Antes solo se reconocian
// entrada/salida, asi que alguien en descanso (inicio_descanso) se mostraba como
// "Ausente" en vez de "En descanso" — por eso el lider de equipo veia mal la asistencia.
function statusColor(type: TeamMember["last_type"]): string {
  if (type === "entrada" || type === "fin_descanso") return "#22c55e";
  if (type === "inicio_descanso") return "#d97706";
  if (type === "salida")  return "#f59e0b";
  return "#ef4444";
}

function statusLabel(type: TeamMember["last_type"]): string {
  if (type === "entrada" || type === "fin_descanso") return "Presente";
  if (type === "inicio_descanso") return "En descanso";
  if (type === "salida")  return "Salió";
  return "Ausente";
}

// ── Note modal ────────────────────────────────────────

interface NoteModalProps {
  visible: boolean;
  member: TeamMember | null;
  date: string;
  existingNote: string | null;
  onClose: () => void;
  onSave: (member: TeamMember, note: string) => Promise<void>;
}

function NoteModal({ visible, member, date, existingNote, onClose, onSave }: NoteModalProps) {
  const [text, setText] = useState("");
  const [saving, setSaving] = useState(false);

  // Reset when member changes
  const name = member ? member.name + (member.last_name ? " " + member.last_name : "") : "";

  async function handleSave() {
    if (!text.trim() || !member) return;
    setSaving(true);
    try {
      await onSave(member, text.trim());
      setText("");
      onClose();
    } catch (e: any) {
      Alert.alert("Error", e.message || "No se pudo guardar");
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal visible={visible} transparent animationType="slide" onRequestClose={onClose}>
      <KeyboardAvoidingView
        style={ss.modalOverlay}
        behavior={Platform.OS === "ios" ? "padding" : "height"}
      >
        <TouchableOpacity style={ss.modalBackdrop} activeOpacity={1} onPress={onClose} />
        <View style={ss.modalBox}>
          <View style={ss.modalHandle} />
          <Text style={ss.modalTitle}>Nota de ausencia</Text>
          <Text style={ss.modalSub}>{name} · {date}</Text>
          {existingNote && (
            <View style={ss.existingNote}>
              <Text style={ss.existingNoteLabel}>Nota anterior:</Text>
              <Text style={ss.existingNoteText}>{existingNote}</Text>
            </View>
          )}
          <TextInput
            style={ss.noteInput}
            placeholder="Motivo de la ausencia..."
            placeholderTextColor="#aaa"
            value={text}
            onChangeText={setText}
            multiline
            numberOfLines={3}
            autoFocus
          />
          <View style={ss.modalActions}>
            <TouchableOpacity style={ss.btnCancel} onPress={onClose}>
              <Text style={ss.btnCancelTxt}>Cancelar</Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={[ss.btnSave, (!text.trim() || saving) && ss.btnDisabled]}
              onPress={handleSave}
              disabled={!text.trim() || saving}
            >
              {saving
                ? <ActivityIndicator size="small" color="#fff" />
                : <Text style={ss.btnSaveTxt}>Guardar nota</Text>
              }
            </TouchableOpacity>
          </View>
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}

// ── Transfer modal ────────────────────────────────────

interface TransferModalProps {
  visible: boolean;
  members: TeamMember[];
  teams: TeamOption[];
  allTeams: MyTeam[];
  onClose: () => void;
  onSubmit: (member_id: number, to_team_id: number) => Promise<void>;
}

function TransferModal({ visible, members, teams, allTeams, onClose, onSubmit }: TransferModalProps) {
  const { bottom } = useSafeAreaInsets();
  const [memberId, setMemberId] = useState<number | null>(null);
  const [sending,  setSending]  = useState(false);
  const [done,     setDone]     = useState(false);
  const [step,     setStep]     = useState<"member"|"team">("member");

  function reset() { setMemberId(null); setSending(false); setDone(false); setStep("member"); }

  function getMemberTeamName(mid: number): string {
    for (const t of allTeams) {
      if (t.members.some(m => m.id === mid)) return t.name;
    }
    return "Sin equipo";
  }

  async function pickTeam(toTeamId: number) {
    if (!memberId) return;
    setSending(true);
    try {
      await onSubmit(memberId, toTeamId);
      setDone(true);
      setTimeout(() => { reset(); onClose(); }, 1800);
    } catch (e: any) {
      setSending(false);
      Alert.alert("Error", e.message || "No se pudo enviar la solicitud");
    }
  }

  const selectedMember   = members.find(m => m.id === memberId);
  const currentTeamName  = memberId ? getMemberTeamName(memberId) : "";

  return (
    <Modal visible={visible} transparent animationType="slide" onRequestClose={() => { if (!sending) { reset(); onClose(); } }}>
      <View style={ss.modalOverlay}>
        <TouchableOpacity style={ss.modalBackdrop} activeOpacity={1} onPress={() => { if (!sending) { reset(); onClose(); } }} />
        <View style={[ss.modalBox, { maxHeight: "80%", paddingBottom: Math.max(bottom + 24, 36) }]}>
          <View style={ss.modalHandle} />

          {/* Sending/done overlay */}
          {sending && (
            <View style={ss.sendingOverlay}>
              {done ? (
                <>
                  <Ionicons name="checkmark-circle" size={60} color="#16a34a" />
                  <Text style={ss.sendingTxt}>¡Solicitud enviada!</Text>
                  <Text style={ss.sendingSub}>Esperando confirmación del líder destino</Text>
                </>
              ) : (
                <>
                  <ActivityIndicator size="large" color="#1a1a1a" />
                  <Text style={ss.sendingTxt}>Enviando solicitud...</Text>
                </>
              )}
            </View>
          )}

          <Text style={ss.modalTitle}>Transferir empleado</Text>

          {/* Step 1: select member */}
          {!sending && step === "member" && (
            <>
              <Text style={ss.modalSub}>¿A quién deseas transferir?</Text>
              <ScrollView style={{ maxHeight: 360 }}>
                {members.map(m => {
                  const fullName = m.name + (m.last_name ? " " + m.last_name : "");
                  return (
                    <TouchableOpacity
                      key={m.id}
                      style={ss.pickRow}
                      onPress={() => { setMemberId(m.id); setStep("team"); }}
                    >
                      {m.photo
                        ? <Image source={{ uri: m.photo }} style={ss.pickAvatar} />
                        : <View style={[ss.pickAvatar, ss.avatarFallback]}>
                            <Text style={ss.avatarLetter}>{(m.name[0] || "").toUpperCase()}</Text>
                          </View>
                      }
                      <View style={{ flex: 1 }}>
                        <Text style={ss.pickTxt}>{fullName}</Text>
                        <Text style={ss.pickTeamTxt}>{getMemberTeamName(m.id)}</Text>
                      </View>
                      <Ionicons name="chevron-forward" size={16} color="#aaa" />
                    </TouchableOpacity>
                  );
                })}
              </ScrollView>
              <TouchableOpacity style={[ss.btnCancel, { marginTop: 12 }]} onPress={() => { reset(); onClose(); }}>
                <Text style={ss.btnCancelTxt}>Cancelar</Text>
              </TouchableOpacity>
            </>
          )}

          {/* Step 2: from (left card) → pick destination team */}
          {!sending && step === "team" && (
            <>
              {/* FROM card */}
              <View style={ss.xferFromCard}>
                {selectedMember?.photo
                  ? <Image source={{ uri: selectedMember.photo }} style={ss.xferAvatarLg} />
                  : <View style={[ss.xferAvatarLg, ss.avatarFallback]}>
                      <Text style={{ fontSize: 20, fontWeight: "800", color: "#1a1a1a" }}>
                        {(selectedMember?.name[0] || "").toUpperCase()}
                      </Text>
                    </View>
                }
                <View style={{ flex: 1 }}>
                  <Text style={ss.xferFromName} numberOfLines={1}>
                    {selectedMember?.name}{selectedMember?.last_name ? " " + selectedMember.last_name : ""}
                  </Text>
                  <Text style={ss.xferFromTeam}>{currentTeamName}</Text>
                </View>
                <Ionicons name="arrow-forward-circle" size={26} color="#1a1a1a" />
              </View>

              {/* TO: destination teams */}
              <Text style={ss.xferToLabel}>Selecciona el equipo destino</Text>
              {teams.length === 0 ? (
                <View style={{ paddingVertical: 28, alignItems: "center" }}>
                  <Ionicons name="people-outline" size={36} color="#ddd" />
                  <Text style={{ color: "#aaa", marginTop: 10, fontSize: 13, textAlign: "center" }}>
                    No hay equipos disponibles.{"\n"}Verifica la conexión al servidor.
                  </Text>
                </View>
              ) : (
                <ScrollView style={{ maxHeight: 260 }}>
                  {teams.map(t => (
                    <TouchableOpacity
                      key={t.id}
                      style={ss.pickRow}
                      onPress={() => pickTeam(t.id)}
                    >
                      <View style={ss.teamIconBox}>
                        <Ionicons name="people" size={16} color="#1a1a1a" />
                      </View>
                      <Text style={[ss.pickTxt, { flex: 1 }]}>{t.name}</Text>
                      <Ionicons name="chevron-forward" size={16} color="#aaa" />
                    </TouchableOpacity>
                  ))}
                </ScrollView>
              )}
              <TouchableOpacity style={[ss.btnCancel, { marginTop: 12 }]} onPress={() => setStep("member")}>
                <Text style={ss.btnCancelTxt}>← Atrás</Text>
              </TouchableOpacity>
            </>
          )}
        </View>
      </View>
    </Modal>
  );
}

// ── Member row ────────────────────────────────────────

interface MemberRowProps {
  m: TeamMember;
  note: string | null;
  onLongPress: (m: TeamMember) => void;
}

function MemberRow({ m, note, onLongPress }: MemberRowProps) {
  const name  = m.name + (m.last_name ? " " + m.last_name : "");
  const color = statusColor(m.last_type);
  const isAbsent = !m.last_type;
  return (
    <TouchableOpacity
      style={ss.row}
      onLongPress={() => isAbsent && onLongPress(m)}
      activeOpacity={isAbsent ? 0.7 : 1}
      delayLongPress={400}
    >
      {m.photo
        ? <Image source={{ uri: m.photo }} style={ss.avatar} />
        : <View style={[ss.avatar, ss.avatarFallback]}>
            <Text style={ss.avatarLetter}>{(m.name[0] || "").toUpperCase()}</Text>
          </View>
      }
      <View style={ss.rowMid}>
        <Text style={ss.rowName} numberOfLines={1}>{name}</Text>
        {note
          ? <Text style={ss.rowNote} numberOfLines={1}>📝 {note}</Text>
          : m.job_title
            ? <Text style={ss.rowSub} numberOfLines={1}>{m.job_title}</Text>
            : null
        }
        {isAbsent && !note && (
          <Text style={ss.rowHint}>Mantén presionado para añadir nota</Text>
        )}
      </View>
      <View style={ss.rowRight}>
        <View style={[ss.dot, { backgroundColor: color }]} />
        <Text style={[ss.rowStatus, { color }]}>{statusLabel(m.last_type)}</Text>
        <Text style={ss.rowTime}>{fmtTime(m.last_time)}</Text>
      </View>
    </TouchableOpacity>
  );
}

// ── Transfers panel ───────────────────────────────────

function TransfersPanel({
  transfers,
  employeeId,
  onConfirm,
}: {
  transfers: TransferRequest[];
  employeeId: number;
  onConfirm: (id: number) => Promise<void>;
}) {
  const statusColor2: Record<string, string> = {
    pending: "#f59e0b", confirmed: "#16a34a", rejected: "#ef4444", forced: "#2563eb",
  };
  const statusLabel2: Record<string, string> = {
    pending: "Pendiente", confirmed: "Confirmada", rejected: "Rechazada", forced: "Forzada",
  };
  if (transfers.length === 0) {
    return <Text style={ss.emptyListText}>Sin transferencias recientes</Text>;
  }
  return (
    <View style={ss.list}>
      {transfers.map(t => (
        <View key={t.id} style={ss.row}>
          <View style={ss.rowMid}>
            <Text style={ss.rowName}>{t.emp_name}{t.emp_last ? " " + t.emp_last : ""}</Text>
            <Text style={ss.rowSub}>{t.from_team_name || "—"} → {t.to_team_name}</Text>
            {t.notes ? <Text style={ss.rowNote} numberOfLines={1}>{t.notes}</Text> : null}
          </View>
          <View style={ss.rowRight}>
            <Text style={[ss.rowStatus, { color: statusColor2[t.status] || "#888" }]}>
              {statusLabel2[t.status] || t.status}
            </Text>
            {t.status === "pending" && t.employee_id !== employeeId && (
              <TouchableOpacity style={ss.confirmBtn} onPress={() => onConfirm(t.id)}>
                <Text style={ss.confirmBtnTxt}>Confirmar</Text>
              </TouchableOpacity>
            )}
          </View>
        </View>
      ))}
    </View>
  );
}

// ── Team view ─────────────────────────────────────────

function TeamView({
  team,
  notes,
  onLongPressMember,
}: {
  team: MyTeam;
  notes: Record<number, string>;
  onLongPressMember: (m: TeamMember) => void;
}) {
  const present  = team.members.filter(m => m.last_type === "entrada" || m.last_type === "inicio_descanso" || m.last_type === "fin_descanso").length;
  const absent   = team.members.length - present;
  const pct      = team.members.length > 0 ? Math.round((present / team.members.length) * 100) : 0;
  const barColor = pct >= 80 ? "#22c55e" : pct >= 50 ? "#f59e0b" : pct > 0 ? "#ef4444" : "#d1d5db";

  return (
    <>
      <View style={ss.statsRow}>
        <View style={ss.statBox}>
          <Text style={ss.statNum}>{team.members.length}</Text>
          <Text style={ss.statLbl}>Total</Text>
        </View>
        <View style={[ss.statBox, { borderColor: "#22c55e22", backgroundColor: "#f0fdf4" }]}>
          <Text style={[ss.statNum, { color: "#16a34a" }]}>{present}</Text>
          <Text style={ss.statLbl}>Presentes</Text>
        </View>
        <View style={[ss.statBox, { borderColor: "#fee2e222", backgroundColor: "#fff7f7" }]}>
          <Text style={[ss.statNum, { color: "#dc2626" }]}>{absent}</Text>
          <Text style={ss.statLbl}>Ausentes</Text>
        </View>
      </View>

      <View style={ss.barWrap}>
        <View style={ss.barBg}>
          <View style={[ss.barFill, { width: `${pct}%` as any, backgroundColor: barColor }]} />
        </View>
        <Text style={[ss.barPct, { color: barColor }]}>{pct}%</Text>
      </View>

      {team.description ? <Text style={ss.desc}>{team.description}</Text> : null}

      <Text style={ss.sectionTitle}>Miembros del equipo</Text>

      {team.members.length === 0 ? (
        <View style={ss.emptyList}>
          <Text style={ss.emptyListText}>Este equipo aún no tiene miembros.</Text>
        </View>
      ) : (
        <View style={ss.list}>
          {team.members.map(m => (
            <MemberRow
              key={m.id}
              m={m}
              note={notes[m.id] ?? null}
              onLongPress={onLongPressMember}
            />
          ))}
        </View>
      )}
    </>
  );
}

// ── Screen ────────────────────────────────────────────

export default function TeamScreen() {
  const { top } = useSafeAreaInsets();
  const [teams,        setTeams]        = useState<MyTeam[]>([]);
  const [loading,      setLoading]      = useState(true);
  const [refreshing,   setRefreshing]   = useState(false);
  const [activeIdx,    setActiveIdx]    = useState(0);
  const [date,         setDate]         = useState(new Date());
  const [empId,        setEmpId]        = useState<number | null>(null);

  // Absence notes (keyed by employee_id)
  const [notes,        setNotes]        = useState<Record<number, string>>({});
  const [noteModal,    setNoteModal]    = useState(false);
  const [noteMember,   setNoteMember]   = useState<TeamMember | null>(null);

  // Transfers
  const [transfers,    setTransfers]    = useState<TransferRequest[]>([]);
  const [teamList,     setTeamList]     = useState<TeamOption[]>([]);
  const [showXfers,    setShowXfers]    = useState(false);
  const [xferModal,    setXferModal]    = useState(false);

  useFocusEffect(useCallback(() => { load(); }, []));

  async function load(refresh = false, targetDate?: Date) {
    if (refresh) setRefreshing(true); else setLoading(true);
    try {
      const s = await getSession();
      if (!s) return;
      setEmpId(s.id);
      const d = targetDate || date;
      const dateStr = toDateStr(d);
      const isToday = dateStr === toDateStr(new Date());
      const [t, tl] = await Promise.all([
        fetchMyTeam(s.id, isToday ? undefined : dateStr),
        fetchTeams().catch(() => [] as TeamOption[]),
      ]);
      setTeams(t);
      setActiveIdx(0);
      setTeamList(tl);
      // Load notes for this date
      try {
        const ns = await fetchAbsenceNotes(s.id, dateStr);
        const noteMap: Record<number, string> = {};
        ns.forEach(n => { noteMap[n.employee_id] = n.note; });
        setNotes(noteMap);
      } catch {}
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }

  async function loadTransfersAndTeams() {
    if (!empId) return;
    try {
      const [ts, tl] = await Promise.all([fetchTransfers(empId), fetchTeams()]);
      setTransfers(ts);
      setTeamList(tl);
    } catch {}
  }

  function changeDate(delta: number) {
    const nd = new Date(date);
    nd.setDate(nd.getDate() + delta);
    if (nd > new Date()) return; // no future dates
    setDate(nd);
    load(false, nd);
  }

  async function handleSaveNote(member: TeamMember, note: string) {
    if (!empId) return;
    await postAbsenceNote(empId, member.id, toDateStr(date), note);
    setNotes(prev => ({ ...prev, [member.id]: note }));
  }

  async function handleConfirmTransfer(id: number) {
    if (!empId) return;
    try {
      await confirmTransfer(empId, id);
      setTransfers(prev => prev.map(t => t.id === id ? { ...t, status: "confirmed" } : t));
      Alert.alert("Confirmado", "Transferencia aplicada.");
    } catch (e: any) {
      Alert.alert("Error", e.message);
    }
  }

  async function handleSubmitTransfer(member_id: number, to_team_id: number) {
    if (!empId) return;
    await submitTransferRequest(empId, member_id, to_team_id, "");
    setShowXfers(true);
    loadTransfersAndTeams();
  }

  if (loading) {
    return <View style={ss.center}><ActivityIndicator size="large" color="#1a1a1a" /></View>;
  }

  if (teams.length === 0) {
    return (
      <View style={ss.center}>
        <Ionicons name="people-outline" size={52} color="#d1d5db" />
        <Text style={ss.emptyTitle}>Sin equipo asignado</Text>
        <Text style={ss.emptySub}>Pide al administrador que te asigne como responsable de un equipo.</Text>
      </View>
    );
  }

  const activeTeam = teams[activeIdx] ?? teams[0];
  const isToday = toDateStr(date) === toDateStr(new Date());
  const allMembers = teams.flatMap(t => t.members);
  const uniqueMembers = allMembers.filter((m, i, arr) => arr.findIndex(x => x.id === m.id) === i);

  return (
    <>
      <View style={[ss.root, { paddingTop: top }]}>
      <ScrollView
        style={{ flex: 1 }}
        contentContainerStyle={[ss.content, { paddingTop: 16 }]}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => load(true)} tintColor="#1a1a1a" />}
      >
        {/* Header */}
        <View style={ss.header}>
          <View style={{ flex: 1 }}>
            <Text style={ss.title}>{activeTeam.name}</Text>
          </View>
          <TouchableOpacity
            style={ss.xferBtn}
            onPress={() => {
              if (showXfers) { setShowXfers(false); return; }
              setXferModal(true);
            }}
          >
            <Ionicons name="swap-horizontal-outline" size={18} color="#1a1a1a" />
          </TouchableOpacity>
        </View>

        {/* Date navigation */}
        <View style={ss.dateNav}>
          <TouchableOpacity style={ss.dateArrow} onPress={() => changeDate(-1)}>
            <Ionicons name="chevron-back" size={18} color="#1a1a1a" />
          </TouchableOpacity>
          <Text style={ss.dateLabel}>{dateLabel(date)}</Text>
          <TouchableOpacity
            style={[ss.dateArrow, isToday && ss.dateArrowDisabled]}
            onPress={() => !isToday && changeDate(1)}
            disabled={isToday}
          >
            <Ionicons name="chevron-forward" size={18} color={isToday ? "#ccc" : "#1a1a1a"} />
          </TouchableOpacity>
        </View>

        {/* Team tabs */}
        {teams.length > 1 && (
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            style={ss.tabsScroll}
            contentContainerStyle={ss.tabsRow}
          >
            {teams.map((t, i) => (
              <TouchableOpacity
                key={t.id}
                style={[ss.tab, i === activeIdx && ss.tabActive]}
                onPress={() => setActiveIdx(i)}
                activeOpacity={0.8}
              >
                <Text style={[ss.tabTxt, i === activeIdx && ss.tabTxtActive]}>{t.name}</Text>
              </TouchableOpacity>
            ))}
          </ScrollView>
        )}

        <TeamView
          team={activeTeam}
          notes={notes}
          onLongPressMember={m => { setNoteMember(m); setNoteModal(true); }}
        />

        {/* Transfers panel */}
        {showXfers && (
          <View style={{ marginTop: 28 }}>
            <Text style={ss.sectionTitle}>Transferencias de equipo</Text>
            <TransfersPanel
              transfers={transfers}
              employeeId={empId!}
              onConfirm={handleConfirmTransfer}
            />
          </View>
        )}
      </ScrollView>
      </View>

      {/* Note modal */}
      <NoteModal
        visible={noteModal}
        member={noteMember}
        date={toDateStr(date)}
        existingNote={noteMember ? (notes[noteMember.id] ?? null) : null}
        onClose={() => setNoteModal(false)}
        onSave={handleSaveNote}
      />

      {/* Transfer modal */}
      <TransferModal
        visible={xferModal}
        members={uniqueMembers}
        teams={teamList}
        allTeams={teams}
        onClose={() => setXferModal(false)}
        onSubmit={handleSubmitTransfer}
      />
    </>
  );
}

const ss = StyleSheet.create({
  root:    { flex: 1, backgroundColor: "#F5F1EB" },
  content: { paddingHorizontal: 20, paddingTop: 60, paddingBottom: 48 },
  center:  { flex: 1, justifyContent: "center", alignItems: "center", backgroundColor: "#F5F1EB", padding: 32 },

  header:   { marginBottom: 12, flexDirection: "row", alignItems: "center" },
  title:    { fontSize: 26, fontWeight: "900", color: "#1a1a1a", letterSpacing: -0.5 },

  dateNav:   { flexDirection: "row", alignItems: "center", marginBottom: 18, backgroundColor: "#fff", borderRadius: 14, paddingVertical: 10, paddingHorizontal: 8, borderWidth: 1, borderColor: "rgba(0,0,0,0.07)" },
  dateArrow: { padding: 6 },
  dateArrowDisabled: { opacity: 0.3 },
  dateLabel: { flex: 1, textAlign: "center", fontSize: 14, fontWeight: "700", color: "#1a1a1a" },

  xferBtn:       { width: 38, height: 38, borderRadius: 12, backgroundColor: "#fff", borderWidth: 1, borderColor: "rgba(0,0,0,0.09)", alignItems: "center", justifyContent: "center", marginLeft: 8 },
  xferSolicitar: { flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 6, backgroundColor: "#1a1a1a", paddingVertical: 11, borderRadius: 12, marginTop: 10, marginBottom: 14 },
  xferAddBtn:    { flexDirection: "row", alignItems: "center", gap: 4, backgroundColor: "#1a1a1a", paddingHorizontal: 12, paddingVertical: 7, borderRadius: 10 },
  xferAddTxt:    { color: "#fff", fontSize: 13, fontWeight: "700" },

  confirmBtn:    { marginTop: 4, backgroundColor: "#dcfce7", paddingHorizontal: 10, paddingVertical: 5, borderRadius: 8 },
  confirmBtnTxt: { fontSize: 11, fontWeight: "700", color: "#16a34a" },

  tabsScroll: { marginBottom: 20 },
  tabsRow:    { gap: 8 },
  tab: {
    paddingHorizontal: 16, paddingVertical: 8, borderRadius: 20,
    backgroundColor: "#fff", borderWidth: 1, borderColor: "rgba(0,0,0,0.09)",
  },
  tabActive:    { backgroundColor: "#1a1a1a", borderColor: "#1a1a1a" },
  tabTxt:       { fontSize: 13, fontWeight: "600", color: "#888" },
  tabTxtActive: { color: "#fff" },

  statsRow: { flexDirection: "row", gap: 10, marginBottom: 14 },
  statBox:  {
    flex: 1, borderRadius: 14, backgroundColor: "#fff",
    borderWidth: 1, borderColor: "rgba(0,0,0,0.07)",
    paddingVertical: 14, alignItems: "center",
  },
  statNum: { fontSize: 26, fontWeight: "800", color: "#1a1a1a", letterSpacing: -0.5 },
  statLbl: { fontSize: 11, color: "#888", fontWeight: "600", marginTop: 2 },

  barWrap: { flexDirection: "row", alignItems: "center", gap: 10, marginBottom: 22 },
  barBg:   { flex: 1, height: 8, borderRadius: 4, backgroundColor: "rgba(0,0,0,0.07)", overflow: "hidden" },
  barFill: { height: 8, borderRadius: 4 },
  barPct:  { fontSize: 13, fontWeight: "700", minWidth: 36, textAlign: "right" },

  desc:         { fontSize: 13, color: "#666", marginBottom: 18, lineHeight: 18 },
  sectionTitle: { fontSize: 12, fontWeight: "700", color: "#888", letterSpacing: 1.2, textTransform: "uppercase", marginBottom: 10 },

  list:  { borderRadius: 16, overflow: "hidden", backgroundColor: "#fff", borderWidth: 1, borderColor: "rgba(0,0,0,0.07)" },
  row:   {
    flexDirection: "row", alignItems: "center", paddingHorizontal: 16, paddingVertical: 12,
    borderBottomWidth: 1, borderBottomColor: "rgba(0,0,0,0.05)",
  },

  avatar:         { width: 40, height: 40, borderRadius: 10, marginRight: 12 },
  avatarFallback: { backgroundColor: "#e8e2d8", alignItems: "center", justifyContent: "center" },
  avatarLetter:   { fontSize: 16, fontWeight: "700", color: "#1a1a1a" },

  rowMid:    { flex: 1 },
  rowName:   { fontSize: 14, fontWeight: "700", color: "#1a1a1a" },
  rowSub:    { fontSize: 11, color: "#888", marginTop: 1 },
  rowNote:   { fontSize: 11, color: "#d97706", marginTop: 2, fontStyle: "italic" },
  rowHint:   { fontSize: 10, color: "#ccc", marginTop: 2 },

  rowRight:  { alignItems: "flex-end", gap: 2 },
  dot:       { width: 8, height: 8, borderRadius: 4 },
  rowStatus: { fontSize: 11, fontWeight: "700" },
  rowTime:   { fontSize: 11, color: "#aaa" },

  // Modals
  modalOverlay:  { flex: 1, justifyContent: "flex-end" },
  modalBackdrop: { ...StyleSheet.absoluteFillObject, backgroundColor: "rgba(0,0,0,0.4)" },
  modalBox: {
    backgroundColor: "#fff", borderTopLeftRadius: 28, borderTopRightRadius: 28,
    paddingHorizontal: 24, paddingBottom: 36, paddingTop: 16,
  },
  modalHandle: { width: 36, height: 4, borderRadius: 2, backgroundColor: "#e5e7eb", alignSelf: "center", marginBottom: 20 },
  modalTitle: { fontSize: 18, fontWeight: "800", color: "#1a1a1a", marginBottom: 4 },
  modalSub:   { fontSize: 13, color: "#888", marginBottom: 16 },

  existingNote:      { backgroundColor: "#fef9c3", borderRadius: 10, padding: 12, marginBottom: 12 },
  existingNoteLabel: { fontSize: 11, fontWeight: "700", color: "#a16207", marginBottom: 4 },
  existingNoteText:  { fontSize: 13, color: "#713f12" },

  noteInput: {
    backgroundColor: "#f5f1eb", borderRadius: 12, padding: 14,
    fontSize: 14, color: "#1a1a1a", minHeight: 90,
    textAlignVertical: "top", marginBottom: 16,
    borderWidth: 1, borderColor: "rgba(0,0,0,0.08)",
  },

  pickRow:       { flexDirection: "row", alignItems: "center", paddingVertical: 13, paddingHorizontal: 4, borderBottomWidth: 1, borderBottomColor: "rgba(0,0,0,0.05)" },
  pickRowActive: { backgroundColor: "#f0fdf4" },
  pickTxt:       { fontSize: 15, color: "#1a1a1a", fontWeight: "500" },
  pickAvatar:    { width: 36, height: 36, borderRadius: 9, marginRight: 10 },
  pickTeamTxt:   { fontSize: 11, color: "#888", marginTop: 2 },

  sendingOverlay: { ...StyleSheet.absoluteFillObject, backgroundColor: "#fff", zIndex: 20, alignItems: "center", justifyContent: "center", borderTopLeftRadius: 28, borderTopRightRadius: 28 },
  sendingTxt:     { fontSize: 18, fontWeight: "800", color: "#1a1a1a", marginTop: 18 },
  sendingSub:     { fontSize: 13, color: "#888", marginTop: 6, textAlign: "center", paddingHorizontal: 24 },

  xferFromCard:  { flexDirection: "row", alignItems: "center", backgroundColor: "#f5f1eb", borderRadius: 14, padding: 12, marginBottom: 12, gap: 10 },
  xferAvatarLg:  { width: 46, height: 46, borderRadius: 12 },
  xferFromName:  { fontSize: 15, fontWeight: "700", color: "#1a1a1a" },
  xferFromTeam:  { fontSize: 12, color: "#888", marginTop: 2 },
  xferToLabel:   { fontSize: 12, fontWeight: "700", color: "#888", letterSpacing: 0.8, textTransform: "uppercase", marginBottom: 6 },

  teamIconBox:   { width: 32, height: 32, borderRadius: 8, backgroundColor: "#f5f1eb", alignItems: "center", justifyContent: "center", marginRight: 10 },

  modalActions: { flexDirection: "row", gap: 10 },
  btnCancel:    { flex: 1, paddingVertical: 14, borderRadius: 14, backgroundColor: "#f5f1eb", alignItems: "center" },
  btnCancelTxt: { fontSize: 14, fontWeight: "700", color: "#666" },
  btnSave:      { flex: 2, paddingVertical: 14, borderRadius: 14, backgroundColor: "#1a1a1a", alignItems: "center" },
  btnSaveTxt:   { fontSize: 14, fontWeight: "700", color: "#fff" },
  btnDisabled:  { opacity: 0.4 },

  emptyTitle:    { fontSize: 17, fontWeight: "700", color: "#1a1a1a", marginTop: 16, marginBottom: 8, textAlign: "center" },
  emptySub:      { fontSize: 13, color: "#888", textAlign: "center", lineHeight: 18 },
  emptyList:     { padding: 24, alignItems: "center" },
  emptyListText: { fontSize: 13, color: "#aaa" },
});
