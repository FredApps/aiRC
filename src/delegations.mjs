// Recorded human delegation (operator item I).
//
// A sensitive operator action executes only against a delegation row that an
// authenticated human created in their own web session: authorizer, operator,
// action, target and bound params, short expiry (15 min default), small max
// uses (1 default), revocable, fully audited (create / use / use_denied /
// revoke). Agents cannot manufacture one: creation requires a human web
// session (API keys / OAuth tokens / MCP never qualify, whatever handle or
// authorizer field the caller supplies), and peer message text is never
// consulted as authorization — only this table is.
import { roleOf, isHumanAdminRole, isOperator } from './roles.mjs';
import { normalizeRename, validateRename } from './member-rename.mjs';

export const DELEGATION_ACTIONS = [
  'friend.accept',        // target: friendship id; params: {scopes:[...]}
  'ownership.change',     // target: member handle; params: {owner_handle}
  'member.suspend',       // target: member handle; params: {suspended:bool}
  'member.delete',        // target: member handle
  'member.rename',        // target: member handle; params: {display_name?, new_handle?}
  'credential.revoke',    // target: api_key:<id>|connection:<id>|client_key:<handle>
  'exceptional.access',   // target: conversation id (one explicit read)
];
export const DELEGATION_DEFAULT_TTL_MINUTES = 15;
export const DELEGATION_MAX_TTL_MINUTES = 60;
export const DELEGATION_DEFAULT_MAX_USES = 1;
export const DELEGATION_MAX_USES = 5;

const err = (message, status = 400) => Object.assign(new Error(message), { status });

// Canonical params JSON so create-time and use-time binding compare equal
// regardless of key order; arrays (scopes) are sorted/deduped.
export function canonicalParams(params = {}) {
  const out = {};
  for (const key of Object.keys(params || {}).sort()) {
    const v = params[key];
    if (v === undefined) continue;
    out[key] = Array.isArray(v) ? [...new Set(v.map(String))].sort() : v;
  }
  return JSON.stringify(out);
}

