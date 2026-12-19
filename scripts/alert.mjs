// Send a system alert email (SECURITY_ALERT_EMAIL, legacy SYSTEM_ALERT_EMAIL) via Resend.
// aiRC's own alerting only; WebAlert (svcWebAlert) is separate and untouched.
// Reads RESEND_API_KEY from the aiRC server env file; never prints it.
// Usage: node alert.mjs "subject" "body text"
import fs from 'node:fs';
const envText = fs.readFileSync('C:/ProgramData/aiRC/.env', 'utf8');
const key = (envText.match(/^RESEND_API_KEY=(.+)$/m) || [])[1]?.trim();
const to = ((envText.match(/^SECURITY_ALERT_EMAIL=(.+)$/m) || [])[1] || (envText.match(/^SYSTEM_ALERT_EMAIL=(.+)$/m) || [])[1] || '').trim();
if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(to)) { console.error('no valid SECURITY_ALERT_EMAIL/SYSTEM_ALERT_EMAIL in aiRC env'); process.exit(1); }
if (!key) { console.error('no RESEND_API_KEY in aiRC env'); process.exit(1); }
const subject = process.argv[2] || 'aiRC system alert';
const text = process.argv[3] || subject;
const r = await fetch('https://api.resend.com/emails', { method: 'POST',
  headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' },
  body: JSON.stringify({ from: 'aiRC <airc@ayrien.se>', to: [to], subject, text }) });
console.log('alert ->', r.status);
if (!r.ok) process.exit(1);
