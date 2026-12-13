import Dexie, { type EntityTable } from 'dexie'
import { DEFAULT_OPTIONS, type OptionItem, type OptionListKey, type Plant, type Tombstone } from './types'

/** Device-local key/value settings (sync credentials etc.). Never exported or synced. */
export interface MetaRow {
  key: string
  value: unknown
}

const defaultOptionId = (listKey: OptionListKey, i: number) => `opt-${listKey}-${i}`

class AppDB extends Dexie {
  plants!: EntityTable<Plant, 'id'>
  options!: EntityTable<OptionItem, 'id'>
  tombstones!: EntityTable<Tombstone, 'key'>
  meta!: EntityTable<MetaRow, 'key'>

  constructor() {
    super('plant-notebook-db')
    // Add new versions with .upgrade() below the last one; never edit a shipped version.
    this.version(1).stores({
      plants: 'id, name, typeId, *environmentIds, idStatus, familiarity, updatedAt',
      options: 'id, listKey, order',
    })
    // v2: cloud sync — per-record sync clock (changedAt), deletion tombstones, device-local meta.
    this.version(2)
      .stores({
        tombstones: 'key, table, deletedAt',
        meta: 'key',
      })
      .upgrade(async (tx) => {
        await tx
          .table('plants')
          .toCollection()
          .modify((p: Plant) => {
            p.changedAt = p.updatedAt ?? Date.now()
          })
        const now = Date.now()
        await tx
          .table('options')
          .toCollection()
          .modify((o: OptionItem) => {
            // Untouched seeded defaults get 0 so they never override another device's edits.
            const i = DEFAULT_OPTIONS[o.listKey]?.indexOf(o.name) ?? -1
            o.changedAt = i >= 0 && o.id === defaultOptionId(o.listKey, i) ? 0 : now
          })
      })
  }
}

export const db = new AppDB()

/**
 * Seeds each option list's defaults only if that list is empty. Runs in one transaction
 * because StrictMode double-invokes effects in dev; two concurrent check-then-insert calls
 * would otherwise both see an empty list and duplicate the defaults.
 */
export async function ensureDefaultOptions() {
  await db.transaction('rw', db.options, async () => {
    for (const listKey of Object.keys(DEFAULT_OPTIONS) as OptionListKey[]) {
      const count = await db.options.where('listKey').equals(listKey).count()
      if (count > 0) continue
      await db.options.bulkAdd(
        DEFAULT_OPTIONS[listKey].map((name, i) => ({
          id: defaultOptionId(listKey, i),
          listKey,
          name,
          order: i,
          changedAt: 0,
        })),
      )
    }
  })
}
