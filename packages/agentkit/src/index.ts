import {
  ActionProvider,
  EvmWalletProvider,
  type Action,
  type Network,
  type WalletProvider,
} from "@coinbase/agentkit";
import { encodeFunctionData, erc20Abi, isAddress, parseUnits, type Address } from "viem";
import { z } from "zod";
import {
  BASE_STOCKS_DEPLOYMENTS,
  KNOWN_STOCKS,
  StocksApi,
  USDC,
  basketPools,
  basketZapAbi,
  guardPrice,
  loadNavFeeds,
  quoteZapMint,
  quoteZapRedeem,
  readBasket,
  readBasketMarket,
  readPortfolio,
  readStockPrice,
  withSlippage,
  type SimulateClient,
  type StocksClient,
} from "@base-stocks/sdk";
import { checkNavigatorSwap, enforceNavigatorGuard, summarizeNavigatorCheck } from "./navigator.js";

export interface BaseStocksActionProviderConfig {
  /** BasketZap to trade through. Defaults to the one deployed on Base mainnet. */
  zap?: Address;
  /** Default basket for basket actions. Defaults to bMAG7. */
  defaultBasket?: Address;
  /** Default slippage for trades, in basis points. Defaults to 100 (1%). */
  slippageBps?: number;
  /**
   * When true, ask NAVigator's free swap guard about every basket component
   * before submitting a trade. Refuses `block` verdicts; if NAVigator is
   * unreachable the trade still goes through with a warning. Default false.
   */
  navigatorGuard?: boolean;
}

const DEADLINE_SECONDS = 20 * 60;
const COMPLIANCE =
  "Coinbase tokenized stocks are not offered to US persons; only act for users who are eligible in their jurisdiction.";

const json = (v: unknown) =>
  JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x instanceof Date ? x.toISOString() : x), 2);

const addressSchema = z.string().refine((a) => isAddress(a), "must be a 0x address");

const PriceSchema = z.object({
  stock: z
    .string()
    .describe('Ticker with or without the "c" suffix (e.g. "NVDA", "ORCLc") or the B20 token address'),
});
const PortfolioSchema = z.object({
  address: addressSchema.optional().describe("Wallet to value. Defaults to the agent's own wallet."),
});
const BasketSchema = z.object({
  basket: addressSchema.optional().describe("StockBasket address. Defaults to bMAG7 (Base Mag7)."),
});
const TradeSchema = z.object({
  basket: addressSchema.optional().describe("StockBasket address. Defaults to bMAG7 (Base Mag7)."),
  units: z.string().describe('Basket units as a decimal string, e.g. "0.5". bMAG7 holds 0.1 of each Mag7 stock per unit.'),
  slippageBps: z.number().int().min(1).max(1000).optional().describe("Max slippage in basis points (100 = 1%)."),
});
const QuoteSchema = TradeSchema.extend({ side: z.enum(["buy", "sell"]) });
const CheckSwapSchema = z.object({
  ticker: z
    .string()
    .describe('Ticker with or without the "c" suffix (e.g. "NVDA", "NVDAc") or the B20 token address'),
  side: z.enum(["buy", "sell"]).describe("buy = USDC for the stock, sell = the stock for USDC"),
  sizeUsd: z.number().positive().describe("Notional size in USD"),
});

/**
 * AgentKit actions for Coinbase tokenized stocks on Base:
 * - prices for ANY stock (NAV feed when fresh, Aerodrome TWAP otherwise, so weekends and feedless stocks work)
 * - multiplier-correct portfolios
 * - StockBasket NAV vs market value
 * - quoting, buying and selling whole baskets with USDC through BasketZap
 * - optional NAVigator pre-trade swap check (read-only action, plus opt-in guard on trades)
 */
export class BaseStocksActionProvider extends ActionProvider<WalletProvider> {
  private readonly cfg: Required<Omit<BaseStocksActionProviderConfig, "zap">> & { zap?: Address };
  private readonly api = new StocksApi();
  private feedsLoaded?: Promise<unknown>;

