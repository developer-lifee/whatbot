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
        SAAS_WORKER_PORT: 3002,
        WA_WORKER_URL: 'http://127.0.0.1:3001'
      },
      max_memory_restart: '700M',
      restart_delay: 1500,
      kill_timeout: 8000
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
      restart_delay: 3000,
      kill_timeout: 15000
    },
    {
      name: 'sheerit-saas-worker',
      script: 'saasWorker.js',
      cwd: '/root/whatbot',
      env: {
        NODE_ENV: 'production',
        PROCESS_ROLE: 'saas',
        PORT: 3002,
        WA_WORKER_PORT: 3001,
        WA_WORKER_URL: 'http://127.0.0.1:3001'
      },
      max_memory_restart: '1500M',
      restart_delay: 3000,
      kill_timeout: 15000
    },
    {
      name: 'sheerit-claude',
      script: 'claudeWorker.js',
      cwd: '/root/whatbot',
      env: {
        NODE_ENV: 'production',
        PROCESS_ROLE: 'claude',
        PORT: 3003,
        CLAUDE_WORKER_PORT: 3003
      },
      max_memory_restart: '500M',
      restart_delay: 1500,
      kill_timeout: 8000
    },
    {
      name: 'whatbot-310-baileys',
      script: 'baileys310Worker.js',
      cwd: '/root/whatbot',
      env: {
        NODE_ENV: 'production',
        PORT: 3005,
        WA_WORKER_URL: 'http://127.0.0.1:3001'
      },
      max_memory_restart: '350M',
      restart_delay: 2500,
      kill_timeout: 5000
    }
  ]
};
