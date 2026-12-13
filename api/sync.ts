import { BlobError, BlobPreconditionFailedError, get, put } from '@vercel/blob'

/**
 * 雲端同步：只存放瀏覽器端加密後的資料（AES-GCM），伺服器看不到內容。
 * id 由同步密語推導（64 位 hex），同時作為存取憑證。
 * 寫入以 ETag 做樂觀鎖：x-sync-etag 不符回 412，用戶端重新拉取合併後再試。
 */

const ID_RE = /^[0-9a-f]{64}$/
const MAX_BYTES = 8 * 1024 * 1024
const ETAG = 'x-sync-etag'

const pathOf = (id: string) => `sync/${id}.bin`
// CDN 壓縮回應時會把 ETag 改成弱 ETag（W/"…"），因此只傳純值，收到時再補回引號
const bareEtag = (e: string) => e.replace(/^W\//, '').replace(/"/g, '')

function idOf(req: Request) {
  const id = new URL(req.url).searchParams.get('id')
  return id && ID_RE.test(id) ? id : null
}

const bad = () => new Response('invalid id', { status: 400 })

export async function GET(req: Request) {
  const id = idOf(req)
  if (!id) return bad()
  // 帶上次的 ETag 且雲端未變時回 204，不下載內容
  const tag = req.headers.get(ETAG)
  const r = await get(pathOf(id), { access: 'private', useCache: false, ...(tag ? { ifNoneMatch: `"${bareEtag(tag)}"` } : {}) })
  if (!r) return new Response(null, { status: 404, headers: { 'cache-control': 'no-store' } })
  if (r.statusCode === 304) return new Response(null, { status: 204, headers: { 'cache-control': 'no-store', [ETAG]: bareEtag(tag!) } })
  return new Response(r.stream, {
    headers: { 'content-type': 'application/octet-stream', 'cache-control': 'no-store', [ETAG]: bareEtag(r.blob.etag) },
  })
}

export async function PUT(req: Request) {
  const id = idOf(req)
  if (!id) return bad()
  const body = await req.arrayBuffer()
  if (body.byteLength === 0 || body.byteLength > MAX_BYTES) return new Response('bad size', { status: 413 })
  const tag = req.headers.get(ETAG)
  const ifMatch = tag ? `"${bareEtag(tag)}"` : null
  try {
    const b = await put(pathOf(id), Buffer.from(body), {
      access: 'private',
      contentType: 'application/octet-stream',
      cacheControlMaxAge: 60,
      // 沒帶 ETag 代表用戶端認為雲端尚無資料：已存在時不可覆蓋
      ...(ifMatch ? { ifMatch } : { allowOverwrite: false }),
    })
    return Response.json({ etag: bareEtag(b.etag) }, { headers: { 'cache-control': 'no-store' } })
  } catch (e) {
    if (e instanceof BlobPreconditionFailedError || (e instanceof BlobError && /exist/i.test(e.message))) {
      return new Response('conflict', { status: 412 })
    }
    throw e
  }
}
