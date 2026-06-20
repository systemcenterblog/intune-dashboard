// Thin Microsoft Graph wrapper, ported from index.html's graphGet/graphGetAll.
// Decoupled from chrome.* APIs: callers pass a getToken() function.

const GRAPH_BASE = 'https://graph.microsoft.com/';

export async function graphGet(path, getToken, opts = {}) {
  const token = await getToken();
  if (!token) throw new Error('Not signed in');

  const url = path.startsWith('http') ? path : `${GRAPH_BASE}${path}`;
  const res = await fetch(url, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/json',
      ...(opts.headers || {})
    }
  });

  if (!res.ok) {
    let detail = '';
    try {
      const body = await res.json();
      detail = body?.error?.message || '';
    } catch {
      // ignore non-JSON error bodies
    }
    throw new Error(`Graph request failed (${res.status}): ${detail || res.statusText}`);
  }

  return res.json();
}

export async function graphGetAll(initialPath, getToken) {
  let path = initialPath;
  const all = [];
  while (path) {
    const data = await graphGet(path, getToken);
    if (data.value) all.push(...data.value);
    const next = data['@odata.nextLink'];
    path = next ? next.replace(GRAPH_BASE, '') : null;
  }
  return all;
}
