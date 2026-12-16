import AsyncStorage from "@react-native-async-storage/async-storage";
import { registerCheckin, CheckinType } from "./api";

const QUEUE_KEY = "dclock_offline_checkins_v1";

export interface QueuedCheckin {
  client_id: string;
  employee_id: number;
  type: CheckinType;
  lat: number | null;
  lng: number | null;
  photo: string | null;
  client_timestamp: string;
  attempts: number;
}

async function readQueue(): Promise<QueuedCheckin[]> {
  try {
    const raw = await AsyncStorage.getItem(QUEUE_KEY);
    return raw ? JSON.parse(raw) : [];
  } catch {
    return [];
  }
}

async function writeQueue(items: QueuedCheckin[]): Promise<void> {
  try {
    await AsyncStorage.setItem(QUEUE_KEY, JSON.stringify(items));
  } catch {}
}

// Determinista por minuto (no aleatorio): si el mismo empleado reintenta la MISMA
// accion dentro del mismo minuto (reintento manual tras un timeout que en realidad
// si llego a registrarse del otro lado, doble tap, etc.) el client_id sale igual y
// el servidor lo deduplica en vez de crear una checada repetida.
export function makeClientId(employee_id: number, type: string): string {
  const minuteBucket = Math.floor(Date.now() / 60000);
  return `${employee_id}-${type}-${minuteBucket}`;
}

export async function enqueueCheckin(item: {
  employee_id: number;
  type: CheckinType;
  lat: number | null;
  lng: number | null;
  photo: string | null;
  client_timestamp: string;
  client_id?: string;
}): Promise<void> {
  const queue = await readQueue();
  // Si ya se genero un client_id para un intento online que truena en timeout,
  // se reusa el mismo aqui — asi el servidor lo deduplica si ese intento
  // original en realidad si llego a registrarse del otro lado.
  const client_id = item.client_id || makeClientId(item.employee_id, item.type);
  queue.push({ ...item, client_id, attempts: 0 });
  await writeQueue(queue);
}

export async function getQueueCount(employee_id?: number): Promise<number> {
  const queue = await readQueue();
  return employee_id == null ? queue.length : queue.filter(q => q.employee_id === employee_id).length;
}

let flushing = false;

// Errores que el servidor manda cuando la checada en si ya no es valida (no un problema
// de red): reintentar una y otra vez nunca la va a arreglar, solo se quedaria atorada
// en la cola para siempre. "estado_desactualizado" pasa cuando otra checada (de otro
// dispositivo, o una que si llego mientras esta estaba encolada) ya cambio el ultimo
// tipo registrado ese dia del lado del servidor.
const PERMANENT_REJECTION_CODES = ["estado_desactualizado", "tipo_invalido", "Empleado no encontrado"];

// Intenta subir cada checada pendiente. Las que fallen por conexion se quedan en la cola
// para el proximo intento; las que el servidor rechaza de forma permanente se descartan
// (ya no corresponden a nada valido); las que se suben se eliminan.
export async function flushQueue(): Promise<{ synced: number; remaining: number; dropped: number }> {
  if (flushing) return { synced: 0, remaining: (await readQueue()).length, dropped: 0 };
  flushing = true;
  try {
    const queue = await readQueue();
    if (queue.length === 0) return { synced: 0, remaining: 0, dropped: 0 };

    const stillPending: QueuedCheckin[] = [];
    let synced = 0, dropped = 0;
    for (const item of queue) {
      try {
        await registerCheckin(item.employee_id, item.type, item.lat, item.lng, item.photo, item.client_id, item.client_timestamp);
        synced++;
      } catch (e: any) {
        if (PERMANENT_REJECTION_CODES.includes(e?.message)) { dropped++; continue; }
        stillPending.push({ ...item, attempts: item.attempts + 1 });
      }
    }
    await writeQueue(stillPending);
    return { synced, remaining: stillPending.length, dropped };
  } finally {
    flushing = false;
  }
}
