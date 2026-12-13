import { db } from './db'
import { generateId } from '../utils/id'
import { tombstoneKey, type Familiarity, type Plant, type PlantFields } from './types'

export type NewPlantInput = PlantFields

/** Every write bumps `changedAt` (the sync clock); deletions leave a tombstone so sync can propagate them. */
export const plantsRepo = {
  async list(): Promise<Plant[]> {
    return db.plants.toArray()
  },

  async get(id: string): Promise<Plant | undefined> {
    return db.plants.get(id)
  },

  async create(input: NewPlantInput): Promise<Plant> {
    const now = Date.now()
    const plant: Plant = { ...input, id: generateId(), createdAt: now, updatedAt: now, changedAt: now }
    await db.plants.add(plant)
    return plant
  },

  async update(id: string, changes: Partial<PlantFields>): Promise<void> {
    const now = Date.now()
    await db.plants.update(id, { ...changes, updatedAt: now, changedAt: now })
  },

  async toggleFavorite(id: string): Promise<void> {
    const plant = await db.plants.get(id)
    if (plant) await db.plants.update(id, { favorite: !plant.favorite, changedAt: Date.now() })
  },

  /** Quiz results don't bump updatedAt so they don't reorder the "recently edited" list. */
  async setFamiliarity(id: string, familiarity: Familiarity): Promise<void> {
    const now = Date.now()
    await db.plants.update(id, { familiarity, lastQuizAt: now, changedAt: now })
  },

  async remove(id: string): Promise<void> {
    await db.transaction('rw', db.plants, db.tombstones, async () => {
      await db.plants.delete(id)
      await db.tombstones.put({ key: tombstoneKey('plants', id), table: 'plants', id, deletedAt: Date.now() })
    })
  },

  /** Detach a deleted option from every plant that references it. */
  async detachOption(optionId: string): Promise<void> {
    const now = Date.now()
    await db.plants.where('typeId').equals(optionId).modify({ typeId: null, changedAt: now })
    await db.plants
      .where('environmentIds')
      .equals(optionId)
      .modify((p) => {
        p.environmentIds = p.environmentIds.filter((e) => e !== optionId)
        p.changedAt = now
      })
  },

  /** Backup "覆蓋" import: the imported set becomes the truth on every synced device. */
  async replaceAll(plants: Plant[]): Promise<void> {
    const now = Date.now()
    const keep = new Set(plants.map((p) => p.id))
    const removed = (await db.plants.toCollection().primaryKeys()).filter((id) => !keep.has(id))
    await db.tombstones.bulkPut(removed.map((id) => ({ key: tombstoneKey('plants', id), table: 'plants' as const, id, deletedAt: now })))
    await db.plants.clear()
    if (plants.length) await db.plants.bulkAdd(plants.map((p) => ({ ...p, changedAt: now })))
    await db.tombstones.bulkDelete(plants.map((p) => tombstoneKey('plants', p.id)))
  },

  async mergeAll(plants: Plant[]): Promise<void> {
    const now = Date.now()
    if (plants.length) await db.plants.bulkPut(plants.map((p) => ({ ...p, changedAt: now })))
    await db.tombstones.bulkDelete(plants.map((p) => tombstoneKey('plants', p.id)))
  },
}
