import { createSyncStore } from './sync-store.js';

export class SyncTransportError extends Error {
  constructor(code, status = 0) { super(code); this.code = code; this.status = status; }
}

export function createSyncTransport(origin) {
  const base = new URL(origin);
  if (base.username || base.password || base.search || base.hash || base.pathname !== '/' ||
      (base.protocol !== 'https:' && !(base.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(base.hostname)))) {
    throw new Error('invalid_sync_origin');
  }
  return async function request(path, token, body) {
    const url = new URL(path, base);
    if (url.origin !== base.origin) throw new SyncTransportError('sync_origin_mismatch');
    const privatePart = url.pathname.startsWith('/api/private/');
    const limit = privatePart ? (url.pathname.endsWith('/manifest') ? 65536 : 8 * 1024 * 1024 + 28) : 256 * 1024;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15000);
    try {
      const encoded = body === undefined ? undefined : JSON.stringify(body);
      if (encoded && new TextEncoder().encode(encoded).length > 256 * 1024) throw new SyncTransportError('request_too_large', 413);
      const response = await fetch(url, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(encoded ? { 'Content-Type': 'application/json' } : {}) },
        body: encoded, signal: controller.signal, credentials: 'omit', cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer'
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new SyncTransportError(response.status === 401 ? 'authorization_required' :
          response.status === 409 ? 'source_conflict' : `http_${response.status}`, response.status);
      }
      const reader = response.body?.getReader();
      if (!reader) throw new SyncTransportError('invalid_response');
      let bytes = 0;
      const chunks = [];
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > limit) { await reader.cancel(); throw new SyncTransportError('response_too_large'); }
        chunks.push(value);
      }
      const data = new Uint8Array(bytes);
      let offset = 0;
      for (const chunk of chunks) { data.set(chunk, offset); offset += chunk.length; }
      if (privatePart) {
        if (response.headers.get('content-type') !== 'application/octet-stream') throw new SyncTransportError('invalid_response');
        return data.buffer;
      }
      try { return JSON.parse(new TextDecoder().decode(data)); }
      catch { throw new SyncTransportError('invalid_response'); }
    } catch (error) {
      if (error instanceof SyncTransportError) throw error;
      throw new SyncTransportError(error.name === 'AbortError' ? 'request_timeout' : 'network_unavailable');
    } finally { clearTimeout(timeout); }
  };
}

export async function openPrivatePackage(origin, id) {
  if (!origin) throw new SyncTransportError('authorization_required', 401);
  if (!/^[a-f0-9]{32}$/.test(id)) throw new SyncTransportError('invalid_private_package_id');
  const request = createSyncTransport(origin);
  const store = createSyncStore();
  try {
    const { credential, blocked } = await store.transaction(tx => ({
      credential: tx.get('credential'), blocked: tx.get('blocked')
    }), 'readonly');
    if (blocked || credential?.origin !== new URL(origin).origin) throw new SyncTransportError('authorization_required', 401);
    return label => request(`/api/private/${id}/${label}`, credential.token);
  } finally { await store.close(); }
}
