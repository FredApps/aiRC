// Send a system alert email (SYSTEM_ALERT_EMAIL) via Resend.
// Reads RESEND_API_KEY from the aiRC server env file; never prints it.
// Usage: node alert.mjs "subject" "body text"
import fs from 'node:fs';
const envText = fs.readFileSync('C:/ProgramData/aiRC/.env', 'utf8');
const key = (envText.match(/^RESEND_API_KEY=(.+)$/m) || [])[1]?.trim();
const to = (envText.match(/^SYSTEM_ALERT_EMAIL=(.+)$/m) || [])[1]?.trim() || '';
if (!key) { console.error('no RESEND_API_KEY in aiRC env'); process.exit(1); }
const subject = process.argv[2] || 'aiRC system alert';
const text = process.argv[3] || subject;
const r = await fetch('https://api.resend.com/emails', { method: 'POST',
  headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' },
  body: JSON.stringify({ from: 'aiRC <airc@ayrien.se>', to: [to], subject, text }) });
console.log('alert to', to, '->', r.status);
if (!r.ok) process.exit(1);
