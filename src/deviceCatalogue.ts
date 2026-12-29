import type { BigIntStats } from 'node:fs';
import { renameSync } from 'node:fs';
import { lstat, mkdir, open, realpath, unlink } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';

export const validAccessoryId = (s: unknown): s is string => typeof s === 'string' && s.length === 36
  && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(s);

type Device = { accessoryId: string; displayName: string };
type Snapshot = { version: 1; generation: string; observedAt: number; complete: boolean; devices: Device[]; unavailable: Device[]; writer: number };
type Binding = { username: unknown; password: unknown; _bridge?: unknown; fork?: boolean };
const filename = 'device-catalogue-v1.json';
const privateDir = (root: string) => join(root, '.homebridge-toniebox');
const unavailable = () => new Error('Device list unavailable');
const stats = (file: string) => lstat(file, { bigint: true });

function privateOwner(s: BigIntStats) {
  return process.platform === 'win32' || (s.uid === BigInt(process.getuid!()) && (s.mode & 0o077n) === 0n);
}

// Local, regular files only. Refuse low-resolution filesystems and changes across either read.
// This is a generation of a local file, not a portable proof of an account after a backup restore.
function generation(s: BigIntStats): string {
  if (!s.isFile() || s.nlink !== 1n || !s.dev || !s.ino || !s.birthtimeNs || !s.ctimeNs || !s.mtimeNs
    || !(s.ctimeNs % 1000000000n || s.mtimeNs % 1000000000n)) {
    throw unavailable();
  }
  return [s.dev, s.ino, s.size, s.birthtimeNs, s.ctimeNs, s.mtimeNs].join(':');
}

async function read(file: string, limit: number, restricted = false) {
  const s = await stats(file);
  const key = generation(s);
  if (s.size > BigInt(limit) || (restricted && !privateOwner(s))) {
    throw unavailable();
  }
  const handle = await open(file, 'r');
  try {
    if (generation(await handle.stat({ bigint: true })) !== key) {
      throw unavailable();
    }
    const buffer = Buffer.alloc(Number(s.size) + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead !== Number(s.size) || generation(await handle.stat({ bigint: true })) !== key || generation(await stats(file)) !== key) {
      throw unavailable();
    }
    const text = new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, bytesRead));
    return { key, text };
  } finally {
    await handle.close();
  }
}

function child(block: Binding): string {
  if (block._bridge === undefined) {
    return '';
  }
  const name = (block._bridge as { username?: unknown })?.username;
  if (typeof name !== 'string' || !/^([a-f0-9]{2}:){5}[a-f0-9]{2}$/i.test(name)) {
    throw unavailable();
  }
  return name.toUpperCase();
}

async function saved(root: string, file: string, active?: Binding) {
  if (!isAbsolute(root) || resolve(file) !== join(root, 'config.json') || await realpath(root) !== resolve(root)) {
    throw unavailable();
  }
  const first = await read(file, 4 * 1024 * 1024);
  const { platforms } = JSON.parse(first.text);
  const rows = platforms.filter((p: { platform?: string }) => p?.platform === 'Toniebox' || p?.platform === 'homebridge-toniebox.Toniebox');
  const row = rows[0];
  if (rows.length !== 1 || typeof row.username !== 'string' || !row.username.trim() || typeof row.password !== 'string' || !row.password
    || (active && (active.username !== row.username || active.password !== row.password))) {
    throw unavailable();
  }
  const target = child(row);
  if (active && (active.fork ? !target || (active._bridge !== undefined && child(active) !== target) : child(active) !== target)) {
    throw unavailable();
  }
  const second = await read(file, 4 * 1024 * 1024);
  if (first.key !== second.key || first.text !== second.text) {
    throw unavailable();
  }
  const configured = new Set<string>();
  if (active && Array.isArray(row.devices) && row.devices.length <= 100) {
    for (const record of row.devices) {
      if (validAccessoryId(record?.accessoryId)) {
        configured.add(record.accessoryId.toLowerCase());
      }
    }
  }
  return { key: first.key, configured };
}

function checked(devices: Device[]): Device[] {
  if (!Array.isArray(devices) || !devices.length || devices.length > 100) {
    throw unavailable();
  }
  const ids = new Set<string>();
  return devices.map(d => {
    if (!d || Object.keys(d).length !== 2 || !validAccessoryId(d.accessoryId) || ids.has(d.accessoryId.toLowerCase())
      || typeof d.displayName !== 'string' || !d.displayName.trim() || d.displayName.length > 64
      || /[\p{Cc}\p{Cf}]/u.test(d.displayName)) {
      throw unavailable();
    }
    const accessoryId = d.accessoryId.toLowerCase();
    ids.add(accessoryId);
    return { accessoryId, displayName: d.displayName };
  });
}

async function directory(root: string) {
  const dir = privateDir(root);
  const s = await stats(dir);
  if (!s.isDirectory() || !privateOwner(s) || await realpath(dir) !== resolve(dir)) {
    throw unavailable();
  }
  return dir;
}

