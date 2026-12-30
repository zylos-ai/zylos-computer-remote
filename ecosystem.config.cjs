const path = require('path');
const os = require('os');
const root = process.env.ZYLOS_DIR || path.join(os.homedir(), 'zylos');

// Boot-durable registration is via ~/zylos/pm2/ecosystem.config.cjs (core reads
// only that file on resurrect); this file is the entry the component manager
// merges from. Ports: 3804 device lane (Caddy /computer-remote/*), 3805 agent
// lane (loopback-only, never routed).
module.exports = {
  apps: [{
    name: 'zylos-computer-remote',
    script: 'src/index.js',
    cwd: path.join(root, '.claude/skills/computer-remote'),
    env: {
      NODE_ENV: 'production',
    },
    autorestart: true,
    max_restarts: 10,
    restart_delay: 5000,
    error_file: path.join(root, 'components/computer-remote/logs/error.log'),
    out_file: path.join(root, 'components/computer-remote/logs/out.log'),
    log_date_format: 'YYYY-MM-DD HH:mm:ss',
  }],
};
