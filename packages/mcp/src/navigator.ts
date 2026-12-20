/** Public NAVigator demo. Free swap-guard: GET /api/guard?token=&side=&sizeUsd=. */
export const NAVIGATOR_BASE = "https://navigator-stocks.up.railway.app";

const TIMEOUT_MS = 8_000;

export interface NavigatorSwapCheck {
  verdict: "ok" | "warn" | "block";
  symbol?: string;
  token?: string | null;
  side?: string;
  sizeUsd?: number;
  fairValue?: { price: number | null; source?: string; label?: string | null; flags?: string[] };
  executable?: {
    avgPx: number | null;
    costVsFairBps: number | null;
    poolMid: number | null;
    priceImpactBps: number | null;
    amountOut: number | null;
    canFill?: boolean | null;
  } | null;
  pool?: unknown;
  reasons?: { code: string; level: string; text: string }[];
  suggestedLimitPrice?: number | null;
  session?: unknown;
}

export function navigatorGuardUrl(ticker: string, side: "buy" | "sell", sizeUsd: number): string {
  const u = new URL("/api/guard", NAVIGATOR_BASE);
  u.searchParams.set("token", ticker);
  u.searchParams.set("side", side);
  u.searchParams.set("sizeUsd", String(sizeUsd));
  return u.toString();
}

export async function checkNavigatorSwap(
  ticker: string,
  side: "buy" | "sell",
  sizeUsd: number,
  fetchFn?: typeof fetch,
): Promise<NavigatorSwapCheck> {
  const fn = fetchFn ?? globalThis.fetch.bind(globalThis);
  const res = await fn(navigatorGuardUrl(ticker, side, sizeUsd), {
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`NAVigator HTTP ${res.status}: ${text.slice(0, 180)}`);
  return JSON.parse(text) as NavigatorSwapCheck;
}

export function summarizeNavigatorCheck(raw: NavigatorSwapCheck) {
  const exec = raw.executable ?? null;
  return {
    verdict: raw.verdict,
    ticker: raw.symbol ?? raw.token ?? null,
    side: raw.side,
    sizeUsd: raw.sizeUsd,
    fairValue: raw.fairValue ?? null,
    executable: exec,
    spread: exec
      ? {
          costVsFairBps: exec.costVsFairBps,
          priceImpactBps: exec.priceImpactBps,
          poolMid: exec.poolMid,
        }
      : null,
    reasons: raw.reasons ?? [],
    suggestedLimitPrice: raw.suggestedLimitPrice ?? null,
    session: raw.session ?? null,
    pool: raw.pool ?? null,
  };
}
