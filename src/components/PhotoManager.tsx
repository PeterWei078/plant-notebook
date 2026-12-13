import { useEffect, useRef, useState } from 'react'
import { MAX_PHOTOS, PHOTO_LABELS, type PlantPhoto } from '../db/types'
import { compressImage } from '../utils/image'
import { generateId } from '../utils/id'
import { BlobImage } from './BlobImage'
import { Toast } from './Toast'

interface PhotoManagerProps {
  photos: PlantPhoto[]
  coverPhotoId: string | null
  onChange: (photos: PlantPhoto[], coverPhotoId: string | null) => void
}

/**
 * Up to MAX_PHOTOS representative photos; one of them is the cover.
 * The file input deliberately has no `capture` attribute — on iOS that would skip the photo-library option.
 * Images can also be pasted: the 貼上照片 button (Clipboard API; iOS shows its own 貼上 bubble first) or ⌘V/Ctrl+V
 * anywhere on the page. Every source goes through compressImage.
 */
export function PhotoManager({ photos, coverPhotoId, onChange }: PhotoManagerProps) {
  const inputRef = useRef<HTMLInputElement>(null)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [toast, setToast] = useState('')
  const effectiveCover = photos.some((p) => p.id === coverPhotoId) ? coverPhotoId : (photos[0]?.id ?? null)
  const selected = photos.find((p) => p.id === selectedId)

  async function addImages(images: Blob[]) {
    const room = MAX_PHOTOS - photos.length
    const accepted = images.slice(0, room)
    if (images.length > room) setToast(`最多 ${MAX_PHOTOS} 張照片，已略過 ${images.length - room} 張`)
    if (!accepted.length) return
    setBusy(true)
    try {
      const added: PlantPhoto[] = []
      for (const image of accepted) {
        try {
          added.push({ id: generateId(), blob: await compressImage(image), label: '' })
        } catch {
          setToast('有圖片無法讀取，已略過')
        }
      }
      if (!added.length) return
      const next = [...photos, ...added]
      onChange(next, effectiveCover ?? next[0].id)
      setSelectedId(added[0].id)
    } finally {
      setBusy(false)
    }
  }

  async function handleFiles(e: React.ChangeEvent<HTMLInputElement>) {
    const files = Array.from(e.target.files ?? [])
    e.target.value = ''
    await addImages(files)
  }

  async function pasteFromClipboard() {
    if (!navigator.clipboard?.read) {
      setToast('這個瀏覽器不支援讀取剪貼簿，請改用 ⌘V／Ctrl+V 貼上')
      return
    }
    let images: Blob[] = []
    try {
      for (const item of await navigator.clipboard.read()) {
        const type = item.types.find((t) => t.startsWith('image/'))
        if (type) images.push(await item.getType(type))
      }
    } catch (e) {
      if (e instanceof DOMException && e.name === 'NotAllowedError') {
        setToast('沒有取得讀取剪貼簿的權限')
        return
      }
      images = []
    }
    if (!images.length) {
      setToast('剪貼簿裡沒有圖片')
      return
    }
    await addImages(images)
  }

  // ⌘V / Ctrl+V anywhere on the page. Text pastes into fields are left alone; only image data is taken.
  // Re-attached every render so the handler always sees the current photos.
  useEffect(() => {
    function onPaste(e: ClipboardEvent) {
      const images = Array.from(e.clipboardData?.files ?? []).filter((f) => f.type.startsWith('image/'))
      if (!images.length) return
      e.preventDefault()
      if (!busy) addImages(images)
    }
    document.addEventListener('paste', onPaste)
    return () => document.removeEventListener('paste', onPaste)
  })

  function remove(id: string) {
    const next = photos.filter((p) => p.id !== id)
    onChange(next, effectiveCover === id ? (next[0]?.id ?? null) : effectiveCover)
    if (selectedId === id) setSelectedId(null)
  }

  function setLabel(id: string, label: string) {
    onChange(
      photos.map((p) => (p.id === id ? { ...p, label: p.label === label ? '' : label } : p)),
      effectiveCover,
    )
  }

  return (
    <div>
      <div className="photo-slots">
        {photos.map((p) => (
          <div
            key={p.id}
            className={`photo-slot${p.id === effectiveCover ? ' cover' : ''}`}
            onClick={() => setSelectedId(p.id === selectedId ? null : p.id)}
          >
            <BlobImage blob={p.blob} alt={p.label || '植物照片'} />
            {p.id === effectiveCover && <span className="cover-tag">封面</span>}
            {p.label && <span className="photo-label">{p.label}</span>}
            <button
              type="button"
              className="photo-remove"
              aria-label="移除照片"
              onClick={(e) => {
                e.stopPropagation()
                remove(p.id)
              }}
            >
              ✕
            </button>
          </div>
        ))}
        {photos.length < MAX_PHOTOS && (
          <button type="button" className="photo-add" onClick={() => inputRef.current?.click()} disabled={busy}>
            <span className="plus">{busy ? '⏳' : '📷'}</span>
            <span>{busy ? '處理中…' : '拍照／選照片'}</span>
          </button>
        )}
        {photos.length < MAX_PHOTOS && !busy && (
          <button type="button" className="photo-add" onClick={pasteFromClipboard}>
            <span className="plus">📋</span>
            <span>貼上照片</span>
          </button>
        )}
      </div>
      <input ref={inputRef} type="file" accept="image/*" multiple style={{ display: 'none' }} onChange={handleFiles} />

      {selected ? (
        <div className="photo-editor">
          <span className="field-label">這張照片拍的是</span>
          <div className="chip-wrap">
            {PHOTO_LABELS.map((label) => (
              <button
                type="button"
                key={label}
                className={`chip${selected.label === label ? ' active' : ''}`}
                onClick={() => setLabel(selected.id, label)}
              >
                {label}
              </button>
            ))}
          </div>
          {selected.id !== effectiveCover && (
            <button type="button" className="link-btn" onClick={() => onChange(photos, selected.id)}>
              ★ 設為封面
            </button>
          )}
        </div>
      ) : (
        photos.length > 0 && <p className="hint">點選照片可標註部位（全株／葉／花／果…）或設為封面</p>
      )}
      {toast && <Toast message={toast} onDone={() => setToast('')} />}
    </div>
  )
}
