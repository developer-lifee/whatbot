module.exports = {
  apps: [
    {
      name: 'sheerit-api',
      script: 'index.js',
      cwd: '/root/whatbot',
      env: {
        NODE_ENV: 'production',
        PROCESS_ROLE: 'api',
        PORT: 3000,
        WA_WORKER_PORT: 3001,
        WA_WORKER_URL: 'http://127.0.0.1:3001'
      },
      max_memory_restart: '700M',
      restart_delay: 1500
    },
    {
      name: 'whatbot',
      script: 'index.js',
      cwd: '/root/whatbot',
      env: {
        NODE_ENV: 'production',
        PROCESS_ROLE: 'worker',
        PORT: 3001
      },
      max_memory_restart: '1800M',
      restart_delay: 3000
    }
  ]
};
