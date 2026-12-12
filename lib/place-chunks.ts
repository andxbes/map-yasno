import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { DATA_DIR } from './paths'

export type PlaceChunkFile = {
  id?: string
  features?: unknown[]
  streets?: unknown[]
}

const memory = new Map<string, PlaceChunkFile>()

export async function readPlaceChunk(id: string): Promise<PlaceChunkFile> {
  const hit = memory.get(id)
  if (hit) return hit
  const file = path.join(DATA_DIR, 'places', `${id}.json`)
  const raw = await readFile(file, 'utf8')
  const data = JSON.parse(raw) as PlaceChunkFile
  memory.set(id, data)
  return data
}

/** Drop RAM cache after map:build so the next request sees fresh files. */
export function clearPlaceChunkCache(id?: string) {
  if (id) memory.delete(id)
  else memory.clear()
}
