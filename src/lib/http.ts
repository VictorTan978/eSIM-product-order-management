export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export class HttpTimeoutError extends Error {}

/** fetch with a timeout; a timeout is reported as HttpTimeoutError so callers can retry safely. */
export async function fetchJson(
  fetchImpl: FetchLike,
  url: string,
  init: RequestInit & { timeoutMs?: number } = {},
): Promise<{ status: number; body: unknown }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), init.timeoutMs ?? 15_000);
  try {
    const res = await fetchImpl(url, { ...init, signal: controller.signal });
    const text = await res.text();
    let body: unknown = text;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      /* non-JSON body */
    }
    return { status: res.status, body };
  } catch (e) {
    if ((e as Error).name === 'AbortError') throw new HttpTimeoutError(`timeout calling ${new URL(url).pathname}`);
    throw e;
  } finally {
    clearTimeout(timer);
  }
}
