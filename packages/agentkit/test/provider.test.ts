import { ViemWalletProvider } from "@coinbase/agentkit";
import { createWalletClient, http } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { base } from "viem/chains";
import { afterEach, describe, expect, it, vi } from "vitest";
import { baseStocksActionProvider } from "../src/index.js";
import {
  NAVIGATOR_BASE,
  checkNavigatorSwap,
  enforceNavigatorGuard,
  navigatorGuardUrl,
} from "../src/navigator.js";

// AgentKit wallet providers POST an analytics event to Coinbase on construction; keep tests offline.
(ViemWalletProvider.prototype as unknown as { trackInitialization: () => void }).trackInitialization = () => {};

const wallet = new ViemWalletProvider(
  createWalletClient({
    account: privateKeyToAccount(generatePrivateKey()),
    chain: base,
    transport: http(process.env.BASE_RPC_URL),
  }) as never,
);

const byName = (provider = baseStocksActionProvider()) =>
  Object.fromEntries(provider.getActions(wallet).map((a) => [a.name, a]));

describe("BaseStocksActionProvider", () => {
  it("exposes price, portfolio, basket, quote, check-swap, buy and sell actions", () => {
    expect(Object.keys(byName()).sort()).toEqual([
      "base_stocks_buy_basket",
      "base_stocks_check_swap",
      "base_stocks_get_basket",
      "base_stocks_get_portfolio",
      "base_stocks_get_price",
      "base_stocks_quote_basket_trade",
      "base_stocks_sell_basket",
    ]);
  });

  it("supports Base mainnet only", () => {
    const p = baseStocksActionProvider();
    expect(p.supportsNetwork({ protocolFamily: "evm", networkId: "base-mainnet" })).toBe(true);
    expect(p.supportsNetwork({ protocolFamily: "evm", networkId: "base-sepolia" })).toBe(false);
  });

  it("validates inputs with zod", () => {
    const schema = byName().base_stocks_get_basket!.schema;
    expect(schema.safeParse({ basket: "nope" }).success).toBe(false);
    expect(schema.safeParse({}).success).toBe(true);
    const check = byName().base_stocks_check_swap!.schema;
    expect(check.safeParse({ ticker: "NVDA", side: "buy", sizeUsd: 1000 }).success).toBe(true);
    expect(check.safeParse({ ticker: "NVDA", side: "hold", sizeUsd: 1000 }).success).toBe(false);
    expect(check.safeParse({ ticker: "NVDA", side: "buy", sizeUsd: -1 }).success).toBe(false);
  });
});

const sampleGuard = (verdict: "ok" | "warn" | "block", extra: Record<string, unknown> = {}) => ({
  verdict,
  symbol: "NVDAc",
  token: "0xb20000000000000000000078ee7ce2fE4908108C",
  side: "buy",
  sizeUsd: 1000,
  fairValue: { price: 180.12, source: "HL_MID", flags: [] },
  executable: { avgPx: 180.4, costVsFairBps: 15.5, poolMid: 180.2, priceImpactBps: 4.1, amountOut: 5.54, canFill: true },
  reasons: verdict === "block" ? [{ code: "PRICE_VS_FAIR", level: "block", text: "too far from fair" }] : [],
  suggestedLimitPrice: 181.02,
  ...extra,
});

const mockFetch = (body: unknown, status = 200) =>
  vi.fn(async (_url: string | URL | Request) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }));

const restoreFetch = () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
};

describe("base_stocks_check_swap", () => {
  afterEach(restoreFetch);

  it("calls NAVigator's free /api/guard and returns verdict, fair value, quote and spread", async () => {
    const fetch = mockFetch(sampleGuard("ok"));
    vi.stubGlobal("fetch", fetch);
    const out = JSON.parse(await byName().base_stocks_check_swap!.invoke({ ticker: "NVDA", side: "buy", sizeUsd: 1000 }));
    expect(fetch).toHaveBeenCalledTimes(1);
    const url = String(fetch.mock.calls[0]![0]);
    expect(url).toBe(navigatorGuardUrl("NVDA", "buy", 1000));
    expect(url.startsWith(`${NAVIGATOR_BASE}/api/guard?`)).toBe(true);
    expect(out).toMatchObject({
      verdict: "ok",
      ticker: "NVDAc",
      fairValue: { price: 180.12 },
      executable: { avgPx: 180.4, costVsFairBps: 15.5 },
      spread: { costVsFairBps: 15.5, priceImpactBps: 4.1, poolMid: 180.2 },
    });
  });

  it("surfaces a block verdict without sending a transaction", async () => {
    vi.stubGlobal("fetch", mockFetch(sampleGuard("block")));
    const out = JSON.parse(await byName().base_stocks_check_swap!.invoke({ ticker: "NVDA", side: "sell", sizeUsd: 250 }));
    expect(out.verdict).toBe("block");
    expect(out.reasons[0].code).toBe("PRICE_VS_FAIR");
  });

  it("returns an Error: prefix when NAVigator is down", async () => {
    vi.stubGlobal("fetch", mockFetch({ error: "nope" }, 503));
    const out = await byName().base_stocks_check_swap!.invoke({ ticker: "NVDA", side: "buy", sizeUsd: 1000 });
    expect(out).toMatch(/^Error: NAVigator HTTP 503/);
  });
});

