import AsyncStorage from "@react-native-async-storage/async-storage";
import { registerCheckin } from "./api";

const QUEUE_KEY = "dclock_offline_checkins_v1";

export interface QueuedCheckin {
  client_id: string;
  employee_id: number;
  type: "in" | "out";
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

function makeClientId(employee_id: number): string {
  return `${employee_id}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

export async function enqueueCheckin(item: {
  employee_id: number;
  type: "in" | "out";
  lat: number | null;
  lng: number | null;
  photo: string | null;
  client_timestamp: string;
}): Promise<void> {
  const queue = await readQueue();
  queue.push({ ...item, client_id: makeClientId(item.employee_id), attempts: 0 });
  await writeQueue(queue);
}

export async function getQueueCount(employee_id?: number): Promise<number> {
  const queue = await readQueue();
  return employee_id == null ? queue.length : queue.filter(q => q.employee_id === employee_id).length;
}

let flushing = false;

// Intenta subir cada checada pendiente. Las que sigan fallando (sin conexion) se quedan
// en la cola para el proximo intento; las que se suben se eliminan.
export async function flushQueue(): Promise<{ synced: number; remaining: number }> {
  if (flushing) return { synced: 0, remaining: (await readQueue()).length };
  flushing = true;
  try {
    const queue = await readQueue();
    if (queue.length === 0) return { synced: 0, remaining: 0 };

    const stillPending: QueuedCheckin[] = [];
    let synced = 0;
    for (const item of queue) {
      try {
        await registerCheckin(item.employee_id, item.type, item.lat, item.lng, item.photo, item.client_id, item.client_timestamp);
        synced++;
      } catch {
        stillPending.push({ ...item, attempts: item.attempts + 1 });
      }
    }
    await writeQueue(stillPending);
    return { synced, remaining: stillPending.length };
  } finally {
    flushing = false;
  }
}
