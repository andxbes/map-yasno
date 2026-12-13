/**
 * `--import ./scripts/ts-node.mjs` before CLI scripts that import `@/lib/*.ts`.
 * Pair with: node --experimental-strip-types --import ./scripts/ts-node.mjs …
 */
import { register } from 'node:module'

register('./ts-alias-loader.mjs', import.meta.url)
