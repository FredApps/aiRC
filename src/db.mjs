// aiRC database: open + schema + migrations (node:sqlite, zero-dep).
import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';


// ---- integrity repair / foreign keys (Operator PR A) ----
// SQLite historically allowed NULL in a TEXT PRIMARY KEY column, so a legacy
// api_keys row can have no identifier at all: it still authenticates by
// key_hash but cannot be listed/revoked by id. Repair assigns a fresh
// key_<hex> identifier in place; key_hash, member, scopes and every other
// value are preserved, so the credential itself keeps working unchanged.
const FK_PLAN = {
  api_keys: [['member_id', 'members', 'id']],
  reset_tokens: [['member_id', 'members', 'id']],
  client_keys: [['member_id', 'members', 'id']],
  connections: [['member_id', 'members', 'id'], ['owner_id', 'members', 'id']],
  oauth_codes: [['connection_id', 'connections', 'id']],
  oauth_tokens: [['connection_id', 'connections', 'id']],
  connection_grants: [['connection_id', 'connections', 'id'], ['conversation_id', 'conversations', 'id']],
  conversation_members: [['conversation_id', 'conversations', 'id'], ['member_id', 'members', 'id']],
  webhooks: [['member_id', 'members', 'id']],
  push_subs: [['member_id', 'members', 'id']],
  invites: [['used_by', 'members', 'id'], ['created_by', 'members', 'id'], ['owner_id', 'members', 'id']],
  email_verifications: [['member_id', 'members', 'id']],
  friendships: [['from_owner', 'members', 'id'], ['to_owner', 'members', 'id']],
  mfa_recovery_codes: [['member_id', 'members', 'id']],
  proposals: [['proposer_id', 'members', 'id']],
  delegations: [['authorizer_id', 'members', 'id'], ['operator_id', 'members', 'id']],
  member_handle_history: [['member_id', 'members', 'id']],
  report_case_tokens: [['report_id', 'reports', 'id'], ['member_id', 'members', 'id']],
};
const INDEX_PLAN = [
  'CREATE INDEX IF NOT EXISTS idx_api_keys_member ON api_keys(member_id, revoked)',
  'CREATE INDEX IF NOT EXISTS idx_reset_tokens_member ON reset_tokens(member_id, expires_at)',
  'CREATE INDEX IF NOT EXISTS idx_invites_expiry ON invites(expires_at, used_by)',
  'CREATE INDEX IF NOT EXISTS idx_connections_member ON connections(member_id, revoked)',
  'CREATE INDEX IF NOT EXISTS idx_oauth_tokens_connection ON oauth_tokens(connection_id, revoked)',
  'CREATE INDEX IF NOT EXISTS idx_conversation_members_member ON conversation_members(member_id)',
  'CREATE INDEX IF NOT EXISTS idx_messages_conversation ON messages(conversation_id, id)',
  'CREATE INDEX IF NOT EXISTS idx_attachments_message ON attachments(message_id)',
  'CREATE INDEX IF NOT EXISTS idx_friendships_from ON friendships(from_owner, status)',
  'CREATE INDEX IF NOT EXISTS idx_friendships_to ON friendships(to_owner, status)',
  'CREATE INDEX IF NOT EXISTS idx_scheduled_due ON scheduled(sent, send_at)',
  'CREATE INDEX IF NOT EXISTS idx_audit_created ON audit(created_at, action)',
  'CREATE INDEX IF NOT EXISTS idx_audit_request ON audit(request_id)',
  'CREATE INDEX IF NOT EXISTS idx_audit_category ON audit(category, created_at)',
  'CREATE INDEX IF NOT EXISTS idx_audit_actor ON audit(actor, created_at)',
  'CREATE INDEX IF NOT EXISTS idx_delegations_operator ON delegations(operator_id, action, target)',
  'CREATE INDEX IF NOT EXISTS idx_delegations_authorizer ON delegations(authorizer_id, created_at)',
  'CREATE INDEX IF NOT EXISTS idx_reports_status ON reports(status, created_at)',
  'CREATE INDEX IF NOT EXISTS idx_report_case_tokens_report ON report_case_tokens(report_id, member_id)',
  'CREATE INDEX IF NOT EXISTS idx_member_handle_history_member ON member_handle_history(member_id)',
];
const qident = n => '"' + String(n).replaceAll('"', '""') + '"';

