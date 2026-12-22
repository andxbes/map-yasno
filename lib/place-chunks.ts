import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import { DATA_DIR } from './paths'

export type PlaceChunkFile = {
  id?: string
  features?: unknown[]
  streets?: unknown[]
}

type CachedChunk = {
  mtimeMs: number
  data: PlaceChunkFile
}

const memory = new Map<string, CachedChunk>()

export async function readPlaceChunk(id: string): Promise<PlaceChunkFile> {
  const file = path.join(DATA_DIR, 'places', `${id}.json`)
  const info = await stat(file)
  const hit = memory.get(id)
  if (hit && hit.mtimeMs === info.mtimeMs) return hit.data
  const raw = await readFile(file, 'utf8')
  const data = JSON.parse(raw) as PlaceChunkFile
  memory.set(id, { mtimeMs: info.mtimeMs, data })
  return data
}

/** Drop RAM cache after map:build so the next request sees fresh files. */
export function clearPlaceChunkCache(id?: string) {
  if (id) memory.delete(id)
  else memory.clear()
}
