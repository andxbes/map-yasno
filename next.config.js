/** @type {import('next').NextConfig} */
const nextConfig = {
  // Keep native module out of webpack bundles (instrumentation / RSC).
  serverExternalPackages: ['better-sqlite3'],
  // Ensure the .node is traced for deploys (prebuilds skip linux-arm).
  outputFileTracingIncludes: {
    '/**/*': [
      './node_modules/better-sqlite3/build/Release/*.node',
      './node_modules/better-sqlite3/build/Debug/*.node',
      './node_modules/better-sqlite3/prebuilds/*.node',
    ],
  },
  typescript: {
    ignoreBuildErrors: true,
  },
  webpack: (config, { isServer }) => {
    // Node 24+/26: webpack WasmHash dies on corrupted FS cache (`data.length` of undefined).
    config.output = config.output || {}
    config.output.hashFunction = 'xxhash64'
    const major = Number(String(process.versions.node).split('.')[0])
    if (Number.isFinite(major) && major >= 24) {
      config.cache = false
    }

    if (isServer) {
      const prev = config.externals
      config.externals = [
        ...(Array.isArray(prev) ? prev : prev ? [prev] : []),
        ({ request }, callback) => {
          if (
            request === 'better-sqlite3' ||
            (typeof request === 'string' && request.startsWith('better-sqlite3/'))
          ) {
            return callback(null, `commonjs ${request}`)
          }
          callback()
        },
      ]
    }
    return config
  },
}

export default nextConfig
