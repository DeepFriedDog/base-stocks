# @base-stocks/agentkit

[Coinbase AgentKit](https://github.com/coinbase/agentkit) action provider for Coinbase tokenized stocks (B20) on Base.

| Action | What it does |
|---|---|
| `base_stocks_get_price` | USD price of any of the ~490 stocks. Uses the NAV feed when fresh, otherwise the 30-min Aerodrome pool TWAP (feeds cover 14 stocks and freeze on weekends). Returns NAV, market price and the premium |
| `base_stocks_get_portfolio` | A wallet's stock positions with multiplier-correct shares and USD value |
| `base_stocks_get_basket` | A StockBasket (e.g. bMAG7): components, NAV per unit, market value per unit, premium |
| `base_stocks_quote_basket_trade` | USDC cost or proceeds of buying or selling basket units through BasketZap |
| `base_stocks_check_swap` | Read-only [NAVigator](https://navigator-stocks.up.railway.app) pre-trade check: `ok` / `warn` / `block` for a ticker, side and USD size, plus fair value, executable quote and spread |
| `base_stocks_buy_basket` | Buy basket units with USDC in one transaction (approves USDC first if needed) |
| `base_stocks_sell_basket` | Sell basket units for USDC in one transaction |

```ts
import { AgentKit } from "@coinbase/agentkit";
import { baseStocksActionProvider } from "@base-stocks/agentkit";

const agentkit = await AgentKit.from({
  walletProvider, // any EvmWalletProvider on base-mainnet
  actionProviders: [baseStocksActionProvider({ slippageBps: 100 })],
});
```

Pass `navigatorGuard: true` to refuse basket buys and sells when NAVigator would `block` any component
(off by default). If NAVigator is unreachable the trade still goes through, with a `navigatorWarning`
on the result so it never breaks trading.

Trades go through the BasketZap deployed on Base mainnet
([`0xE0Ac3EAc…98a1`](https://basescan.org/address/0xE0Ac3EAc27f9AB89f28c14b6B0a7329B7Dc398a1)) unless you pass `zap`.

Only `base-mainnet` is supported: Coinbase has no testnet deployment of B20 stocks.

> Coinbase tokenized stocks are not offered to US persons. The trade actions say so in their
> descriptions; agents must only act for eligible users. Not financial advice.

## Install notes

AgentKit 0.10.4 resolves `@coinbase/cdp-sdk` and `@x402/svm` to versions that need `@solana/kit` 8, while
AgentKit itself pins `@solana/kit` 2, and importing it then fails with
`Package subpath './program-client-core' is not defined`. Pin the versions AgentKit was built against:

```json
"pnpm": { "overrides": { "@coinbase/cdp-sdk": "1.38.6", "@x402/svm": "2.1.0" } }
```

MIT.
