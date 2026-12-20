/** Public NAVigator demo. Free swap-guard: GET /api/guard?token=&side=&sizeUsd=. */
export const NAVIGATOR_BASE = "https://navigator-stocks.up.railway.app";

const TIMEOUT_MS = 8_000;

export type NavigatorVerdict = "ok" | "warn" | "block";

export interface NavigatorReason {
  code: string;
  level: string;
  text: string;
}

export interface NavigatorExecutable {
  avgPx: number | null;
  costVsFairBps: number | null;
  vsExpectedBps?: number | null;
  canFill?: boolean | null;
  poolMid: number | null;
  priceImpactBps: number | null;
  amountOut: number | null;
}

export interface NavigatorFairValue {
  price: number | null;
  source?: string;
  label?: string | null;
  flags?: string[];
}

/** Subset of NAVigator's /api/guard JSON that agents need before a swap. */
export interface NavigatorSwapCheck {
  verdict: NavigatorVerdict;
  symbol?: string;
  token?: string | null;
  side?: string;
  sizeUsd?: number;
  fairValue?: NavigatorFairValue;
  executable?: NavigatorExecutable | null;
  pool?: unknown;
  reasons?: NavigatorReason[];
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

/** Verdict, fair value, executable quote and spread — the fields the action should surface. */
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

/**
 * Opt-in pre-trade guard for a basket swap.
 * Throws if NAVigator returns `block` for any component.
 * Returns a warning (and does not throw) if NAVigator is unreachable, so trades still go through.
 */
export async function enforceNavigatorGuard(
  components: { symbol: string }[],
  side: "buy" | "sell",
  sizeUsd: number,
  fetchFn?: typeof fetch,
): Promise<string | undefined> {
  try {
    const n = Math.max(components.length, 1);
    const per = sizeUsd / n;
    const checks = await Promise.all(components.map((c) => checkNavigatorSwap(c.symbol, side, per, fetchFn)));
    const blocked = checks.filter((c) => c.verdict === "block");
    if (blocked.length) {
      const details = blocked
        .map((c) => {
          const why = (c.reasons ?? [])
            .filter((r) => r.level === "block")
            .map((r) => r.text)
            .join("; ");
          return `${c.symbol ?? "stock"}: ${why || "block"}`;
        })
        .join(" | ");
      throw new Error(`NAVigator blocked this swap (${details})`);
    }
  } catch (e) {
    const msg = (e as Error).message;
    if (msg.startsWith("NAVigator blocked")) throw e;
    return `NAVigator unreachable (${msg.split("\n")[0]}); trade proceeded`;
  }
}
