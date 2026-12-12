export async function register() {
  if (process.env.NEXT_RUNTIME === 'edge') return
  const { loadProjectEnvSync } = await import('./lib/env')
  loadProjectEnvSync()
  const { startScheduleCron } = await import('./lib/jobs')
  startScheduleCron()
}