describe("navigatorGuard", () => {
  afterEach(restoreFetch);

  it("is off by default", () => {
    const p = baseStocksActionProvider();
    expect((p as unknown as { cfg: { navigatorGuard: boolean } }).cfg.navigatorGuard).toBe(false);
    expect(baseStocksActionProvider({ navigatorGuard: true })).toBeDefined();
  });

  it("refuses a trade when NAVigator returns block", async () => {
    vi.stubGlobal("fetch", mockFetch(sampleGuard("block")));
    await expect(
      enforceNavigatorGuard([{ symbol: "NVDAc", sizeUsd: 1000 }], "buy"),
    ).rejects.toThrow(/NAVigator blocked this swap/);
  });

  it("allows ok and warn verdicts", async () => {
    vi.stubGlobal("fetch", mockFetch(sampleGuard("warn")));
    await expect(enforceNavigatorGuard([{ symbol: "NVDAc", sizeUsd: 1000 }], "buy")).resolves.toBeUndefined();
  });

  it("fails open with a warning when NAVigator is unreachable", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("fetch failed");
      }),
    );
    await expect(
      enforceNavigatorGuard(
        [
          { symbol: "AAPLc", sizeUsd: 300 },
          { symbol: "NVDAc", sizeUsd: 200 },
        ],
        "sell",
      ),
    ).resolves.toMatch(/NAVigator unreachable/);
  });

  it("still refuses when one component is blocked and another request fails", async () => {
    const fetch = vi.fn(async (url: string | URL | Request) => {
      const href = String(url);
      if (href.includes("token=NVDAc")) {
        return new Response(JSON.stringify(sampleGuard("block", { symbol: "NVDAc" })), { status: 200 });
      }
      throw new Error("NAVigator timeout");
    });
    vi.stubGlobal("fetch", fetch);
    await expect(
      enforceNavigatorGuard(
        [
          { symbol: "AAPLc", sizeUsd: 40 },
          { symbol: "NVDAc", sizeUsd: 160 },
        ],
        "buy",
      ),
    ).rejects.toThrow(/NAVigator blocked this swap.*NVDAc/);
  });

  it("checks each component at its zap-quoted USD notional, not an equal split", async () => {
    const fetch = mockFetch(sampleGuard("ok"));
    vi.stubGlobal("fetch", fetch);
    await enforceNavigatorGuard(
      [
        { symbol: "AAPLc", sizeUsd: 27.4 },
        { symbol: "NVDAc", sizeUsd: 172.6 },
      ],
      "buy",
    );
    expect(fetch).toHaveBeenCalledTimes(2);
    const urls = fetch.mock.calls.map((c) => String(c[0]));
    expect(urls.some((u) => u.includes("token=AAPLc") && u.includes("sizeUsd=27.4"))).toBe(true);
    expect(urls.some((u) => u.includes("token=NVDAc") && u.includes("sizeUsd=172.6"))).toBe(true);
    expect(urls.every((u) => !u.includes("sizeUsd=100"))).toBe(true);
  });
});

describe("checkNavigatorSwap", () => {
  afterEach(restoreFetch);

  it("builds the free guard URL", () => {
    expect(navigatorGuardUrl("NVDAc", "sell", 250)).toBe(
      `${NAVIGATOR_BASE}/api/guard?token=NVDAc&side=sell&sizeUsd=250`,
    );
  });

  it("parses the JSON body", async () => {
    vi.stubGlobal("fetch", mockFetch(sampleGuard("ok")));
    const raw = await checkNavigatorSwap("NVDA", "buy", 1000);
    expect(raw.verdict).toBe("ok");
    expect(raw.fairValue?.price).toBe(180.12);
  });
});

describe.skipIf(!process.env.LIVE)("live: Base mainnet", () => {
  it("prices a stock without a NAV feed from its pool", async () => {
    const out = JSON.parse(await byName().base_stocks_get_price!.invoke({ stock: "ORCL" }));
    expect(out.source).toBe("pool");
    expect(out.priceUsd).toBeGreaterThan(1);
  });

  it("prices NVDA with NAV and market side by side", async () => {
    const out = JSON.parse(await byName().base_stocks_get_price!.invoke({ stock: "NVDAc" }));
    expect(["feed", "pool"]).toContain(out.source);
    expect(Math.abs(out.premiumPct)).toBeLessThan(5);
  });

  it("quotes buying bMAG7 through the deployed BasketZap close to NAV", async () => {
    const out = JSON.parse(await byName().base_stocks_quote_basket_trade!.invoke({ units: "0.005", side: "buy" }));
    expect(out.usdc).toBeGreaterThan(0.5);
    expect(Math.abs(out.vsNavPct)).toBeLessThan(3);
  });

  it("describes bMAG7 with market value", async () => {
    const out = JSON.parse(await byName().base_stocks_get_basket!.invoke({}));
    expect(out.symbol).toBe("bMAG7");
    expect(out.components).toHaveLength(7);
    expect(out.marketPerUnitUsd).toBeGreaterThan(50);
  });
});
