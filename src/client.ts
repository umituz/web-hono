export class ApiClientError extends Error {
  readonly status: number;
  readonly body: unknown;
  readonly details?: unknown;
  readonly conflicts?: unknown;

  constructor(message: string, status: number, body: unknown) {
    super(message);
    this.name = 'ApiClientError';
    this.status = status;
    this.body = body;
    if (body && typeof body === 'object') {
      const rec = body as Record<string, unknown>;
      if ('details' in rec) this.details = rec.details;
      if ('conflicts' in rec) this.conflicts = rec.conflicts;
    }
  }
}

export async function apiFetch<T>(
  path: string,
  init: { method?: 'POST' | 'PATCH' | 'PUT' | 'DELETE'; json?: unknown; form?: FormData; signal?: AbortSignal } = {},
): Promise<T> {
  // Idempotent reads get one retry on a transient 5xx: edge CPU overruns
  // and cold dependencies answer 502/503/504 while the route itself is
  // healthy, and the second attempt usually lands. Writes never retry —
  // a timed-out mutation may already have applied.
  const attempts = init.method === undefined ? 2 : 1;
  let res = await fetchOnce(path, init);
  for (let tries = 1; !res.ok && tries < attempts; tries++) {
    if (res.status < 502 || res.status > 504) break;
    await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
    res = await fetchOnce(path, init);
  }
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: string } | null;
    throw new ApiClientError(body?.error ?? `API ${path} responded ${res.status}`, res.status, body);
  }
  const text = await res.text();
  return (text.length > 0 ? JSON.parse(text) : undefined) as T;
}

const RETRY_DELAY_MS = 250;

async function fetchOnce(
  path: string,
  init: { method?: 'POST' | 'PATCH' | 'PUT' | 'DELETE'; json?: unknown; form?: FormData; signal?: AbortSignal },
): Promise<Response> {
  const res = await fetch(path, {
    method: init.method ?? 'GET',
    headers:
      init.form !== undefined || init.json !== undefined
        ? init.form !== undefined
          ? { accept: 'application/json' }
          : { 'content-type': 'application/json', accept: 'application/json' }
        : { accept: 'application/json' },
    body: init.form !== undefined ? init.form : init.json !== undefined ? JSON.stringify(init.json) : undefined,
    signal: init.signal,
  });
  return res;
}

export async function apiWrite<T = void>(
  path: string,
  init: { method: 'POST' | 'PATCH' | 'PUT' | 'DELETE'; json?: unknown },
  keys: string[] = [],
  refresh: (keys: string[]) => Promise<void> = async () => {},
): Promise<T> {
  const result = await apiFetch<T>(path, init);
  if (keys.length) await refresh(keys);
  return result;
}
