import { useSyncExternalStore } from 'react'
import { useLiveQuery } from 'dexie-react-hooks'
import { db } from '../db/db'
import { normalizePlant, tombstoneKey, type OptionItem, type Plant, type PlantPhoto, type Tombstone } from '../db/types'

/**
 * Manual cloud sync (Vercel Blob), modelled on ../西洋藝術史 but only runs when the user presses the button.
 *
 * - A passphrase is stretched with PBKDF2 into an id (cloud file name, doubles as access token) and an AES-GCM key.
 *   Only the derived values are stored on the device; the server only ever sees ciphertext.
 * - Plants (without photo bytes), options and tombstones go in one gzipped+encrypted file (/api/sync, ETag-locked).
 *   Each photo is encrypted and stored once under its own id (/api/photo); photo ids never change.
 * - One sync = pull → merge (per record, larger `changedAt` wins; a tombstone wins if not older than the record)
 *   → upload any new photos → push the merged data → delete cloud photos nothing references any more.
 */

const API = '/api/sync'
const PHOTO_API = '/api/photo'
const ETAG = 'x-sync-etag'
const SALT = 'plant-notebook-sync-v1'
const ITERATIONS = 310_000
const FORMAT = 'plant-notebook/sync'
const META_KEY = 'sync'

export interface SyncCreds {
  id: string
  key: string
}

interface SyncMeta {
  creds: SyncCreds
  etag: string | null
  lastSyncAt: number
  /** Photo ids known to exist in the cloud (uploaded or downloaded by this device). */
  uploadedPhotos: string[]
}

type SyncPhoto = Omit<PlantPhoto, 'blob'>
type SyncPlant = Omit<Plant, 'photos'> & { photos: SyncPhoto[] }

interface SyncFile {
  format: typeof FORMAT
  version: 1
  plants: SyncPlant[]
  options: OptionItem[]
  tombstones: Tombstone[]
}

export interface SyncResult {
  created: boolean
  pulledNew: number
  pulledUpdated: number
  deleted: number
  pushed: boolean
}

// ─── Crypto ────────────────────────────────────────────────

const enc = new TextEncoder()
const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')
const toB64 = (b: Uint8Array) => btoa(String.fromCharCode(...b))
const fromB64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0))

export const normalizePass = (pass: string) => pass.normalize('NFKC').trim()

async function deriveCreds(pass: string): Promise<SyncCreds> {
  const base = await crypto.subtle.importKey('raw', enc.encode(normalizePass(pass)), 'PBKDF2', false, ['deriveBits'])
  const bits = new Uint8Array(
    await crypto.subtle.deriveBits({ name: 'PBKDF2', salt: enc.encode(SALT), iterations: ITERATIONS, hash: 'SHA-256' }, base, 512),
  )
  return { id: hex(bits.slice(0, 32)), key: toB64(bits.slice(32)) }
}

const aesKey = (c: SyncCreds) => crypto.subtle.importKey('raw', fromB64(c.key), 'AES-GCM', false, ['encrypt', 'decrypt'])

async function pipe(bytes: BufferSource, t: CompressionStream | DecompressionStream) {
  return new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(t)).arrayBuffer())
}

async function encryptBytes(c: SyncCreds, plain: Uint8Array) {
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await aesKey(c), plain as BufferSource))
  const out = new Uint8Array(iv.length + ct.length)
  out.set(iv)
  out.set(ct, iv.length)
  return out
}

async function decryptBytes(c: SyncCreds, buf: ArrayBuffer) {
  const b = new Uint8Array(buf)
  try {
    return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b.slice(0, 12) }, await aesKey(c), b.slice(12)))
  } catch {
    throw new Error('雲端資料無法解密（同步密語不符或資料損毀）')
  }
}

/** Photo payload: [type length 1 byte][type][image bytes], encrypted as a whole so the server can't see the type. */
function packPhoto(type: string, bytes: Uint8Array) {
  const t = enc.encode((type || 'image/jpeg').slice(0, 64))
  const out = new Uint8Array(1 + t.length + bytes.length)
  out[0] = t.length
  out.set(t, 1)
  out.set(bytes, 1 + t.length)
  return out
}

function unpackPhoto(b: Uint8Array) {
  const n = b[0]
  return new Blob([b.slice(1 + n) as BlobPart], { type: new TextDecoder().decode(b.slice(1, 1 + n)) })
}