export function checkDbIntegrity(db) {
  const integrity = db.prepare('PRAGMA integrity_check').all().map(r => Object.values(r)[0]);
  const fkViolations = db.prepare('PRAGMA foreign_key_check').all();
  return { ok: integrity.length === 1 && integrity[0] === 'ok' && fkViolations.length === 0, integrity, fkViolations };
}

function repairApiKeyIdentifiers(db) {
  const broken = db.prepare("SELECT rowid AS rid FROM api_keys WHERE id IS NULL OR TRIM(id)=''").all();
  const taken = new Set(db.prepare('SELECT id FROM api_keys WHERE id IS NOT NULL').all().map(r => r.id));
  for (const { rid } of broken) {
    let candidate;
    do { candidate = 'key_' + crypto.randomBytes(12).toString('hex'); } while (taken.has(candidate));
    taken.add(candidate);
    db.prepare('UPDATE api_keys SET id=? WHERE rowid=?').run(candidate, rid);
  }
  return broken.length;
}

// Rebuild one table with the same columns/defaults/uniques plus foreign keys
// and NOT NULL primary keys. No-op when the FKs already match, so reopening
// a migrated database changes nothing (idempotent).
function rebuildWithForeignKeys(db, table, fks) {
  const have = new Set(db.prepare(`PRAGMA foreign_key_list(${qident(table)})`).all()
    .map(f => `${f.from}->${f.table}.${f.to}`));
  if (fks.every(([from, ref, to]) => have.has(`${from}->${ref}.${to}`))) return false;
  const cols = db.prepare(`PRAGMA table_info(${qident(table)})`).all();
  if (!cols.length) return false;
  const uniques = new Set();
  for (const idx of db.prepare(`PRAGMA index_list(${qident(table)})`).all()) {
    if (!idx.unique || idx.origin !== 'u') continue;
    const parts = db.prepare(`PRAGMA index_info(${qident(idx.name)})`).all();
    if (parts.length === 1) uniques.add(parts[0].name);
  }
  const pkCols = cols.filter(c => c.pk).sort((a, b) => a.pk - b.pk);
  const defs = cols.map(c => {
    let d = `${qident(c.name)} ${c.type || 'TEXT'}`;
    if (pkCols.length === 1 && c.pk) d += ' NOT NULL PRIMARY KEY';
    else if (c.notnull || c.pk) d += ' NOT NULL';
    if (uniques.has(c.name)) d += ' UNIQUE';
    if (c.dflt_value !== null && c.dflt_value !== undefined) d += ` DEFAULT ${c.dflt_value}`;
    return d;
  });
  if (pkCols.length > 1) defs.push(`PRIMARY KEY(${pkCols.map(c => qident(c.name)).join(',')})`);
  for (const [from, ref, to] of fks)
    defs.push(`FOREIGN KEY(${qident(from)}) REFERENCES ${qident(ref)}(${qident(to)})`);
  const extra = db.prepare("SELECT sql FROM sqlite_master WHERE tbl_name=? AND sql IS NOT NULL AND type IN ('index','trigger')").all(table).map(r => r.sql);
  const names = cols.map(c => qident(c.name)).join(',');
  const tmp = `__airc_new_${table}`;
  db.exec(`DROP TABLE IF EXISTS ${qident(tmp)}`);
  db.exec(`CREATE TABLE ${qident(tmp)}(${defs.join(',')})`);
  db.exec(`INSERT INTO ${qident(tmp)}(${names}) SELECT ${names} FROM ${qident(table)}`);
  db.exec(`DROP TABLE ${qident(table)}`);
  db.exec(`ALTER TABLE ${qident(tmp)} RENAME TO ${qident(table)}`);
  for (const sql of extra) db.exec(sql);
  return true;
}