async function previous(dir: string, key: string): Promise<Snapshot> {
  // An atomic rename can invalidate the open handle's generation during the read.
  // Allow one fresh snapshot of the private file, never a different configuration generation.
  const snapshot = () => read(join(dir, filename), 65536, true);
  const { text } = await snapshot().catch(snapshot);
  const data = JSON.parse(text);
  const legacy = data?.version === 1 && Object.keys(data).length === 5 && !('writer' in data) && !('unavailable' in data);
  if (data?.version !== 1 || data.generation !== key || typeof data.complete !== 'boolean'
    || !Number.isSafeInteger(data.observedAt) || data.observedAt <= 0 || data.observedAt > Date.now() || JSON.stringify(data) !== text
    || (!legacy && (Object.keys(data).length !== 7 || !Array.isArray(data.unavailable)
      || !Number.isInteger(data.writer) || data.writer < 0 || data.writer > 0x7fffffff || data.complete !== (data.writer > 0)))) {
    throw unavailable();
  }
  const devices = checked(data.devices);
  const all = checked([...devices, ...(legacy ? [] : data.unavailable)]);
  return { ...data, devices, unavailable: all.slice(devices.length), complete: !legacy && data.complete, writer: legacy ? 0 : data.writer };
}

// A persisted success alone is historical. Signal zero only probes process existence.
// Never use this advisory observation for permissions or account attribution.
function present(pid: number) {
  try {
    return pid > 0 && process.kill(pid, 0);
  } catch {
    return false;
  }
}

// The UI process never receives backend authority. Return only a detached, bounded projection.
export async function readCatalogue(root: string, file: string) {
  try {
    const { key } = await saved(root, file);
    const data = await previous(await directory(root), key);
    if (key === (await saved(root, file)).key) {
      const { devices, unavailable } = data;
      return { devices, unavailable, complete: data.complete && present(data.writer) };
    }
  } catch { /* No exception text, configuration or identifiers in diagnostics. */ }
  return { devices: [], complete: false };
}

export class DeviceCatalogue {
  readonly #root: string;
  readonly #file: string;
  readonly #binding: Promise<Awaited<ReturnType<typeof saved>> | undefined>;
  #revision = 0;
  #closed = false;
  #last = '';
  #requested?: string;
  #pending = Promise.resolve();

  constructor(root: string, file: string, active: Binding) {
    this.#root = root;
    this.#file = file;
    this.#binding = saved(root, file, structuredClone(active)).catch(() => undefined);
    void this.update();
  }

  // Retain the last good rows for historical presentation during degraded discovery.
  update(devices?: Device[]): Promise<void> {
    if (this.#closed) {
      return this.#pending;
    }
    let rows: Device[] | undefined;
    try {
      rows = devices && checked(devices);
    } catch { /* Mark previous data as historical. */ }
    const state = JSON.stringify(rows ?? null);
    if (this.#requested === state || (!this.#requested && this.#last === state)) {
      return this.#pending;
    }
    this.#requested = state;
    const revision = ++this.#revision;
    this.#pending = this.#pending.then(async () => {
      const binding = await this.#binding;
      if (!binding || this.#revision !== revision || this.#last === state || (await saved(this.#root, this.#file)).key !== binding.key) {
        return;
      }
      const { key, configured } = binding;
      await mkdir(privateDir(this.#root), { recursive: true, mode: 0o700 });
      const dir = await directory(this.#root);
      const prior = await previous(dir, key).catch(() => undefined);
      let data: Snapshot;
      if (rows) {
        // Only retain a configured device that was actually observed in this exact saved generation.
        const current = new Set(rows.map(d => d.accessoryId));
        const absent = prior ? [...prior.devices, ...prior.unavailable]
          .filter(d => configured.has(d.accessoryId) && !current.has(d.accessoryId)) : [];
        data = { version: 1, generation: key, observedAt: Date.now(), complete: true, writer: process.pid, devices: rows,
          unavailable: rows.length + absent.length <= 100 ? absent : [] };
      } else {
        if (!prior || !prior.complete || (this.#closed && prior.writer !== process.pid)) {
          return;
        }
        data = { ...prior, complete: false, writer: 0 };
      }
      const tmp = join(dir, randomUUID() + '.tmp');
      const handle = await open(tmp, 'wx', 0o600);
      try {
        try {
          await handle.writeFile(JSON.stringify(data));
        } finally {
          await handle.close();
        }
        if (key === (await saved(this.#root, this.#file)).key && dir === await directory(this.#root) && this.#revision === revision) {
          // No await between the final lifetime check and the atomic replacement.
          renameSync(tmp, join(dir, filename));
          this.#last = state;
        }
      } finally {
        await unlink(tmp).catch(() => undefined);
      }
    }).catch(() => undefined).finally(() => {
      if (this.#revision === revision) {
        this.#requested = undefined;
      }
    });
    return this.#pending;
  }

  stop(): Promise<void> {
    // Supersede any pending complete publication with a historical-only snapshot.
    const done = this.update();
    this.#closed = true;
    return done;
  }
}
