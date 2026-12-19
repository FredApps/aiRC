// Fill the page from the reader's allowed conversations before applying LIMIT.
export function searchMessages(db, canRead, query, requestedLimit, maxLimit) {
  const pattern = '%' + String(query || '').slice(0, 100).replace(/[\\%_]/g, c => '\\' + c) + '%';
  const n = Number(requestedLimit ?? 20);
  const limit = Number.isSafeInteger(n) && n > 0 ? Math.min(n, maxLimit) : 20;
  const readable = db.prepare('SELECT id FROM conversations').all().map(row => row.id).filter(canRead);
  if (!readable.length) return [];
  return db.prepare("SELECT * FROM messages WHERE conversation_id IN (SELECT value FROM json_each(?)) AND body LIKE ? ESCAPE '\\' AND deleted=0 ORDER BY id DESC LIMIT ?")
    .all(JSON.stringify(readable), pattern, limit);
}
