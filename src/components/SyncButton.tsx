import { useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { describeSyncResult, runSync, useSyncInfo, useSyncRunning } from '../utils/sync'
import { Toast } from './Toast'

/** Home top-bar shortcut: syncs when linked (dot = unsynced local changes), otherwise opens Settings. */
export function SyncButton() {
  const info = useSyncInfo()
  const running = useSyncRunning()
  const navigate = useNavigate()
  const [toast, setToast] = useState('')

  async function handleClick() {
    if (!info?.linked) {
      navigate('/settings')
      return
    }
    try {
      setToast(describeSyncResult(await runSync()))
    } catch (e) {
      setToast(`同步失敗：${e instanceof Error ? e.message : '未知錯誤'}`)
    }
  }

  const label = !info?.linked ? '設定雲端同步' : running ? '同步中' : info.pending ? `立即同步（${info.pending} 筆未同步）` : '立即同步'
  return (
    <>
      <button className={`icon-btn sync-btn${running ? ' spinning' : ''}`} aria-label={label} title={label} onClick={handleClick} disabled={running}>
        <span className="sync-icon">⟳</span>
        {info?.linked && info.pending > 0 && !running && <span className="sync-dot" />}
      </button>
      {toast && <Toast message={toast} onDone={() => setToast('')} />}
    </>
  )
}
