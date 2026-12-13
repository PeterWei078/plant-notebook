import { useState } from 'react'
import {
  checkPassphrase,
  describeSyncResult,
  linkSync,
  normalizePass,
  runSync,
  unlinkSync,
  useSyncInfo,
  useSyncRunning,
  type SyncCreds,
} from '../utils/sync'
import { ConfirmDialog } from './ConfirmDialog'

const MIN_PASS = 8

function formatTime(ms: number) {
  const d = new Date(ms)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

export function SyncSection({ onMessage }: { onMessage: (msg: string) => void }) {
  const info = useSyncInfo()
  const running = useSyncRunning()
  const [pass, setPass] = useState('')
  const [showPass, setShowPass] = useState(false)
  const [checking, setChecking] = useState(false)
  const [pendingCreate, setPendingCreate] = useState<SyncCreds | null>(null)
  const [confirmUnlink, setConfirmUnlink] = useState(false)

  async function sync() {
    try {
      onMessage(describeSyncResult(await runSync()))
    } catch (e) {
      onMessage(`同步失敗：${e instanceof Error ? e.message : '未知錯誤'}`)
    }
  }

  async function connect() {
    setChecking(true)
    try {
      const { creds, exists } = await checkPassphrase(pass)
      if (!exists) {
        setPendingCreate(creds)
        return
      }
      await linkSync(creds)
      setPass('')
      await sync()
    } catch (e) {
      onMessage(`連結失敗：${e instanceof Error ? e.message : '未知錯誤'}`)
    } finally {
      setChecking(false)
    }
  }

  async function createAndLink(creds: SyncCreds) {
    setPendingCreate(null)
    await linkSync(creds)
    setPass('')
    await sync()
  }

  if (!info) return null

  return (
    <section className="form-card" id="sync">
      {info.linked ? (
        <>
          <div className="sync-status">
            <div>
              <span className="field-label">上次同步</span>
              <b>{info.lastSyncAt ? formatTime(info.lastSyncAt) : '尚未同步'}</b>
            </div>
            <div>
              <span className="field-label">未同步的修改</span>
              <b className={info.pending ? 'sync-pending' : ''}>{info.pending ? `${info.pending} 筆` : '無'}</b>
            </div>
          </div>
          <button className="btn btn-primary" onClick={sync} disabled={running}>
            {running ? '同步中…' : '立即同步'}
          </button>
          <p className="hint">按下才會同步：先下載雲端資料合併，再上傳本機修改。同一筆在兩台都改過時，以較晚的修改為準。</p>
          <button className="link-btn danger-link" onClick={() => setConfirmUnlink(true)} disabled={running}>
            取消連結
          </button>
        </>
      ) : (
        <>
          <p className="hint" style={{ marginTop: 0, marginBottom: 10 }}>
            在每台裝置輸入相同的同步密語，就能透過雲端同步植物、照片與選項。資料在手機上加密後才上傳，伺服器看不到內容。
          </p>
          <div className="pass-row">
            <input
              type={showPass ? 'text' : 'password'}
              value={pass}
              placeholder={`同步密語（至少 ${MIN_PASS} 個字）`}
              autoComplete="off"
              onChange={(e) => setPass(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && normalizePass(pass).length >= MIN_PASS && connect()}
            />
            <button type="button" className="icon-btn" aria-label={showPass ? '隱藏密語' : '顯示密語'} onClick={() => setShowPass(!showPass)}>
              {showPass ? '🙈' : '👁'}
            </button>
          </div>
          <button className="btn btn-primary" onClick={connect} disabled={checking || running || normalizePass(pass).length < MIN_PASS}>
            {checking ? '確認中…' : running ? '同步中…' : '連結雲端同步'}
          </button>
          <p className="hint">⚠️ 密語無法找回，請自行記好。忘記密語時，本機資料不受影響，但需改用新密語重新建立雲端資料。</p>
        </>
      )}

      {pendingCreate && (
        <ConfirmDialog
          title="建立新的雲端資料？"
          message="雲端還沒有這組密語的資料。如果其他裝置已經設定過同步，請確認密語是否打錯；若是第一次設定，按「建立」會把這台的資料上傳到雲端。"
          confirmLabel="建立"
          onConfirm={() => createAndLink(pendingCreate)}
          onCancel={() => setPendingCreate(null)}
        />
      )}
      {confirmUnlink && (
        <ConfirmDialog
          title="取消雲端同步？"
          message="只會讓這台裝置不再同步，本機與雲端的資料都會保留。之後輸入相同密語即可重新連結。"
          confirmLabel="取消連結"
          cancelLabel="返回"
          danger
          onConfirm={async () => {
            setConfirmUnlink(false)
            await unlinkSync()
            onMessage('已取消雲端同步')
          }}
          onCancel={() => setConfirmUnlink(false)}
        />
      )}
    </section>
  )
}
