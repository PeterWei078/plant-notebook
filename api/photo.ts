import { del, get, put } from '@vercel/blob'

/**
 * 使用者照片：瀏覽器端以同步金鑰加密後逐張存放（AES-GCM），伺服器看不到內容（含圖片類型）。
 * id = 同步密語推導出的 64 位 hex（兼存取憑證），p = 照片 id。
 */

const ID_RE = /^[0-9a-f]{64}$/
const P_RE = /^[A-Za-z0-9_-]{4,64}$/
const MAX_BYTES = 4 * 1024 * 1024

function pathOf(req: Request) {
  const u = new URL(req.url)
  const id = u.searchParams.get('id')
  const p = u.searchParams.get('p')
  return id && p && ID_RE.test(id) && P_RE.test(p) ? `photos/${id}/${p}.bin` : null
}

const bad = () => new Response('invalid id', { status: 400 })

export async function GET(req: Request) {
  const path = pathOf(req)
  if (!path) return bad()
  const r = await get(path, { access: 'private', useCache: false })
  if (!r) return new Response(null, { status: 404, headers: { 'cache-control': 'no-store' } })
  return new Response(r.stream, { headers: { 'content-type': 'application/octet-stream', 'cache-control': 'no-store' } })
}

export async function PUT(req: Request) {
  const path = pathOf(req)
  if (!path) return bad()
  const body = await req.arrayBuffer()
  if (body.byteLength === 0 || body.byteLength > MAX_BYTES) return new Response('bad size', { status: 413 })
  await put(path, Buffer.from(body), { access: 'private', contentType: 'application/octet-stream', allowOverwrite: true, cacheControlMaxAge: 60 })
  return Response.json({ ok: true }, { headers: { 'cache-control': 'no-store' } })
}

export async function DELETE(req: Request) {
  const path = pathOf(req)
  if (!path) return bad()
  await del(path)
  return new Response(null, { status: 204 })
}