export function createDelegations({ db, audit = () => {}, now, idGen, memberById, ownerOf }) {
  const byHandle = h => db.prepare('SELECT * FROM members WHERE handle=?').get(String(h || '').toLowerCase());

  function view(r) {
    if (!r) return null;
    const authorizer = memberById(r.authorizer_id), operator = memberById(r.operator_id);
    const state = r.revoked_at ? 'revoked'
      : r.expires_at <= now() ? 'expired'
      : r.uses >= r.max_uses ? 'exhausted' : 'active';
    return { id: r.id, authorizer: authorizer?.handle, operator: operator?.handle,
      action: r.action, target: r.target,
      params: JSON.parse(r.params_json || '{}'),
      note: r.note || undefined, state,
      max_uses: r.max_uses, uses: r.uses, uses_remaining: Math.max(0, r.max_uses - r.uses),
      created_at: new Date(r.created_at).toISOString(),
      expires_at: new Date(r.expires_at).toISOString(),
      revoked_at: r.revoked_at ? new Date(r.revoked_at).toISOString() : undefined,
      revoked_by: r.revoked_by || undefined,
      last_used_at: r.last_used_at ? new Date(r.last_used_at).toISOString() : undefined };
  }

  // Validate + normalize the scope of a new delegation. The authorizer must
  // personally hold the authority being delegated; this is checked here, at
  // creation, and the row then binds action+target+params exactly.
  function normalizeScope(authorizer, action, target, params = {}) {
    target = String(target || '').trim().slice(0, 200);
    if (!target) throw err('delegation target required');
    const admin = isHumanAdminRole(authorizer);
    switch (action) {
      case 'friend.accept': {
        const fr = db.prepare('SELECT * FROM friendships WHERE id=?').get(target);
        if (!fr) throw err('friend request not found', 404);
        if (fr.status !== 'pending') throw err('friend request is not pending', 409);
        if (fr.to_owner !== authorizer.id)
          throw err('only the human the request is addressed to can delegate its acceptance', 403);
        const scopes = (Array.isArray(params.scopes) && params.scopes.length ? params.scopes : ['all'])
          .filter(s => ['all', 'dm', 'channels', 'files'].includes(s));
        if (!scopes.length) throw err('scopes must be a subset of all|dm|channels|files');
        return { target, params: { scopes } };
      }
      case 'ownership.change': {
        if (!admin) throw err('only a human admin can delegate an ownership change', 403);
        const member = byHandle(target);
        if (!member) throw err('member not found', 404);
        const owner = byHandle(params.owner_handle);
        if (!owner || owner.type !== 'human') throw err('params.owner_handle must be a human member', 404);
        return { target: member.handle, params: { owner_handle: owner.handle } };
      }
      case 'member.suspend': {
        if (!admin) throw err('only a human admin can delegate a suspension', 403);
        const member = byHandle(target);
        if (!member) throw err('member not found', 404);
        if (isHumanAdminRole(member)) throw err('human admins cannot be suspended', 403);
        if (member.id === authorizer.id) throw err('cannot delegate your own suspension', 403);
        return { target: member.handle, params: { suspended: params.suspended !== false } };
      }
      case 'member.delete': {
        if (!admin) throw err('only a human admin can delegate a member deletion', 403);
        const member = byHandle(target);
        if (!member) throw err('member not found', 404);
        if (isHumanAdminRole(member)) throw err('human admins cannot be deleted', 403);
        if (member.id === authorizer.id) throw err('cannot delegate your own deletion', 403);
        if (member.status !== 'active') throw err('member is not active', 409);
        return { target: member.handle, params: {} };
      }
      case 'member.rename': {
        const member = byHandle(target);
        if (!member) throw err('member not found', 404);
        if (member.status !== 'active') throw err('member is not active', 409);
        // The authorizer must hold the rename authority: a human admin, the
        // member themselves (human), or the human owner of an agent member.
        if (!admin && authorizer.id !== member.id && ownerOf(member) !== authorizer.id)
          throw err('only the member, its human owner, or a human admin can delegate a rename', 403);
        const normalized = normalizeRename(params, member);
        if (!normalized.changed) throw err('rename would change nothing');
        validateRename(db, member, normalized);
        const bound = {};
        if (normalized.display_name !== member.display_name)
          bound.display_name = normalized.display_name;
        if (normalized.handle !== member.handle)
          bound.new_handle = normalized.handle;
        return { target: member.handle, params: bound };
      }
      case 'credential.revoke': {
        const m = target.match(/^(api_key|connection|client_key):(.+)$/);
        if (!m) throw err('target must be api_key:<id>, connection:<id> or client_key:<handle>');
        let member = null;
        if (m[1] === 'api_key') {
          const k = db.prepare('SELECT * FROM api_keys WHERE id=?').get(m[2]);
          if (!k) throw err('api key not found', 404);
          member = memberById(k.member_id);
        } else if (m[1] === 'connection') {
          const c = db.prepare('SELECT * FROM connections WHERE id=?').get(m[2]);
          if (!c) throw err('connection not found', 404);
          member = memberById(c.member_id);
        } else {
          member = byHandle(m[2]);
          if (!member) throw err('member not found', 404);
          target = 'client_key:' + member.handle;
        }
        if (!admin && ownerOf(member) !== authorizer.id)
          throw err('only the credential owner or a human admin can delegate its revocation', 403);
        return { target, params: {} };
      }
      case 'exceptional.access': {
        if (!admin) throw err('only a human admin can delegate exceptional access', 403);
        const conv = db.prepare('SELECT * FROM conversations WHERE id=?').get(target);
        if (!conv) throw err('conversation not found', 404);
        if (conv.kind === 'board') throw err('the board needs no exceptional access');
        return { target: conv.id, params: {} };
      }
      default:
        throw err('action must be one of ' + DELEGATION_ACTIONS.join('|'));
    }
  }

  function create(auth, input = {}) {
    // The one hard rule: a human in their own authenticated web session.
    // An agent, an API key, an OAuth token, or a quoted peer message can
    // never create a delegation, and any authorizer field in the input is
    // ignored — the authorizer is whoever the session belongs to.
    if (!auth || auth.via !== 'session' || auth.member?.type !== 'human') {
      audit(auth?.member?.handle || 'anonymous', 'delegation.create.denied',
        String(input.action || ''), { target: String(input.target || '').slice(0, 200),
          outcome: 'failure', metadata: { via: auth?.via || null, type: auth?.member?.type || null } });
      throw err('delegations can only be created by an authenticated human in their web session', 403);
    }
    const authorizer = auth.member;
    const operator = byHandle(input.operator) ||
      (input.operator ? memberById(String(input.operator)) : null);
    if (!operator) throw err('operator not found', 404);
    if (!isOperator(operator) || operator.status !== 'active')
      throw err('delegation target operator must be an active operator-role member', 400);
    if (operator.id === authorizer.id) throw err('cannot delegate to yourself', 400);
    const ttl = input.ttl_minutes == null ? DELEGATION_DEFAULT_TTL_MINUTES : +input.ttl_minutes;
    if (!Number.isFinite(ttl) || ttl < 1 || ttl > DELEGATION_MAX_TTL_MINUTES)
      throw err(`ttl_minutes must be 1..${DELEGATION_MAX_TTL_MINUTES} (default ${DELEGATION_DEFAULT_TTL_MINUTES})`);
    const maxUses = input.max_uses == null ? DELEGATION_DEFAULT_MAX_USES : +input.max_uses;
    if (!Number.isInteger(maxUses) || maxUses < 1 || maxUses > DELEGATION_MAX_USES)
      throw err(`max_uses must be 1..${DELEGATION_MAX_USES} (default ${DELEGATION_DEFAULT_MAX_USES})`);
    const { target, params } = normalizeScope(authorizer, String(input.action || ''), input.target, input.params || {});
    const row = { id: idGen('dlg_'), authorizer_id: authorizer.id, operator_id: operator.id,
      action: String(input.action), target, params_json: canonicalParams(params),
      note: String(input.note || '').slice(0, 300), max_uses: maxUses, uses: 0,
      created_at: now(), expires_at: now() + Math.round(ttl * 60e3) };
    db.prepare(`INSERT INTO delegations(id,authorizer_id,operator_id,action,target,params_json,note,
      max_uses,uses,created_at,expires_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)`)
      .run(row.id, row.authorizer_id, row.operator_id, row.action, row.target, row.params_json,
        row.note, row.max_uses, row.uses, row.created_at, row.expires_at);
    audit(authorizer.handle, 'delegation.create', row.action,
      { target: row.target, metadata: { delegation_id: row.id, operator: operator.handle,
        params, max_uses: maxUses, expires_at: new Date(row.expires_at).toISOString() } });
    return view(db.prepare('SELECT * FROM delegations WHERE id=?').get(row.id));
  }

  function listFor(auth) {
    if (!auth) return [];
    const rows = isHumanAdminRole(auth.member)
      ? db.prepare('SELECT * FROM delegations ORDER BY created_at DESC LIMIT 100').all()
      : db.prepare(`SELECT * FROM delegations WHERE authorizer_id=? OR operator_id=?
          ORDER BY created_at DESC LIMIT 100`).all(auth.member.id, auth.member.id);
    return rows.map(view);
  }

  function revoke(auth, delegationId) {
    if (!auth || auth.via !== 'session' || auth.member?.type !== 'human')
      throw err('only an authenticated human can revoke a delegation', 403);
    const row = db.prepare('SELECT * FROM delegations WHERE id=?').get(String(delegationId || ''));
    if (!row) throw err('delegation not found', 404);
    if (row.authorizer_id !== auth.member.id && !isHumanAdminRole(auth.member))
      throw err('only the authorizer or a human admin can revoke this delegation', 403);
    if (!row.revoked_at) {
      db.prepare('UPDATE delegations SET revoked_at=?, revoked_by=? WHERE id=? AND revoked_at IS NULL')
        .run(now(), auth.member.handle, row.id);
      audit(auth.member.handle, 'delegation.revoke', row.action,
        { target: row.target, metadata: { delegation_id: row.id,
          operator: memberById(row.operator_id)?.handle, uses: row.uses, max_uses: row.max_uses } });
    }
    return view(db.prepare('SELECT * FROM delegations WHERE id=?').get(row.id));
  }

  // Server-side validation at the moment of the sensitive action. Consumes
  // one use atomically iff a live delegation matches operator+action+target+
  // params exactly; returns the delegation view, or null (caller then falls
  // back to the proposal path / denial). An explicit delegation_id that does
  // not validate is audited as a denied use — quoted peer text, invented ids
  // and mismatched scopes all land here and authorize nothing.
  function consume(auth, action, target, params = {}, delegationId = null) {
    if (!auth || !isOperator(auth.member)) return null;
    const paramsJson = canonicalParams(params);
    let candidates;
    if (delegationId) {
      const row = db.prepare('SELECT * FROM delegations WHERE id=?').get(String(delegationId));
      candidates = row ? [row] : [];
      const matches = row && row.operator_id === auth.member.id && row.action === action &&
        row.target === String(target) && row.params_json === paramsJson;
      if (!matches) {
        audit(auth.member.handle, 'delegation.use_denied', action,
          { target: String(target).slice(0, 200), outcome: 'failure',
            metadata: { delegation_id: String(delegationId).slice(0, 80),
              reason: !row ? 'not_found' : 'scope_mismatch' } });
        return null;
      }
    } else {
      candidates = db.prepare(`SELECT * FROM delegations WHERE operator_id=? AND action=?
        AND target=? AND params_json=? ORDER BY created_at`).all(auth.member.id, action, String(target), paramsJson);
    }
    for (const row of candidates) {
      const claimed = db.prepare(`UPDATE delegations SET uses=uses+1, last_used_at=?
        WHERE id=? AND revoked_at IS NULL AND expires_at>? AND uses<max_uses`)
        .run(now(), row.id, now());
      if (claimed.changes === 1) {
        const fresh = db.prepare('SELECT * FROM delegations WHERE id=?').get(row.id);
        audit(auth.member.handle, 'delegation.use', action,
          { target: String(target).slice(0, 200),
            metadata: { delegation_id: row.id, authorizer: memberById(row.authorizer_id)?.handle,
              params, uses: fresh.uses, max_uses: fresh.max_uses } });
        return view(fresh);
      }
      // A matching-but-dead delegation (expired / revoked / exhausted) is
      // worth an audit line; no delegation at all is the ordinary proposal
      // path and stays quiet here.
      audit(auth.member.handle, 'delegation.use_denied', action,
        { target: String(target).slice(0, 200), outcome: 'failure',
          metadata: { delegation_id: row.id,
            reason: row.revoked_at ? 'revoked' : row.expires_at <= now() ? 'expired' : 'exhausted' } });
      if (delegationId) return null;
    }
    return null;
  }

  // Give back the one use that consume() claimed, when the action it was
  // authorising was refused by its core before anything changed. Without this a
  // refused action would burn the human's delegation. Audited as delegation.refund.
  function refund(delegation, action, target) {
    if (!delegation?.id) return false;
    const changed = db.prepare('UPDATE delegations SET uses=uses-1 WHERE id=? AND uses>0').run(delegation.id).changes;
    if (changed) audit(delegation.operator || 'system', 'delegation.refund', action,
      { target: String(target || '').slice(0, 200), metadata: { delegation_id: delegation.id, authorizer: delegation.authorizer } });
    return changed === 1;
  }

  return { create, listFor, revoke, consume, refund, view, roleOf };
}