// ─── Network ───────────────────────────────────────────────

/** `vite` dev server answers unknown paths with index.html, so check we really reached the function. */
function assertFunctionResponse(res: Response) {
  if ((res.headers.get('content-type') ?? '').includes('text/html')) {
    throw new Error('找不到同步服務（本機開發請改用 vercel dev）')
  }
}

type Pulled = { kind: 'missing' } | { kind: 'unchanged' } | { kind: 'data'; data: SyncFile; etag: string }

async function pull(c: SyncCreds, etag: string | null): Promise<Pulled> {
  const res = await fetch(`${API}?id=${c.id}`, { cache: 'no-store', headers: etag ? { [ETAG]: etag } : {} })
  assertFunctionResponse(res)
  if (res.status === 404) return { kind: 'missing' }
  if (res.status === 204) return { kind: 'unchanged' }
  if (!res.ok) throw new Error(`雲端讀取失敗（${res.status}）`)
  const plain = await decryptBytes(c, await res.arrayBuffer())
  const data = JSON.parse(new TextDecoder().decode(await pipe(plain as BufferSource, new DecompressionStream('gzip')))) as SyncFile
  if (data.format !== FORMAT) throw new Error('雲端資料格式不正確')
  if (data.version > 1) throw new Error('雲端資料來自較新版本的 App，請先更新 App')
  return { kind: 'data', data, etag: res.headers.get(ETAG) ?? '' }
}

async function downloadPhoto(c: SyncCreds, photoId: string): Promise<Blob | null> {
  const res = await fetch(`${PHOTO_API}?id=${c.id}&p=${encodeURIComponent(photoId)}`, { cache: 'no-store' })
  assertFunctionResponse(res)
  if (res.status === 404) return null
  if (!res.ok) throw new Error(`照片下載失敗（${res.status}）`)
  return unpackPhoto(await decryptBytes(c, await res.arrayBuffer()))
}

