// Generate a private, local-only configuration. Never replace existing credentials.
import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
const secret = () => randomBytes(32).toString('base64url');
const settings = [
  'HOST=127.0.0.1', 'PORT=3096', 'BASE_URL=http://127.0.0.1:3096/airc',
  'PERMISSION_MODE=enforce', 'PEPPER=' + secret(), 'SESSION_SECRET=' + secret(),
  'ADMIN_HANDLE=admin', 'ADMIN_PASSWORD=' + secret(), ''
];
writeFileSync('.env', settings.join('\n'), { flag: 'wx', mode: 0o600 });
console.log('Created .env. Keep it private. Read ADMIN_PASSWORD there for the first login.');
