// Thin fetch wrapper for the /api Worker. Attaches the session token, turns
// error responses into ApiError, signs the user out on a 401, gives up on
// hung connections and retries a failed GET once (flaky mobile networks).

const TOKEN_KEY = 'mohor:token';

export class ApiError extends Error {
  /** @param {number} status @param {string} message @param {any} data */
  constructor(status, message, data) { super(message); this.status = status; this.data = data; }
}

export const getToken = () => { try { return localStorage.getItem(TOKEN_KEY) || ''; } catch { return ''; } };
export const setToken = token => {
  try { token ? localStorage.setItem(TOKEN_KEY, token) : localStorage.removeItem(TOKEN_KEY); } catch { /* ignore */ }
};

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

/**
 * @param {string} path
 * @param {{ method?: string, body?: any, signal?: AbortSignal, headers?: Record<string,string>, raw?: BodyInit, timeout?: number, cache?: RequestCache }} [options]
 */
export async function api(path, { method = 'GET', body, signal, headers = {}, raw, timeout = 25000, cache } = {}) {
  const token = getToken();
  const init = { method, headers: { Accept: 'application/json', ...headers } };
  if (cache) init.cache = cache;
  if (token) init.headers.Authorization = 'Bearer ' + token;
  if (raw !== undefined) init.body = raw;
  else if (body !== undefined) { init.headers['Content-Type'] = 'application/json'; init.body = JSON.stringify(body); }

  let response;
  for (let attempt = 0; ; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);
    const forward = () => controller.abort();
    signal?.addEventListener('abort', forward, { once: true });
    try {
      response = await fetch(path, { ...init, signal: controller.signal });
      break;
    } catch (error) {
      if (signal?.aborted) throw error.name === 'AbortError' ? error : new DOMException('Aborted', 'AbortError');
      const timedOut = controller.signal.aborted;
      if (method === 'GET' && attempt === 0 && navigator.onLine !== false) { await wait(timedOut ? 0 : 700); continue; }
      throw new ApiError(0, timedOut ? 'The connection is slow. Please try again.'
        : navigator.onLine === false ? 'You appear to be offline.' : 'Network error. Please try again.');
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', forward);
    }
  }
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    if (response.status === 401 && token) {
      setToken('');
      window.dispatchEvent(new CustomEvent('mohor:signed-out', { detail: { reason: 'expired' } }));
    }
    throw new ApiError(response.status, data.error || `Request failed (${response.status})`, data);
  }
  return data;
}

api.get = (path, options) => api(path, { ...options, method: 'GET' });
api.post = (path, body, options) => api(path, { ...options, method: 'POST', body });
api.put = (path, body, options) => api(path, { ...options, method: 'PUT', body });
api.del = (path, body, options) => api(path, { ...options, method: 'DELETE', body });

// v1 tokens never expired and can't be verified any more — drop them.
try { localStorage.removeItem('authToken'); localStorage.removeItem('authUser'); } catch { /* ignore */ }
