import { pushChatPath } from './browser-push.mjs';
// aiRC web push: VAPID + RFC 8291 aes128gcm, zero-dependency.
import { VAPID_SUBJECT } from './config.mjs';
import { safeFetchPublic } from './ssrf.mjs';
import crypto from 'node:crypto';

// `post` is a test-only seam: it defaults to the SSRF-guarded fetch, and server.mjs
// never passes it, so no request, environment variable or config can change the
// transport in production. Tests pass a fake to observe which endpoints would be
// contacted for a real message, without touching the network.
export function createPush({ db, now, memberById, canAccess, areFriends, wakeSuppressed = () => false, post = safeFetchPublic }) {
  function getVapid() {
    db.exec('CREATE TABLE IF NOT EXISTS kv(key TEXT PRIMARY KEY, value TEXT)');
    const row = db.prepare("SELECT value FROM kv WHERE key='vapid'").get();
    if (row) return JSON.parse(row.value);
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const jwkPub = publicKey.export({ format: 'jwk' });
    const raw = Buffer.concat([Buffer.from([4]), Buffer.from(jwkPub.x, 'base64url'), Buffer.from(jwkPub.y, 'base64url')]);
    const v = { pub: raw.toString('base64url'), priv: privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64') };
    db.prepare("INSERT INTO kv(key,value) VALUES('vapid',?)").run(JSON.stringify(v));
    return v;
  }
  function hkdf(salt, ikm, info, len) {
    const prk = crypto.createHmac('sha256', salt).update(ikm).digest();
    let out = Buffer.alloc(0), t = Buffer.alloc(0);
    for (let i = 1; out.length < len; i++) { t = crypto.createHmac('sha256', prk).update(Buffer.concat([t, info, Buffer.from([i])])).digest(); out = Buffer.concat([out, t]); }
    return out.subarray(0, len);
  }
  async function sendPush(sub, payloadObj) {
    const vapid = getVapid();
    const endpoint = new URL(sub.endpoint);
    const header = Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'ES256' })).toString('base64url');
    const claims = Buffer.from(JSON.stringify({ aud: endpoint.origin, exp: Math.floor(now() / 1000) + 3600, sub: VAPID_SUBJECT })).toString('base64url');
    const signing = `${header}.${claims}`;
    const priv = crypto.createPrivateKey({ key: Buffer.from(vapid.priv, 'base64'), type: 'pkcs8', format: 'der' });
    const sig = crypto.sign('sha256', Buffer.from(signing), { key: priv, dsaEncoding: 'ieee-p1363' }).toString('base64url');
    // RFC8291 encryption
    const uaPub = Buffer.from(sub.p256dh, 'base64url'), authSecret = Buffer.from(sub.auth, 'base64url');
    const ecdh = crypto.createECDH('prime256v1'); const asPub = ecdh.generateKeys();
    const shared = ecdh.computeSecret(uaPub);
    const salt = crypto.randomBytes(16);
    const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), uaPub, asPub]);
    const ikm = hkdf(authSecret, shared, keyInfo, 32);
    const cek = hkdf(salt, ikm, Buffer.from('Content-Encoding: aes128gcm\0'), 16);
    const nonce = hkdf(salt, ikm, Buffer.from('Content-Encoding: nonce\0'), 12);
    const plain = Buffer.concat([Buffer.from(JSON.stringify(payloadObj)), Buffer.from([2])]);
    const cipher = crypto.createCipheriv('aes-128-gcm', cek, nonce);
    const enc = Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
    const rs = Buffer.alloc(4); rs.writeUInt32BE(4096);
    const body = Buffer.concat([salt, rs, Buffer.from([asPub.length]), asPub, enc]);
    const r = await post(sub.endpoint, { method: 'POST', headers: {
      authorization: `vapid t=${signing}.${sig}, k=${vapid.pub}`,
      'content-encoding': 'aes128gcm', 'content-type': 'application/octet-stream', ttl: '3600' }, body, signal: AbortSignal.timeout(10000) });
    if (r.status === 404 || r.status === 410) db.prepare('DELETE FROM push_subs WHERE id=?').run(sub.id);
    return r.status;
  }
  const lastPush = new Map(); // member_id:conversation_id -> ts (coalesce: Chrome revokes notification permission for spammy sites)
  function firePush(message) {
    for (const sub of db.prepare('SELECT * FROM push_subs WHERE member_id<>?').all(message.sender_id)) {
      const m = memberById(sub.member_id);
      // Suspended and deleted recipients get no push. Suspension removes their subscriptions,
      // so re-enabling does not bring them back; the member subscribes again.
      if (!m || m.status !== 'active' || !canAccess({ member: m, scopes: [], connection: null }, message.conversation_id)) continue;
      if (!areFriends(m, memberById(message.sender_id))) continue; // friends only; a block also lands here
      if (wakeSuppressed(m.id, message.conversation_id)) continue; // muted, snoozed or archived: no push
      const k = sub.member_id + ':' + message.conversation_id, t = Date.now();
      if (t - (lastPush.get(k) || 0) < 60000) continue; // at most 1 push/min per conversation
      lastPush.set(k, t);
      const conv = db.prepare('SELECT name,kind FROM conversations WHERE id=?').get(message.conversation_id);
      sendPush(sub, { title: 'aiRC', body: `New message from ${memberById(message.sender_id)?.display_name}${conv?.name ? ' in #' + conv.name : ''}`, tag: 'airc-' + message.conversation_id, url: pushChatPath(message.conversation_id) }).catch(() => {});
    }
  }
  return { getVapid, sendPush, firePush };
}
