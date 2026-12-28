const CALLBACK_ATTEMPTS = 3;

export async function postWorkerJson(
  url: string,
  token: string,
  payload: unknown,
  fetchImpl: typeof fetch = fetch
): Promise<{ delivered: boolean; status?: number; error?: string }> {
  let lastError = "unknown error";

  for (let attempt = 1; attempt <= CALLBACK_ATTEMPTS; attempt += 1) {
    try {
      // biome-ignore lint/performance/noAwaitInLoops: retries are sequential by design
      const res = await fetchImpl(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(payload),
      });
      if (res.ok) {
        return { delivered: true, status: res.status };
      }
      const body = await res.text();
      lastError = `${res.status} ${body}`.trim();
      if (res.status < 500) {
        return { delivered: false, status: res.status, error: lastError };
      }
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
  }

  return { delivered: false, error: lastError };
}
