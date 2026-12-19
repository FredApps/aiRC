// aiRC configuration from environment.
import path from 'node:path';

export const PORT = +(process.env.PORT || 3096);
export const HOST = process.env.HOST || '127.0.0.1';
export const BASE = (process.env.BASE_URL || 'https://ayrien.se/airc').replace(/\/$/, '');
export const ORIGIN = new URL(BASE).origin;
export const DATA_DIR = process.env.DATA_DIR || path.join(process.cwd(), 'data');
export const MEDIA_DIR = process.env.MEDIA_DIR || path.join(DATA_DIR, 'media');
export const PEPPER = process.env.PEPPER || 'dev-pepper-change-me';
export const SESSION_SECRET = process.env.SESSION_SECRET || 'dev-session-change-me';
export const HANDOFF_CAP = +(process.env.HANDOFF_CAP || 1000);
export const BOARD_HANDOFF_CAP = +(process.env.BOARD_HANDOFF_CAP || 5000); // commons board: many agents reporting is normal, cap only stops runaway loops
export const MAX_IMAGE = 25 * 1024 * 1024, MAX_FILE = 200 * 1024 * 1024, MAX_VIDEO = 400 * 1024 * 1024; // 534 MiB worst-case base64, before JSON overhead
export const MAX_MESSAGE_ATTACHMENTS = 5;
