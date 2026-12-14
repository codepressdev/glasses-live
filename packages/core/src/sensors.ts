import { SENSOR_MAX_KEYS, SENSOR_MAX_TOTAL_BYTES } from "@glasses-live/protocol";
import type { Clock } from "./clock.js";

export interface SensorReading {
  key: string;
  capturedAtMs: number;
  ttlMs?: number;
  data: Record<string, unknown>;
}

interface Entry extends SensorReading {
  bytes: number;
}

export interface SensorSnapshotEntry {
  capturedAtMs: number;
  ageMs: number;
  data: Record<string, unknown>;
}

export interface SensorStoreOptions {
  /** `capabilities.sensorIn`. When false every update is ignored. */
  enabled: boolean;
  clock: Clock;
  maxKeys?: number;
  maxBytes?: number;
}

const utf8 = new TextEncoder();

/**
 * Latest-value-per-key telemetry map. Entries expire `ttlMs` after capture;
 * the store holds at most 16 keys and 16 KB (oldest evicted first).
 */
export class SensorStore {
  private entries = new Map<string, Entry>();
  private total = 0;
  private version = 0;
  private readonly maxKeys: number;
  private readonly maxBytes: number;

  constructor(private readonly options: SensorStoreOptions) {
    this.maxKeys = options.maxKeys ?? SENSOR_MAX_KEYS;
    this.maxBytes = options.maxBytes ?? SENSOR_MAX_TOTAL_BYTES;
  }

  /** Monotonic counter bumped on every accepted change. */
  get revision(): number {
    return this.version;
  }

  get size(): number {
    this.purgeExpired();
    return this.entries.size;
  }

  get totalBytes(): number {
    return this.total;
  }

  /** Returns true when the reading was stored. */
  update(reading: SensorReading): boolean {
    if (!this.options.enabled) return false;
    if (this.isExpired(reading)) return false;
    const existing = this.entries.get(reading.key);
    if (existing && existing.capturedAtMs > reading.capturedAtMs) return false;
    const bytes = utf8.encode(JSON.stringify({ k: reading.key, d: reading.data })).length;
    if (bytes > this.maxBytes) return false;
    if (existing) this.remove(reading.key);
    this.purgeExpired();
    while (this.entries.size >= this.maxKeys || this.total + bytes > this.maxBytes) {
      const oldest = [...this.entries.values()].sort((a, b) => a.capturedAtMs - b.capturedAtMs)[0];
      if (!oldest) break;
      this.remove(oldest.key);
    }
    const entry: Entry = { key: reading.key, capturedAtMs: reading.capturedAtMs, data: reading.data, bytes };
    if (reading.ttlMs !== undefined) entry.ttlMs = reading.ttlMs;
    this.entries.set(reading.key, entry);
    this.total += bytes;
    this.version++;
    return true;
  }

  /** Non-expired readings, or undefined when there are none. */
  snapshot(): Record<string, SensorSnapshotEntry> | undefined {
    this.purgeExpired();
    if (this.entries.size === 0) return undefined;
    const now = this.options.clock.now();
    const out: Record<string, SensorSnapshotEntry> = {};
    for (const e of [...this.entries.values()].sort((a, b) => a.key.localeCompare(b.key))) {
      out[e.key] = { capturedAtMs: e.capturedAtMs, ageMs: Math.max(0, now - e.capturedAtMs), data: e.data };
    }
    return out;
  }

  /** Snapshot rendered as the text block attached to a model turn. */
  snapshotText(): string | undefined {
    const snap = this.snapshot();
    return snap ? `[device sensors] ${JSON.stringify(snap)}` : undefined;
  }

  clear(): void {
    this.entries.clear();
    this.total = 0;
    this.version++;
  }

  private isExpired(e: SensorReading): boolean {
    return e.ttlMs !== undefined && this.options.clock.now() > e.capturedAtMs + e.ttlMs;
  }

  private purgeExpired(): void {
    for (const e of this.entries.values()) if (this.isExpired(e)) this.remove(e.key);
  }

  private remove(key: string): void {
    const e = this.entries.get(key);
    if (!e) return;
    this.entries.delete(key);
    this.total -= e.bytes;
    this.version++;
  }
}
