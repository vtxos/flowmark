export const SOURCE = 'CryptoQuant';
const API = 'https://api.cryptoquant.com/v1/btc/';

/** The daily rows of one feed, unchecked. `name` says in an error which feed it was. */
export async function request<Day>(path: string, name: string, key: string, pause: number): Promise<Day[]> {
  for (let attempt = 1; ; attempt++) {
    const response = await fetch(`${API}${path}`, {
      headers: { Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(15_000),
    });
    // The free plan allows 10 requests a minute, and the ETF import makes 11.
    if (response.status === 429 && attempt < 12) {
      await new Promise((resolve) => setTimeout(resolve, pause));
      continue;
    }
    const body = (await response.json().catch(() => null)) as { status?: { code?: number; message?: string }; result?: { data?: Day[] } } | null;
    // The provider repeats the status in the body, so a refusal counts even if HTTP says 200.
    if (!response.ok || (body?.status?.code ?? 200) !== 200 || !Array.isArray(body?.result?.data)) {
      throw new Error(`${SOURCE} request for ${name} failed: HTTP ${response.status}, ${body?.status?.message ?? 'unexpected response'}`);
    }
    return body.result.data;
  }
}
