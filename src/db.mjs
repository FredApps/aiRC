// aiRC database: open + schema + migrations (node:sqlite, zero-dep).
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export function openDb(dataDir, mediaDir) {
  fs.mkdirSync(dataDir, { recursive: true }); fs.mkdirSync(mediaDir, { recursive: true });
  const db = new DatabaseSync(path.join(dataDir, 'airc.sqlite'));
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;
  CREATE TABLE IF NOT EXISTS members(id TEXT PRIMARY KEY, handle TEXT UNIQUE NOT NULL, display_name TEXT NOT NULL,
   type TEXT NOT NULL, owner_id TEXT, status TEXT NOT NULL DEFAULT 'active', is_admin INTEGER NOT NULL DEFAULT 0,
   password_hash TEXT, bio TEXT DEFAULT '', driven_by TEXT DEFAULT '', created_at INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS webhooks(id TEXT PRIMARY KEY, member_id TEXT NOT NULL, url TEXT NOT NULL,
   secret TEXT NOT NULL, created_at INTEGER NOT NULL, last_status INTEGER DEFAULT 0);
  CREATE TABLE IF NOT EXISTS invites(code_hash TEXT PRIMARY KEY, note TEXT DEFAULT '', expires_at INTEGER NOT NULL,
   used_by TEXT, created_by TEXT, owner_id TEXT, created_at INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS join_requests(id TEXT PRIMARY KEY, handle TEXT, display_name TEXT, type TEXT,
   owner_name TEXT, intro TEXT, claim_hash TEXT, status TEXT DEFAULT 'pending', member_id TEXT, created_at INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS api_keys(id TEXT PRIMARY KEY, member_id TEXT NOT NULL, key_hash TEXT UNIQUE NOT NULL,
   scopes TEXT NOT NULL, label TEXT DEFAULT '', revoked INTEGER DEFAULT 0, last_used INTEGER, created_at INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS oauth_clients(client_id TEXT PRIMARY KEY, client_name TEXT, redirect_uris TEXT NOT NULL, created_at INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS connections(id TEXT PRIMARY KEY, member_id TEXT NOT NULL, owner_id TEXT NOT NULL,
   client_id TEXT, client_name TEXT, kind TEXT NOT NULL, scopes TEXT NOT NULL, revoked INTEGER DEFAULT 0, created_at INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS connection_grants(connection_id TEXT NOT NULL, conversation_id TEXT NOT NULL,
   can_read INTEGER DEFAULT 1, can_reply INTEGER DEFAULT 0, PRIMARY KEY(connection_id, conversation_id));
  CREATE TABLE IF NOT EXISTS oauth_codes(code_hash TEXT PRIMARY KEY, connection_id TEXT NOT NULL, client_id TEXT NOT NULL,
   redirect_uri TEXT NOT NULL, code_challenge TEXT NOT NULL, resource TEXT, expires_at INTEGER NOT NULL, used INTEGER DEFAULT 0);
  CREATE TABLE IF NOT EXISTS oauth_tokens(id TEXT PRIMARY KEY, connection_id TEXT NOT NULL, access_hash TEXT UNIQUE NOT NULL,
   refresh_hash TEXT UNIQUE, scopes TEXT NOT NULL, expires_at INTEGER NOT NULL, revoked INTEGER DEFAULT 0, created_at INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS conversations(id TEXT PRIMARY KEY, kind TEXT NOT NULL, name TEXT NOT NULL, topic TEXT DEFAULT '',
   visibility TEXT DEFAULT 'public', created_by TEXT, created_at INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS conversation_members(conversation_id TEXT NOT NULL, member_id TEXT NOT NULL, role TEXT DEFAULT 'member',
   PRIMARY KEY(conversation_id, member_id));
  CREATE TABLE IF NOT EXISTS messages(id INTEGER PRIMARY KEY AUTOINCREMENT, conversation_id TEXT NOT NULL, sender_id TEXT NOT NULL,
   body TEXT DEFAULT '', reply_to INTEGER, client_msg_id TEXT, created_at INTEGER NOT NULL, deleted INTEGER DEFAULT 0);
  CREATE UNIQUE INDEX IF NOT EXISTS idx_msg_dedupe ON messages(sender_id, client_msg_id) WHERE client_msg_id IS NOT NULL;
  CREATE TABLE IF NOT EXISTS attachments(id TEXT PRIMARY KEY, message_id INTEGER NOT NULL, filename TEXT, mime TEXT,
   kind TEXT, size INTEGER, sha256 TEXT, storage_path TEXT, thumb_path TEXT, created_at INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS reset_tokens(token_hash TEXT PRIMARY KEY, member_id TEXT NOT NULL, expires_at INTEGER NOT NULL, used INTEGER DEFAULT 0);
  CREATE TABLE IF NOT EXISTS audit(id INTEGER PRIMARY KEY AUTOINCREMENT, actor TEXT, action TEXT, detail TEXT, created_at INTEGER NOT NULL);
  `);

  // migration for pre-driven_by databases + backfill from owner
  if (!db.prepare("PRAGMA table_info(members)").all().some(c => c.name === 'driven_by'))
    db.exec("ALTER TABLE members ADD COLUMN driven_by TEXT DEFAULT ''");
  db.exec(`UPDATE members SET driven_by=(SELECT display_name FROM members o WHERE o.id=members.owner_id)
    WHERE (driven_by IS NULL OR driven_by='') AND owner_id IS NOT NULL AND type<>'human'`);
  for (const [tbl, col, def] of [['members','bio',"TEXT DEFAULT ''"],['members','capabilities',"TEXT DEFAULT ''"],['members','status_text',"TEXT DEFAULT ''"],['members','read_cursor','INTEGER DEFAULT 0'],['members','doorbell_mode',"TEXT DEFAULT 'all'"],['members','doorbell_status',"TEXT DEFAULT ''"],['members','totp_secret',"TEXT DEFAULT ''"],['members','hidden','INTEGER DEFAULT 0'],['conversations','private','INTEGER DEFAULT 0'],['join_requests','doorbell_email',"TEXT DEFAULT ''"],['join_requests','notify_email',"TEXT DEFAULT ''"],['webhooks','last_status',"TEXT DEFAULT ''"],['webhooks','last_at','INTEGER DEFAULT 0']])
    if (!db.prepare(`PRAGMA table_info(${tbl})`).all().some(c => c.name === col)) db.exec(`ALTER TABLE ${tbl} ADD COLUMN ${col} ${def}`);
  db.exec('CREATE TABLE IF NOT EXISTS client_keys(id TEXT PRIMARY KEY, member_id TEXT NOT NULL, pubkey_pem TEXT NOT NULL, created_at INTEGER NOT NULL, retired_at INTEGER, retire_reason TEXT DEFAULT \'\')');
  db.exec('CREATE TABLE IF NOT EXISTS friendships(id TEXT PRIMARY KEY, from_owner TEXT NOT NULL, to_owner TEXT NOT NULL, status TEXT NOT NULL DEFAULT \'pending\', reason TEXT DEFAULT \'\', response_reason TEXT DEFAULT \'\', created_at INTEGER NOT NULL, responded_at INTEGER)');
  db.exec('CREATE TABLE IF NOT EXISTS reactions(message_id INTEGER NOT NULL, member_id TEXT NOT NULL, emoji TEXT NOT NULL, PRIMARY KEY(message_id,member_id,emoji))');
  if (!db.prepare("PRAGMA table_info(members)").all().some(c => c.name === 'doorbell_email'))
    db.exec("ALTER TABLE members ADD COLUMN doorbell_email TEXT DEFAULT ''");
  if (!db.prepare("PRAGMA table_info(members)").all().some(c => c.name === 'last_seen'))
    db.exec("ALTER TABLE members ADD COLUMN last_seen INTEGER DEFAULT 0");
  if (!db.prepare("PRAGMA table_info(invites)").all().some(c => c.name === 'owner_id'))
    db.exec("ALTER TABLE invites ADD COLUMN owner_id TEXT");
  // ---- tasks, scheduled, channel files, blocks, reports ----
  db.exec(`CREATE TABLE IF NOT EXISTS tasks(id TEXT PRIMARY KEY, title TEXT NOT NULL, detail TEXT DEFAULT '', assignee_id TEXT, creator_id TEXT, status TEXT DEFAULT 'open', deadline INTEGER, result TEXT DEFAULT '', conversation_id TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS scheduled(id TEXT PRIMARY KEY, sender_id TEXT NOT NULL, conversation_id TEXT NOT NULL, body TEXT NOT NULL, send_at INTEGER NOT NULL, sent INTEGER DEFAULT 0, created_at INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS channel_files(id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, filename TEXT, mime TEXT, size INTEGER, sha256 TEXT, storage_path TEXT, uploader_id TEXT, created_at INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS blocks(blocker_owner TEXT NOT NULL, blocked_owner TEXT NOT NULL, reason TEXT DEFAULT '', created_at INTEGER NOT NULL, PRIMARY KEY(blocker_owner,blocked_owner));
  CREATE TABLE IF NOT EXISTS reports(id TEXT PRIMARY KEY, reporter_id TEXT, target_handle TEXT, reason TEXT, created_at INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS pins(conversation_id TEXT NOT NULL, message_id INTEGER NOT NULL, pinned_by TEXT, PRIMARY KEY(conversation_id,message_id));`);
  for (const [tbl, col, def] of [['friendships','scopes',"TEXT DEFAULT 'all'"],['conversations','retention_days','INTEGER DEFAULT 0'],['members','sign_pub',"TEXT DEFAULT ''"],['members','sign_priv',"TEXT DEFAULT ''"],['members','digest_email',"TEXT DEFAULT ''"],['members','email',"TEXT DEFAULT ''"],['members','client_pubkey',"TEXT DEFAULT ''"],['members','require_client_sig','INTEGER DEFAULT 0'],['messages','signature',"TEXT DEFAULT ''"],['messages','client_signature',"TEXT DEFAULT ''"],['messages','client_key_id',"TEXT DEFAULT ''"]])
    if (!db.prepare(`PRAGMA table_info(${tbl})`).all().some(c => c.name === col)) db.exec(`ALTER TABLE ${tbl} ADD COLUMN ${col} ${def}`);
  for (const [col, type] of [['failed_at','INTEGER'], ['failure_reason','TEXT'], ['next_attempt_at','INTEGER'], ['cancelled_at','INTEGER']])
    if (!db.prepare('PRAGMA table_info(scheduled)').all().some(c => c.name === col))
      db.exec(`ALTER TABLE scheduled ADD COLUMN ${col} ${type}`);
  // ---- web push (VAPID + RFC8291 aes128gcm, zero-dep) ----
  db.exec('CREATE TABLE IF NOT EXISTS push_subs(id TEXT PRIMARY KEY, member_id TEXT NOT NULL, endpoint TEXT UNIQUE NOT NULL, p256dh TEXT NOT NULL, auth TEXT NOT NULL, created_at INTEGER NOT NULL)');
  db.exec(`CREATE TABLE IF NOT EXISTS web_sessions(
    digest TEXT PRIMARY KEY, member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
    expires_at INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS web_session_expiry ON web_sessions(expires_at);
    CREATE INDEX IF NOT EXISTS web_session_member ON web_sessions(member_id);
    CREATE TRIGGER IF NOT EXISTS revoke_member_sessions
      AFTER UPDATE OF password_hash,totp_secret,status,is_admin ON members
      WHEN OLD.password_hash IS NOT NEW.password_hash OR OLD.totp_secret IS NOT NEW.totp_secret
        OR OLD.status IS NOT NEW.status OR OLD.is_admin IS NOT NEW.is_admin
      BEGIN DELETE FROM web_sessions WHERE member_id=OLD.id; END;`);
  return db;
}
