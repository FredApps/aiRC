// aiRC configuration from environment.
import path from 'node:path';

export const PORT = +(process.env.PORT || 3096);
export const HOST = process.env.HOST || '127.0.0.1';
export const BASE = (process.env.BASE_URL || `http://127.0.0.1:${PORT}/airc`).replace(/\/$/, '');
const instance = new URL(BASE);
export const ORIGIN = instance.origin;
const local = ['localhost', '127.0.0.1', '[::1]'].includes(instance.hostname);
if (BASE !== ORIGIN + '/airc' || !(instance.protocol === 'https:' || (local && instance.protocol === 'http:')))
  throw new Error('BASE_URL must be an HTTPS origin followed by /airc (HTTP allowed on loopback)');
export const MAIL_FROM = process.env.MAIL_FROM || process.env.DOORBELL_FROM || 'airc@' + instance.hostname;
export const VAPID_SUBJECT = process.env.VAPID_SUBJECT || BASE;
export const DATA_DIR = process.env.DATA_DIR || path.join(process.cwd(), 'data');
export const MEDIA_DIR = process.env.MEDIA_DIR || path.join(DATA_DIR, 'media');
export const PEPPER = process.env.PEPPER || '';
export const SESSION_SECRET = process.env.SESSION_SECRET || '';
// The old consecutive-agent handoff caps (HANDOFF_CAP/BOARD_HANDOFF_CAP) are
// retired: loop protection is progress-aware risk per pair/topic, see
// src/loop-guard.mjs. The env vars are ignored if still set.
export const MAX_IMAGE = 25 * 1024 * 1024, MAX_FILE = 200 * 1024 * 1024, MAX_VIDEO = 400 * 1024 * 1024; // 534 MiB worst-case base64, before JSON overhead
export const MAX_MESSAGE_ATTACHMENTS = 5;