  constructor(config: BaseStocksActionProviderConfig = {}) {
    super("base_stocks", []);
    this.cfg = {
      zap: config.zap ?? BASE_STOCKS_DEPLOYMENTS.basketZap,
      defaultBasket: config.defaultBasket ?? BASE_STOCKS_DEPLOYMENTS.bMAG7,
      slippageBps: config.slippageBps ?? 100,
      navigatorGuard: config.navigatorGuard ?? false,
    };
  }

  supportsNetwork = (network: Network) => network.protocolFamily === "evm" && network.networkId === "base-mainnet";

  getActions(walletProvider: WalletProvider): Action[] {
    if (!(walletProvider instanceof EvmWalletProvider)) return [];
    const w = walletProvider;
    const run =
      <S extends z.ZodTypeAny>(fn: (args: z.infer<S>) => Promise<string>) =>
      async (args: z.infer<S>) => {
        try {
          return await fn(args);
        } catch (e) {
          return `Error: ${(e as Error).message.split("\n")[0]}`;
        }
      };

    return [
      {
        name: "base_stocks_get_price",
        description: `Get the USD price of a Coinbase tokenized stock on Base (~490 stocks, e.g. NVDA, AAPL, ORCL).
Returns the best source: the Chainlink NAV feed when fresh, otherwise the 30-minute Aerodrome pool TWAP (pools trade 24/7, feeds freeze from Friday close to Sunday evening and exist for only a few stocks). Also returns the premium of the market price over the NAV, and lendingSafe: whether the price is safe to lend or settle against (fresh feed, or a liquid pool within 10% of the last NAV).`,
        schema: PriceSchema,
        invoke: run<typeof PriceSchema>(async ({ stock }) => {
          const token = await this.resolveStock(stock);
          await this.ensureFeeds();
          const p = await readStockPrice(this.client(w), token);
          const nav = p.feed ? Number(p.feed.answer) / 1e8 : undefined;
          const market = p.pool?.liquidity ? p.pool.twapUsd : undefined;
          return json({
            stock,
            token,
            priceUsd: p.usd,
            source: p.source,
            navUsd: nav,
            navStale: p.feed?.stale,
            navUpdatedAt: p.feed?.updatedAt,
            marketUsd: market,
            premiumPct: nav && market ? +(((market - nav) / nav) * 100).toFixed(3) : undefined,
            pool: p.pool?.pool,
            // Safe to lend/settle against? Fresh feed, or a liquid pool within 10% of the last NAV.
            lendingSafe: (() => {
              try {
                return { ok: true, ...guardPrice(p.feed, p.pool) };
              } catch (e) {
                return { ok: false, reason: (e as Error).message };
              }
            })(),
          });
        }),
      },
      {
        name: "base_stocks_get_portfolio",
        description:
          "List a wallet's Coinbase tokenized stock positions on Base with underlying shares (balance x dividend multiplier) and USD value from the NAV feeds.",
        schema: PortfolioSchema,
        invoke: run<typeof PortfolioSchema>(async ({ address }) => {
          await this.ensureFeeds();
          const owner = (address ?? w.getAddress()) as Address;
          const positions = await readPortfolio(this.client(w), owner);
          return json({
            owner,
            positions: positions.map((p) => ({
              symbol: p.symbol,
              token: p.token,
              tokens: Number(p.rawBalance) / 1e8,
              shares: Number(p.shares) / 1e8,
              valueUsd: p.valueUsd === undefined ? undefined : Number(p.valueUsd) / 1e8,
              priceStale: p.price?.stale,
            })),
          });
        }),
      },
      {
        name: "base_stocks_get_basket",
        description:
          "Describe a StockBasket (an onchain index of tokenized stocks, e.g. bMAG7): components, shares per unit, NAV per unit from Chainlink, and market value per unit from Aerodrome pools with the premium/discount.",
        schema: BasketSchema,
        invoke: run<typeof BasketSchema>(async ({ basket }) => {
          const c = this.client(w);
          const b = await readBasket(c, (basket ?? this.cfg.defaultBasket) as Address);
          const m = await readBasketMarket(c, b).catch(() => undefined);
          return json({
            address: b.address,
            symbol: b.symbol,
            name: b.name,
            unitsOutstanding: Number(b.totalSupply) / 1e18,
            navPerUnitUsd: Number(b.navPerUnit) / 1e18,
            navFresh: b.navFresh,
            marketPerUnitUsd: m?.marketNavPerUnit,
            premiumBps: m?.premiumBps,
            components: b.components.map((x) => ({
              symbol: x.symbol,
              tokensPerUnit: Number(x.unitAmount) / 1e8,
              sharesPerUnit: Number(x.sharesPerUnit) / 1e8,
            })),
          });
        }),
      },
      {
        name: "base_stocks_quote_basket_trade",
        description:
          "Quote buying (USDC in) or selling (USDC out) a number of StockBasket units through BasketZap, which trades every component on Aerodrome in one transaction. Read-only.",
        schema: QuoteSchema,
        invoke: run<typeof QuoteSchema>(async ({ basket, units, side }) => {
          const zap = this.requireZap();
          const b = await readBasket(this.client(w), (basket ?? this.cfg.defaultBasket) as Address);
          const amount = parseUnits(units, 18);
          const pools = basketPools(b);
          const sim = this.simClient(w);
          const usdc =
            side === "buy"
              ? (await quoteZapMint(sim, zap, b.address, amount, pools)).usdcIn
              : (await quoteZapRedeem(sim, zap, b.address, amount, pools)).usdcOut;
          const usd = Number(usdc) / 1e6;
          const nav = (Number(b.navPerUnit) / 1e18) * Number(units);
          return json({ basket: b.symbol, side, units, usdc: usd, navUsd: nav, vsNavPct: +(((usd - nav) / nav) * 100).toFixed(3) });
        }),
      },
      {
        name: "base_stocks_check_swap",
        description:
          "Read-only NAVigator pre-trade check for a Coinbase tokenized stock on Base. Calls the free swap-guard endpoint with a ticker, side and USD size and returns ok / warn / block, fair value, the executable Aerodrome quote and spread (cost vs fair, impact). Does not send a transaction.",
        schema: CheckSwapSchema,
        invoke: run<typeof CheckSwapSchema>(async ({ ticker, side, sizeUsd }) => {
          const raw = await checkNavigatorSwap(ticker, side, sizeUsd);
          return json(summarizeNavigatorCheck(raw));
        }),
      },
      {
        name: "base_stocks_buy_basket",
        description: `Buy StockBasket units with USDC from the agent's wallet in one transaction (approves USDC to BasketZap first if needed). Unused USDC is refunded. ${COMPLIANCE}`,
        schema: TradeSchema,
        invoke: run<typeof TradeSchema>(async ({ basket, units, slippageBps }) => this.trade(w, "buy", basket, units, slippageBps)),
      },
      {
        name: "base_stocks_sell_basket",
        description: `Sell StockBasket units for USDC: redeems them in-kind and sells every component on Aerodrome in one transaction. ${COMPLIANCE}`,
        schema: TradeSchema,
        invoke: run<typeof TradeSchema>(async ({ basket, units, slippageBps }) => this.trade(w, "sell", basket, units, slippageBps)),
      },
    ];
  }

