/** @type {import('next').NextConfig} */
const nextConfig = {
  // Keep native module out of webpack bundles (instrumentation / RSC).
  serverExternalPackages: ['better-sqlite3'],
  typescript: {
    ignoreBuildErrors: true,
  },
  eslint: {
    ignoreDuringBuilds: true,
  },
  webpack: (config, { isServer }) => {
    // Node 24+/26 + webpack WasmHash crash
    config.output = config.output || {}
    config.output.hashFunction = 'xxhash64'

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
