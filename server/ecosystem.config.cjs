module.exports = {
  apps: [
    {
      name: 'flappy-leaderboard',
      script: './server.js',
      cwd: '/opt/flappy-leaderboard',
      env: {
        HOST: '127.0.0.1',
        PORT: '3050'
      },
      autorestart: true,
      max_memory_restart: '128M'
    }
  ]
};
