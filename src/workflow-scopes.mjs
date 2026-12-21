const defaults = { create: true, contribute: true };

function invalid(message) {
  throw Object.assign(new Error(message), { status: 400 });
}

export function grant({ role, scope = 'workflow', root = null, permissions = {} }, tasks) {
  if (!['workflow', 'branch', 'task'].includes(scope)) invalid('Invalid scope');
  if (scope === 'workflow' ? root !== null : !tasks.has(root)) invalid('Invalid scope root');
  if (!permissions || typeof permissions !== 'object' || Array.isArray(permissions) ||
      Object.entries(permissions).some(([key, value]) => !Object.hasOwn(defaults, key) || typeof value !== 'boolean'))
    invalid('Invalid permissions');

  const rights = { ...defaults, ...permissions };
  if (role !== 'collaborator') {
    for (const key of Object.keys(rights)) rights[key] = role === 'owner';
  }
  if (scope === 'task') rights.create = false;

  // Dependencies only point to earlier tasks. One pass includes every
  // downstream task, including joins with prerequisites outside the branch.
  const ids = new Set();
  const sees = tid => scope === 'workflow' || ids.has(tid);
  const includesNew = deps => scope === 'workflow' || (scope === 'branch' && deps.some(sees));
  if (scope !== 'workflow') {
    ids.add(root);
    if (scope === 'branch') {
      for (const t of tasks.values()) if (includesNew(t.deps)) ids.add(t.id);
    }
  }
  return { details: { role, scope, root, permissions: rights }, sees, includesNew };
}

export function storedGrant(row, tasks) {
  // Older canvases may store additional rights. Only restore supported keys.
  const stored = row.permissions == null ? defaults : JSON.parse(row.permissions);
  const permissions = {};
  for (const key of Object.keys(defaults)) {
    if (Object.hasOwn(stored, key)) permissions[key] = stored[key];
  }
  return grant({ role: row.role, scope: row.scope, root: row.root_task, permissions }, tasks);
}
