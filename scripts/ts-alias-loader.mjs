/**
 * Resolve `@/…` and extensionless relative imports for
 * `node --experimental-strip-types` (tsx replacement).
 */
import { existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function candidates(absBase) {
  if (path.extname(absBase)) return [absBase]
  return [
    `${absBase}.ts`,
    `${absBase}.tsx`,
    `${absBase}.js`,
    `${absBase}.mjs`,
    path.join(absBase, 'index.ts'),
    path.join(absBase, 'index.js'),
  ]
}

function resolveToExisting(absBase) {
  for (const file of candidates(absBase)) {
    if (existsSync(file)) return pathToFileURL(file).href
  }
  return null
}

export async function resolve(specifier, context, nextResolve) {
  if (specifier.startsWith('@/')) {
    const resolved = resolveToExisting(path.join(ROOT, specifier.slice(2)))
    if (resolved) return nextResolve(resolved, context)
    return nextResolve(pathToFileURL(path.join(ROOT, specifier.slice(2))).href, context)
  }

  if (
    (specifier.startsWith('./') || specifier.startsWith('../')) &&
    !path.extname(specifier) &&
    context.parentURL
  ) {
    const parentDir = path.dirname(fileURLToPath(context.parentURL))
    const resolved = resolveToExisting(path.resolve(parentDir, specifier))
    if (resolved) return nextResolve(resolved, context)
  }

  return nextResolve(specifier, context)
}
