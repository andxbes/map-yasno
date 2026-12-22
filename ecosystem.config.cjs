/** PM2: one cluster worker, restart on crash, restart above 512 MiB RSS. */
module.exports = {
  apps: [
    {
      name: 'map-yasno',
      cwd: __dirname,
      script: 'scripts/next-with-env.js',
      args: 'start',
      exec_mode: 'cluster',
      instances: 1,
      autorestart: true,
      max_memory_restart: '512M',
      kill_timeout: 8000,
    },
  ],
}