async function uploadPhoto(c: SyncCreds, photoId: string, blob: Blob) {
  const body = await encryptBytes(c, packPhoto(blob.type, new Uint8Array(await blob.arrayBuffer())))
  const res = await fetch(`${PHOTO_API}?id=${c.id}&p=${encodeURIComponent(photoId)}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/octet-stream' },
    body,
  })
  assertFunctionResponse(res)
  if (!res.ok) throw new Error(`照片上傳失敗（${res.status}）`)
}

async function deletePhoto(c: SyncCreds, photoId: string) {
  const res = await fetch(`${PHOTO_API}?id=${c.id}&p=${encodeURIComponent(photoId)}`, { method: 'DELETE' })
  return res.ok || res.status === 404
}

// ─── Merge ─────────────────────────────────────────────────

interface MergeOutcome {
  pulledNew: number
  pulledUpdated: number
  deleted: number
  /** The cloud copy lacks something this device has, so a push is needed. */
  stale: boolean
  /** Largest changedAt/deletedAt in the cloud file (guards against devices whose clocks run ahead). */
  remoteMax: number
}

interface Versioned {
  id: string
  changedAt: number
}

/**
 * Decides, per record id, which side wins. Returns remote records to write locally, local ids to delete,
 * and the final tombstone set for this table.
 */
function plan<T extends Versioned>(table: Tombstone['table'], local: T[], remote: T[], localTombs: Tombstone[], remoteTombs: Tombstone[]) {
  const L = new Map(local.map((r) => [r.id, r]))
  const R = new Map(remote.map((r) => [r.id, r]))
  const lt = new Map(localTombs.filter((t) => t.table === table).map((t) => [t.id, t.deletedAt]))
  const rt = new Map(remoteTombs.filter((t) => t.table === table).map((t) => [t.id, t.deletedAt]))
  const ids = new Set([...L.keys(), ...R.keys(), ...lt.keys(), ...rt.keys()])

  const toPut: T[] = []
  const toDelete: { id: string; deletedAt: number }[] = []
  const keepTombs: Tombstone[] = []
  const dropTombs: string[] = []
  let stale = false

  for (const id of ids) {
    const l = L.get(id)
    const r = R.get(id)
    const tomb = Math.max(lt.get(id) ?? -1, rt.get(id) ?? -1)
    const newest = Math.max(l?.changedAt ?? -1, r?.changedAt ?? -1)

    if (tomb >= 0 && tomb >= newest) {
      // Deleted, and the deletion is not older than any edit.
      if (l) toDelete.push({ id, deletedAt: tomb })
      if (r || (rt.get(id) ?? -1) < tomb) stale = true
      keepTombs.push({ key: tombstoneKey(table, id), table, id, deletedAt: tomb })
      continue
    }
    // The record survives; forget any older deletion.
    if (lt.has(id)) dropTombs.push(tombstoneKey(table, id))
    if (rt.has(id)) stale = true
    if (r && (!l || r.changedAt > l.changedAt)) toPut.push(r)
    if (l && (!r || l.changedAt > r.changedAt)) stale = true
  }
  return { toPut, toDelete, keepTombs, dropTombs, stale, isNew: (id: string) => !L.has(id) }
}

async function mergeRemote(c: SyncCreds, remote: SyncFile, meta: SyncMeta): Promise<MergeOutcome> {
  const [lp, lo, lt] = await Promise.all([db.plants.toArray(), db.options.toArray(), db.tombstones.toArray()])
  const remotePlants = remote.plants.map((p) => normalizePlant(p as unknown as Plant) as unknown as SyncPlant)
  const pp = plan('plants', lp as unknown as SyncPlant[], remotePlants, lt, remote.tombstones)
  const op = plan('options', lo, remote.options.map((o) => ({ ...o, changedAt: o.changedAt ?? 0 })), lt, remote.tombstones)

  // Attach photo bytes: reuse blobs already on this device, download the rest.
  const localBlobs = new Map(lp.flatMap((p) => p.photos.map((ph) => [ph.id, ph.blob] as const)))
  // The device that pushed this file deleted every cloud photo the file doesn't reference. So a photo it doesn't
  // reference may be gone (e.g. that device deleted a plant this device then edited, bringing it back): forget it
  // was uploaded so the next push re-uploads it if a plant here still uses it.
  const remoteRefs = new Set(remote.plants.flatMap((p) => p.photos.map((ph) => ph.id)))
  const uploaded = new Set(meta.uploadedPhotos.filter((id) => remoteRefs.has(id)))
  const plantsToPut: Plant[] = []
  for (const sp of pp.toPut) {
    const photos: PlantPhoto[] = []
    for (const ph of sp.photos) {
      let blob = localBlobs.get(ph.id) ?? null
      if (!blob) {
        blob = await downloadPhoto(c, ph.id)
        if (blob) {
          localBlobs.set(ph.id, blob)
          uploaded.add(ph.id)
        }
      }
      if (blob) photos.push({ ...ph, blob }) // a photo missing from the cloud is dropped rather than failing the sync
    }
    const coverPhotoId = photos.some((ph) => ph.id === sp.coverPhotoId) ? sp.coverPhotoId : (photos[0]?.id ?? null)
    plantsToPut.push({ ...sp, photos, coverPhotoId })
  }
  meta.uploadedPhotos = [...uploaded]

  let pulledNew = 0
  let pulledUpdated = 0
  let deleted = 0
  await db.transaction('rw', db.plants, db.options, db.tombstones, async () => {
    // Re-check against the current row: the user may have edited something while photos were downloading.
    for (const p of plantsToPut) {
      const cur = await db.plants.get(p.id)
      if (cur && cur.changedAt >= p.changedAt) continue
      await db.plants.put(p)
      if (pp.isNew(p.id)) pulledNew++
      else pulledUpdated++
    }
    for (const o of op.toPut) {
      const cur = await db.options.get(o.id)
      if (!cur || cur.changedAt < o.changedAt) await db.options.put(o)
    }
    for (const { id, deletedAt } of pp.toDelete) {
      const cur = await db.plants.get(id)
      if (cur && cur.changedAt <= deletedAt) {
        await db.plants.delete(id)
        deleted++
      }
    }
    for (const { id, deletedAt } of op.toDelete) {
      const cur = await db.options.get(id)
      if (cur && cur.changedAt <= deletedAt) await db.options.delete(id)
    }
    await db.tombstones.bulkPut([...pp.keepTombs, ...op.keepTombs])
    await db.tombstones.bulkDelete([...pp.dropTombs, ...op.dropTombs])
  })
  const remoteMax = Math.max(
    0,
    ...remote.plants.map((p) => p.changedAt ?? 0),
    ...remote.options.map((o) => o.changedAt ?? 0),
    ...remote.tombstones.map((t) => t.deletedAt),
  )
  return { pulledNew, pulledUpdated, deleted, stale: pp.stale || op.stale, remoteMax }
}

/**
 * Two devices can each create an option with the same name (e.g. both AI-import a new habitat).
 * Keep the smallest id — every device picks the same one — and repoint plants at it. Returns true if anything changed.
 */
async function dedupeOptions(): Promise<boolean> {
  return db.transaction('rw', db.plants, db.options, db.tombstones, async () => {
    const groups = new Map<string, OptionItem[]>()
    for (const o of await db.options.toArray()) {
      const k = `${o.listKey}\u0000${o.name.trim()}`
      groups.set(k, [...(groups.get(k) ?? []), o])
    }
    const now = Date.now()
    let changed = false
    for (const group of groups.values()) {
      if (group.length < 2) continue
      group.sort((a, b) => (a.id < b.id ? -1 : 1))
      const [keep, ...dupes] = group
      for (const d of dupes) {
        await db.plants.where('typeId').equals(d.id).modify({ typeId: keep.id, changedAt: now })
        await db.plants
          .where('environmentIds')
          .equals(d.id)
          .modify((p) => {
            p.environmentIds = [...new Set(p.environmentIds.map((e) => (e === d.id ? keep.id : e)))]
            p.changedAt = now
          })
        await db.options.delete(d.id)
        await db.tombstones.put({ key: tombstoneKey('options', d.id), table: 'options', id: d.id, deletedAt: now })
        changed = true
      }
    }
    return changed
  })
}

// ─── Local state ───────────────────────────────────────────

async function readMeta(): Promise<SyncMeta | undefined> {
  return (await db.meta.get(META_KEY))?.value as SyncMeta | undefined
}

const writeMeta = (meta: SyncMeta) => db.meta.put({ key: META_KEY, value: meta })

async function countPending(since: number) {
  const [p, o, t] = await Promise.all([
    db.plants.filter((x) => x.changedAt > since).count(),
    db.options.filter((x) => x.changedAt > since).count(),
    db.tombstones.where('deletedAt').above(since).count(),
  ])
  return p + o + t
}

let running: Promise<SyncResult> | null = null
const listeners = new Set<() => void>()
const setRunning = (p: Promise<SyncResult> | null) => {
  running = p
  listeners.forEach((l) => l())
}

/** True while a sync is in progress (shared by every sync button). */
export function useSyncRunning() {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l)
      return () => listeners.delete(l)
    },
    () => running !== null,
  )
}

export interface SyncInfo {
  linked: boolean
  lastSyncAt: number
  /** Local changes not yet in the cloud. */
  pending: number
}

export function useSyncInfo(): SyncInfo | undefined {
  return useLiveQuery(async () => {
    const meta = await readMeta()
    if (!meta) return { linked: false, lastSyncAt: 0, pending: 0 }
    return { linked: true, lastSyncAt: meta.lastSyncAt, pending: await countPending(meta.lastSyncAt) }
  }, [])
}

// ─── Public API ────────────────────────────────────────────

/** Derives credentials and reports whether the cloud already holds data for them. Nothing is saved yet. */
export async function checkPassphrase(pass: string): Promise<{ creds: SyncCreds; exists: boolean }> {
  if (!navigator.onLine) throw new Error('目前離線，無法連結')
  const creds = await deriveCreds(pass)
  return { creds, exists: (await pull(creds, null)).kind !== 'missing' }
}

export async function linkSync(creds: SyncCreds) {
  await writeMeta({ creds, etag: null, lastSyncAt: 0, uploadedPhotos: [] })
}

/** Forgets the credentials on this device only; local plants stay. */
export async function unlinkSync() {
  await db.meta.delete(META_KEY)
}

/** Pull → merge → push. Concurrent calls share the run in progress. */
export function runSync(): Promise<SyncResult> {
  if (running) return running
  const p = doSync().finally(() => setRunning(null))
  setRunning(p)
  return p
}

async function doSync(): Promise<SyncResult> {
  const meta = await readMeta()
  if (!meta) throw new Error('尚未設定雲端同步')
  if (!navigator.onLine) throw new Error('目前離線，無法同步')
  const c = meta.creds
  const result: SyncResult = { created: false, pulledNew: 0, pulledUpdated: 0, deleted: 0, pushed: false }

  for (let attempt = 0; attempt < 3; attempt++) {
    const startedAt = Date.now()
    const pulled = await pull(c, meta.etag)
    let stale = pulled.kind === 'missing'
    let remoteMax = 0
    if (pulled.kind === 'missing') meta.uploadedPhotos = [] // nothing in the cloud: every photo must be uploaded
    if (pulled.kind === 'data') {
      const m = await mergeRemote(c, pulled.data, meta)
      result.pulledNew += m.pulledNew
      result.pulledUpdated += m.pulledUpdated
      result.deleted += m.deleted
      stale = m.stale
      remoteMax = m.remoteMax
      meta.etag = pulled.etag
    }
    if (await dedupeOptions()) stale = true
    // "unchanged" means the cloud still holds exactly what this device last pushed or pulled.
    if (!stale && pulled.kind === 'unchanged') stale = (await countPending(meta.lastSyncAt)) > 0

    if (!stale) {
      // Edits made after startedAt stay pending for the next sync.
      meta.lastSyncAt = Math.max(meta.lastSyncAt, startedAt, remoteMax)
      await writeMeta(meta)
      return result
    }

    // Snapshot the data, upload its photos first so the cloud never references a photo it lacks, then push.
    const snapshotAt = Date.now()
    const [plants, options, tombstones] = await Promise.all([db.plants.toArray(), db.options.toArray(), db.tombstones.toArray()])
    const uploaded = new Set(meta.uploadedPhotos)
    for (const p of plants) {
      for (const ph of p.photos) {
        if (uploaded.has(ph.id)) continue
        await uploadPhoto(c, ph.id, ph.blob)
        uploaded.add(ph.id)
        meta.uploadedPhotos = [...uploaded]
        await writeMeta(meta) // progress survives an interrupted sync
      }
    }

    const file: SyncFile = {
      format: FORMAT,
      version: 1,
      plants: plants.map((p) => ({ ...p, photos: p.photos.map(({ blob: _b, ...ph }) => ph) })),
      options,
      tombstones,
    }
    const body = await encryptBytes(c, await pipe(enc.encode(JSON.stringify(file)), new CompressionStream('gzip')))
    const res = await fetch(`${API}?id=${c.id}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/octet-stream', ...(pulled.kind !== 'missing' && meta.etag ? { [ETAG]: meta.etag } : {}) },
      body,
    })
    assertFunctionResponse(res)
    if (res.status === 412) {
      // Another device pushed in between: pull its version and merge again.
      meta.etag = null
      continue
    }
    if (res.status === 413) throw new Error('資料太大，無法上傳')
    if (!res.ok) throw new Error(`雲端寫入失敗（${res.status}）`)
    meta.etag = ((await res.json()) as { etag: string }).etag
    const snapshotMax = Math.max(0, ...plants.map((p) => p.changedAt), ...options.map((o) => o.changedAt), ...tombstones.map((t) => t.deletedAt))
    meta.lastSyncAt = Math.max(snapshotAt, snapshotMax)
    result.created = pulled.kind === 'missing'
    result.pushed = true

    // Photos that no pushed plant references any more are removed from the cloud.
    const referenced = new Set(plants.flatMap((p) => p.photos.map((ph) => ph.id)))
    for (const id of [...uploaded]) {
      if (!referenced.has(id) && (await deletePhoto(c, id))) uploaded.delete(id)
    }
    meta.uploadedPhotos = [...uploaded]
    await writeMeta(meta)
    return result
  }
  throw new Error('雲端資料正被其他裝置更新，請稍後再試')
}

export function describeSyncResult(r: SyncResult): string {
  if (r.created) return '已建立雲端資料並上傳'
  const parts: string[] = []
  if (r.pulledNew) parts.push(`新增 ${r.pulledNew} 筆`)
  if (r.pulledUpdated) parts.push(`更新 ${r.pulledUpdated} 筆`)
  if (r.deleted) parts.push(`刪除 ${r.deleted} 筆`)
  if (parts.length) return `同步完成：從雲端${parts.join('、')}${r.pushed ? '，並上傳本機修改' : ''}`
  return r.pushed ? '同步完成：已上傳本機修改' : '已是最新，無需同步'
}