  // ------------------------------------------------------------------ internals

  private client(w: EvmWalletProvider): StocksClient {
    return w.getPublicClient() as unknown as StocksClient;
  }

  private simClient(w: EvmWalletProvider): SimulateClient {
    return w.getPublicClient() as unknown as SimulateClient;
  }

  private requireZap(): Address {
    if (!this.cfg.zap) throw new Error("BasketZap is not configured; pass { zap } to baseStocksActionProvider()");
    return this.cfg.zap;
  }

  private ensureFeeds() {
    this.feedsLoaded ??= loadNavFeeds(this.api).catch(() => undefined);
    return this.feedsLoaded;
  }

  private async resolveStock(stock: string): Promise<Address> {
    if (isAddress(stock)) return stock;
    const k = stock.toLowerCase().replace(/c$/, "");
    const known = KNOWN_STOCKS.find((s) => s.symbol.toLowerCase().replace(/c$/, "") === k);
    if (known) return known.token;
    const all = await this.api.listStocks();
    const hit = all.find((s) => s.symbol.toLowerCase().replace(/c$/, "") === k);
    if (!hit) throw new Error(`unknown stock "${stock}"`);
    return hit.contractAddress;
  }

  private async trade(
    w: EvmWalletProvider,
    side: "buy" | "sell",
    basketArg: string | undefined,
    units: string,
    slippageBps = this.cfg.slippageBps,
  ): Promise<string> {
    const zap = this.requireZap();
    const basket = (basketArg ?? this.cfg.defaultBasket) as Address;
    const me = w.getAddress() as Address;
    const amount = parseUnits(units, 18);
    if (amount === 0n) throw new Error("units must be greater than 0");

    const b = await readBasket(this.client(w), basket);
    const pools = basketPools(b);
    const deadline = BigInt(Math.floor(Date.now() / 1000) + DEADLINE_SECONDS);
    const sim = this.simClient(w);

    const approveIfNeeded = async (token: Address, needed: bigint) => {
      const allowance = await w.readContract({
        address: token,
        abi: erc20Abi,
        functionName: "allowance",
        args: [me, zap],
      });
      if ((allowance as bigint) >= needed) return;
      const hash = await w.sendTransaction({
        to: token,
        data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [zap, needed] }),
      });
      await w.waitForTransactionReceipt(hash);
    };

    if (side === "buy") {
      const { usdcIn, perComponent } = await quoteZapMint(sim, zap, basket, amount, pools);
      const navigatorWarning = await this.maybeNavigatorGuard(b.components, perComponent, "buy");
      const max = withSlippage(usdcIn, slippageBps, "max");
      await approveIfNeeded(USDC, max);
      const hash = await w.sendTransaction({
        to: zap,
        data: encodeFunctionData({
          abi: basketZapAbi,
          functionName: "mintWithUsdc",
          args: [basket, amount, max, me, pools, deadline],
        }),
      });
      await w.waitForTransactionReceipt(hash);
      return json({
        ok: true,
        side,
        basket: b.symbol,
        units,
        quotedUsdc: Number(usdcIn) / 1e6,
        maxUsdc: Number(max) / 1e6,
        tx: hash,
        ...(navigatorWarning ? { navigatorWarning } : {}),
      });
    }

    const { usdcOut, perComponent } = await quoteZapRedeem(sim, zap, basket, amount, pools);
    const navigatorWarning = await this.maybeNavigatorGuard(b.components, perComponent, "sell");
    const min = withSlippage(usdcOut, slippageBps, "min");
    await approveIfNeeded(basket, amount);
    const hash = await w.sendTransaction({
      to: zap,
      data: encodeFunctionData({
        abi: basketZapAbi,
        functionName: "redeemToUsdc",
        args: [basket, amount, min, me, pools, deadline],
      }),
    });
    await w.waitForTransactionReceipt(hash);
    return json({
      ok: true,
      side,
      basket: b.symbol,
      units,
      quotedUsdc: Number(usdcOut) / 1e6,
      minUsdc: Number(min) / 1e6,
      tx: hash,
      ...(navigatorWarning ? { navigatorWarning } : {}),
    });
  }

  private async maybeNavigatorGuard(
    components: { symbol: string }[],
    perComponentUsdc: readonly bigint[],
    side: "buy" | "sell",
  ): Promise<string | undefined> {
    if (!this.cfg.navigatorGuard) return;
    return enforceNavigatorGuard(
      components.map((c, i) => ({ symbol: c.symbol, sizeUsd: Number(perComponentUsdc[i] ?? 0n) / 1e6 })),
      side,
    );
  }
}

/** Factory in AgentKit's style: `AgentKit.from({ walletProvider, actionProviders: [baseStocksActionProvider()] })`. */
export const baseStocksActionProvider = (config?: BaseStocksActionProviderConfig) => new BaseStocksActionProvider(config);