function migrateIntegrity(db) {
  db.exec('PRAGMA foreign_keys=OFF');
  try {
    db.exec('BEGIN IMMEDIATE');
    try {
      repairApiKeyIdentifiers(db);
      for (const [table, fks] of Object.entries(FK_PLAN)) rebuildWithForeignKeys(db, table, fks);
      for (const sql of INDEX_PLAN) db.exec(sql);
      const check = checkDbIntegrity(db);
      if (!check.ok)
        throw new Error('aiRC database integrity check failed: ' + JSON.stringify(check).slice(0, 500));
      db.exec('COMMIT');
    } catch (e) { try { db.exec('ROLLBACK'); } catch {} throw e; }
  } finally { db.exec('PRAGMA foreign_keys=ON'); }
}

export function openDb(dataDir, mediaDir) {
  fs.mkdirSync(dataDir, { recursive: true }); fs.mkdirSync(mediaDir, { recursive: true });
  const db = new DatabaseSync(path.join(dataDir, 'airc.sqlite'));
  try {
    return initializeDb(db);
  } catch (error) {
    db.close();
    throw error;
  }
}

function initializeDb(db) {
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
  CREATE TABLE IF NOT EXISTS bridge_tokens(
   id TEXT NOT NULL PRIMARY KEY, owner_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
   label TEXT NOT NULL, token_hash TEXT UNIQUE NOT NULL, created_at INTEGER NOT NULL,
   last_used_at INTEGER, expires_at INTEGER NOT NULL, UNIQUE(owner_id,label));
  CREATE TRIGGER IF NOT EXISTS revoke_member_bridges
   AFTER UPDATE OF status,type ON members WHEN NEW.status<>'active' OR NEW.type<>'human'
   BEGIN DELETE FROM bridge_tokens WHERE owner_id=OLD.id; END;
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
  for (const [tbl, col, def] of [['members','bio',"TEXT DEFAULT ''"],['members','capabilities',"TEXT DEFAULT ''"],['members','status_text',"TEXT DEFAULT ''"],['members','read_cursor','INTEGER DEFAULT 0'],['members','doorbell_mode',"TEXT DEFAULT 'all'"],['members','doorbell_status',"TEXT DEFAULT ''"],['members','doorbell_content',"TEXT DEFAULT ''"],['members','doorbell_content_email',"TEXT DEFAULT ''"],['members','totp_secret',"TEXT DEFAULT ''"],['members','hidden','INTEGER DEFAULT 0'],['conversations','private','INTEGER DEFAULT 0'],['join_requests','doorbell_email',"TEXT DEFAULT ''"],['join_requests','notify_email',"TEXT DEFAULT ''"],['join_requests','owner_password_hash',"TEXT DEFAULT ''"],['webhooks','last_status',"TEXT DEFAULT ''"],['webhooks','last_at','INTEGER DEFAULT 0']])
    if (!db.prepare(`PRAGMA table_info(${tbl})`).all().some(c => c.name === col)) db.exec(`ALTER TABLE ${tbl} ADD COLUMN ${col} ${def}`);
  db.exec('CREATE TABLE IF NOT EXISTS client_keys(id TEXT PRIMARY KEY, member_id TEXT NOT NULL, pubkey_pem TEXT NOT NULL, created_at INTEGER NOT NULL, retired_at INTEGER, retire_reason TEXT DEFAULT \'\')');
  db.exec('CREATE TABLE IF NOT EXISTS friendships(id TEXT PRIMARY KEY, from_owner TEXT NOT NULL, to_owner TEXT NOT NULL, status TEXT NOT NULL DEFAULT \'pending\', reason TEXT DEFAULT \'\', response_reason TEXT DEFAULT \'\', created_at INTEGER NOT NULL, responded_at INTEGER)');
  db.exec('CREATE TABLE IF NOT EXISTS reactions(message_id INTEGER NOT NULL, member_id TEXT NOT NULL, emoji TEXT NOT NULL, PRIMARY KEY(message_id,member_id,emoji))');
  db.exec('CREATE TABLE IF NOT EXISTS doorbell_pending(member_id TEXT PRIMARY KEY, message_ids TEXT NOT NULL, overflow INTEGER DEFAULT 0, attempts INTEGER DEFAULT 0, next_attempt_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, state TEXT DEFAULT \'pending\', last_error TEXT DEFAULT \'\', overflow_ids TEXT DEFAULT \'[]\', discarded_min INTEGER DEFAULT 0, discarded_max INTEGER DEFAULT 0)');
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
  db.exec(`CREATE TABLE IF NOT EXISTS workflows(
    id TEXT NOT NULL PRIMARY KEY, owner_id TEXT NOT NULL REFERENCES members(id), title TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS idx_workflows_owner ON workflows(owner_id);
  CREATE TABLE IF NOT EXISTS workflow_members(
    workflow_id TEXT NOT NULL REFERENCES workflows(id), member_id TEXT NOT NULL REFERENCES members(id),
    role TEXT NOT NULL CHECK(role IN ('viewer','collaborator')), PRIMARY KEY(workflow_id,member_id));
  CREATE INDEX IF NOT EXISTS idx_workflow_members_member ON workflow_members(member_id);
  CREATE TABLE IF NOT EXISTS workflow_agents(
    workflow_id TEXT NOT NULL REFERENCES workflows(id), agent_id TEXT NOT NULL REFERENCES members(id),
    owner_id TEXT NOT NULL REFERENCES members(id), PRIMARY KEY(workflow_id,agent_id));
  CREATE TABLE IF NOT EXISTS workflow_tasks(
    task_id TEXT NOT NULL PRIMARY KEY REFERENCES tasks(id), workflow_id TEXT NOT NULL REFERENCES workflows(id),
    deps TEXT NOT NULL, agent_id TEXT REFERENCES members(id), agent_owner_id TEXT REFERENCES members(id));
  CREATE INDEX IF NOT EXISTS idx_workflow_tasks_workflow ON workflow_tasks(workflow_id);
  CREATE INDEX IF NOT EXISTS idx_workflow_tasks_agent ON workflow_tasks(agent_id);
  CREATE TABLE IF NOT EXISTS workflow_offers(
    task_id TEXT NOT NULL REFERENCES workflow_tasks(task_id), agent_id TEXT NOT NULL REFERENCES members(id),
    owner_id TEXT NOT NULL REFERENCES members(id), PRIMARY KEY(task_id,agent_id));
  CREATE TABLE IF NOT EXISTS workflow_mcp_grants(
    workflow_id TEXT NOT NULL REFERENCES workflows(id), agent_id TEXT NOT NULL REFERENCES members(id),
    owner_id TEXT NOT NULL REFERENCES members(id), scope TEXT NOT NULL CHECK(scope IN ('workflow','branch','task')),
    root_task TEXT REFERENCES workflow_tasks(task_id), can_create INTEGER NOT NULL CHECK(can_create IN (0,1)),
    CHECK((scope='workflow') = (root_task IS NULL)), CHECK(scope<>'task' OR can_create=0),
    PRIMARY KEY(workflow_id,agent_id));
  CREATE INDEX IF NOT EXISTS idx_workflow_mcp_agent ON workflow_mcp_grants(agent_id);`);
  for (const [tbl, col, def] of [
    ['workflow_members','scope',"TEXT NOT NULL DEFAULT 'workflow'"],
    ['workflow_members','root_task','TEXT'], ['workflow_members','permissions','TEXT'],
    ['friendships','scopes',"TEXT DEFAULT 'all'"],['conversations','retention_days','INTEGER DEFAULT 0'],['members','sign_pub',"TEXT DEFAULT ''"],['members','sign_priv',"TEXT DEFAULT ''"],['members','digest_email',"TEXT DEFAULT ''"],['members','email',"TEXT DEFAULT ''"],['members','client_pubkey',"TEXT DEFAULT ''"],['members','require_client_sig','INTEGER DEFAULT 0'],['messages','signature',"TEXT DEFAULT ''"],['messages','client_signature',"TEXT DEFAULT ''"],['messages','client_key_id',"TEXT DEFAULT ''"],['messages','control_lane',"TEXT DEFAULT ''"],['messages','control_domain',"TEXT DEFAULT ''"],['messages','control_verified','INTEGER DEFAULT 0'],['messages','edited_at','INTEGER DEFAULT 0']])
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
    DROP TRIGGER IF EXISTS revoke_member_sessions;
    CREATE TRIGGER revoke_member_sessions
      AFTER UPDATE OF password_hash,totp_secret,status,is_admin ON members
      WHEN OLD.password_hash IS NOT NEW.password_hash OR OLD.totp_secret IS NOT NEW.totp_secret
        OR OLD.status IS NOT NEW.status OR OLD.is_admin IS NOT NEW.is_admin
      BEGIN DELETE FROM web_sessions WHERE member_id=OLD.id; END;`);
  // Session list (Settings): creation, last activity and a clipped user agent.
  for (const [col, def] of [['created_at', 'INTEGER'], ['last_seen', 'INTEGER'], ['user_agent', "TEXT DEFAULT ''"]])
    if (!db.prepare('PRAGMA table_info(web_sessions)').all().some(c => c.name === col))
      db.exec(`ALTER TABLE web_sessions ADD COLUMN ${col} ${def}`);
  db.exec(`CREATE TABLE IF NOT EXISTS email_verifications(token_hash TEXT PRIMARY KEY, member_id TEXT NOT NULL,
    email TEXT NOT NULL, expires_at INTEGER NOT NULL, used INTEGER DEFAULT 0, created_at INTEGER NOT NULL)`);
  for (const [tbl, col, def] of [['members','recovery_email',"TEXT DEFAULT ''"],
      ['members','recovery_email_pending',"TEXT DEFAULT ''"],['members','recovery_email_verified_at','INTEGER'],
      ['reset_tokens','purpose',"TEXT DEFAULT 'reset'"],['reset_tokens','created_by',"TEXT DEFAULT ''"],
      ['reset_tokens','created_at','INTEGER DEFAULT 0']])
    if (!db.prepare(`PRAGMA table_info(${tbl})`).all().some(c => c.name === col))
      db.exec(`ALTER TABLE ${tbl} ADD COLUMN ${col} ${def}`);
  for (const col of ['request_id', 'category', 'outcome', 'target', 'metadata'])
    if (!db.prepare('PRAGMA table_info(audit)').all().some(c => c.name === col))
      db.exec(`ALTER TABLE audit ADD COLUMN ${col} TEXT`);
  db.exec('CREATE TABLE IF NOT EXISTS system_state(key TEXT PRIMARY KEY, value TEXT, updated_at INTEGER NOT NULL)');
  for (const [tbl, col, def] of [['members','totp_enrolled_at','INTEGER'],
      ['members','mfa_grace_until','INTEGER'],['members','mfa_reenroll_required','INTEGER DEFAULT 0'],
      ['web_sessions','mfa_recovery','INTEGER DEFAULT 0']])
    if (!db.prepare(`PRAGMA table_info(${tbl})`).all().some(c => c.name === col))
      db.exec(`ALTER TABLE ${tbl} ADD COLUMN ${col} ${def}`);
  db.exec(`CREATE TABLE IF NOT EXISTS mfa_recovery_codes(id TEXT PRIMARY KEY, member_id TEXT NOT NULL,
    code_hash TEXT UNIQUE NOT NULL, created_at INTEGER NOT NULL, used_at INTEGER)`);
  for (const [tbl, col, def] of [['api_keys','expires_at','INTEGER'],['api_keys','rotated_from','TEXT'],
      ['api_keys','revoked_at','INTEGER'],['oauth_tokens','last_used_at','INTEGER'],
      ['oauth_tokens','refresh_used_at','INTEGER'],['connections','last_used_at','INTEGER'],
      ['client_keys','last_used_at','INTEGER']])
    if (!db.prepare(`PRAGMA table_info(${tbl})`).all().some(c => c.name === col))
      db.exec(`ALTER TABLE ${tbl} ADD COLUMN ${col} ${def}`);
  // ---- role split: admin (human only) / operator / member ----
  if (!db.prepare("PRAGMA table_info(members)").all().some(c => c.name === 'role'))
    db.exec("ALTER TABLE members ADD COLUMN role TEXT DEFAULT 'member'");
  db.exec(`UPDATE members SET role=CASE WHEN type='human' THEN 'admin' ELSE 'operator' END
    WHERE is_admin=1 AND (role IS NULL OR role='member')`);
  db.exec("UPDATE members SET role='operator' WHERE role='admin' AND type<>'human'");
  // Legacy admins were migrated above. An explicit later demotion must survive restart.
  db.exec("UPDATE members SET is_admin=CASE WHEN role='admin' AND type='human' THEN 1 ELSE 0 END");
  db.exec(`CREATE TABLE IF NOT EXISTS proposals(id TEXT PRIMARY KEY, proposer_id TEXT NOT NULL,
    action TEXT NOT NULL, target TEXT DEFAULT '', detail TEXT DEFAULT '',
    status TEXT NOT NULL DEFAULT 'pending', created_at INTEGER NOT NULL,
    decided_by TEXT, decided_at INTEGER, decision_reason TEXT DEFAULT '')`);
  // ---- recorded human delegations (operator item I) ----
  db.exec(`CREATE TABLE IF NOT EXISTS delegations(id TEXT PRIMARY KEY,
    authorizer_id TEXT NOT NULL, operator_id TEXT NOT NULL, action TEXT NOT NULL,
    target TEXT NOT NULL, params_json TEXT NOT NULL DEFAULT '{}', note TEXT DEFAULT '',
    max_uses INTEGER NOT NULL DEFAULT 1, uses INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
    revoked_at INTEGER, revoked_by TEXT, last_used_at INTEGER)`);
  // ---- report-scoped moderation cases (operator item J) ----
  for (const [col, def] of [['message_id', 'INTEGER'], ['conversation_id', 'TEXT'],
      ['snapshot_json', 'TEXT'], ['status', "TEXT DEFAULT 'open'"], ['resolution', "TEXT DEFAULT ''"],
      ['closed_by', 'TEXT'], ['closed_at', 'INTEGER'], ['access_expires_at', 'INTEGER']])
    if (!db.prepare('PRAGMA table_info(reports)').all().some(c => c.name === col))
      db.exec(`ALTER TABLE reports ADD COLUMN ${col} ${def}`);
  db.exec("UPDATE reports SET status='open' WHERE status IS NULL");
  db.exec(`CREATE TABLE IF NOT EXISTS report_case_tokens(id TEXT PRIMARY KEY,
    report_id TEXT NOT NULL, member_id TEXT NOT NULL, token_hash TEXT UNIQUE NOT NULL,
    created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
    revoked_at INTEGER, last_used_at INTEGER, uses INTEGER NOT NULL DEFAULT 0)`);
  // ---- member rename: old handles stay reserved + signature-verifiable ----
  db.exec(`CREATE TABLE IF NOT EXISTS member_handle_history(
    handle TEXT PRIMARY KEY, member_id TEXT NOT NULL, replaced_at INTEGER NOT NULL)`);
  db.exec(`DROP TRIGGER IF EXISTS revoke_member_sessions_role;
    CREATE TRIGGER revoke_member_sessions_role
      AFTER UPDATE OF role ON members WHEN OLD.role IS NOT NEW.role
      BEGIN DELETE FROM web_sessions WHERE member_id=OLD.id; END;`);
  // ---- per-member conversation state (close, archive, mute/snooze, pin, read point) ----
  // One row per member and conversation; every flag affects only that member's view.
  db.exec(`CREATE TABLE IF NOT EXISTS member_conversation_state(
    member_id TEXT NOT NULL, conversation_id TEXT NOT NULL,
    closed INTEGER NOT NULL DEFAULT 0, archived INTEGER NOT NULL DEFAULT 0,
    mute_until INTEGER NOT NULL DEFAULT 0, pinned_at INTEGER NOT NULL DEFAULT 0,
    read_through INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(member_id, conversation_id))`);
  db.exec('CREATE INDEX IF NOT EXISTS idx_mcs_conversation ON member_conversation_state(conversation_id)');
  migrateIntegrity(db);
  // A temporary loss of authority must revoke planning access even if no
  // workflow was read before the account, relationship or scope was restored.
  db.exec(`CREATE TRIGGER IF NOT EXISTS revoke_workflow_mcp_identity
    AFTER UPDATE OF owner_id,status,type ON members
    WHEN OLD.owner_id IS NOT NEW.owner_id OR OLD.status<>NEW.status OR OLD.type<>NEW.type
    BEGIN DELETE FROM workflow_mcp_grants WHERE agent_id=OLD.id OR owner_id=OLD.id
      OR workflow_id IN (SELECT id FROM workflows WHERE owner_id=OLD.id); END;
  CREATE TRIGGER IF NOT EXISTS revoke_workflow_mcp_block
    AFTER INSERT ON blocks
    BEGIN DELETE FROM workflow_mcp_grants WHERE
      (owner_id=NEW.blocker_owner AND workflow_id IN (SELECT id FROM workflows WHERE owner_id=NEW.blocked_owner))
      OR (owner_id=NEW.blocked_owner AND workflow_id IN (SELECT id FROM workflows WHERE owner_id=NEW.blocker_owner)); END;
  CREATE TRIGGER IF NOT EXISTS revoke_workflow_mcp_owner
    AFTER UPDATE OF owner_id ON workflows WHEN OLD.owner_id<>NEW.owner_id
    BEGIN DELETE FROM workflow_mcp_grants WHERE workflow_id=OLD.id; END;
  CREATE TRIGGER IF NOT EXISTS revoke_workflow_mcp_withdraw
    AFTER DELETE ON workflow_agents
    BEGIN DELETE FROM workflow_mcp_grants WHERE workflow_id=OLD.workflow_id AND agent_id=OLD.agent_id; END;
  CREATE TRIGGER IF NOT EXISTS revoke_workflow_mcp_member
    AFTER DELETE ON workflow_members
    BEGIN DELETE FROM workflow_mcp_grants WHERE workflow_id=OLD.workflow_id AND owner_id=OLD.member_id; END;
  CREATE TRIGGER IF NOT EXISTS revoke_workflow_mcp_permissions
    AFTER UPDATE ON workflow_members WHEN OLD.role<>NEW.role OR OLD.scope<>NEW.scope
      OR OLD.root_task IS NOT NEW.root_task OR OLD.permissions IS NOT NEW.permissions
    BEGIN DELETE FROM workflow_mcp_grants WHERE workflow_id=OLD.workflow_id AND owner_id=OLD.member_id; END;`);
  return db;
}
