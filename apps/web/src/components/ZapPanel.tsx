"use client";

import { useEffect, useMemo, useState } from "react";
import { erc20Abi, parseUnits, type Address } from "viem";
import {
  useConnection,
  usePublicClient,
  useReadContracts,
  useSimulateContract,
  useWaitForTransactionReceipt,
  useWriteContract,
} from "wagmi";
import { USDC, basketZapAbi, withSlippage } from "@base-stocks/sdk";
import { num, usd } from "@/lib/format";
import { StockLogo } from "@/components/StockLogo";
import { gasWithHeadroom } from "@/lib/gas";
import { DATA_SUFFIX } from "@/lib/builderCode";

/** Used if our own estimate fails: a Mag 7 buy uses about 2.5M gas, and you only pay for what is used. */
const ZAP_FALLBACK_GAS = 3_500_000n;

/** One stock in the basket, for the cost breakdown. Prices in USD per token. */
export interface ZapPart {
  symbol: string;
  icon?: string;
  unitAmount: number;
  sharesPerUnit: number;
  price?: number;
  marketPrice?: number;
}

const SLIPPAGE_BPS = 100; // 1%
const DEADLINE_SECONDS = 20 * 60;

/**
 * Buy or sell a basket with USDC in one transaction through BasketZap, which routes each component
 * through its Aerodrome USDC pool and mints or redeems in-kind. Needs one approval the first time.
 */
/** Caller for quotes before a wallet connects. quoteMint/quoteRedeem never move the caller's funds. */
const QUOTE_ACCOUNT = "0x000000000000000000000000000000000000dEaD" as const;

export function ZapPanel({
  zap,
  basket,
  symbol,
  pools,
  navPerUnit,
  parts = [],
}: {
  zap: Address;
  basket: Address;
  symbol: string;
  pools: Address[];
  navPerUnit: number;
  parts?: ZapPart[];
}) {
  const [mode, setMode] = useState<"buy" | "sell">("buy");
  const [open, setOpen] = useState(false);
  const [input, setInput] = useState("0.1");
  const { address } = useConnection();

  const units = useMemo(() => {
    try {
      return parseUnits(input || "0", 18);
    } catch {
      return 0n;
    }
  }, [input]);

  // Quotes run the real swaps in an eth_call and revert with the result: no wallet needed. wagmi only runs a
  // simulation that has an account, so a visitor who hasn't signed in quotes from a placeholder address.
  const quote = useSimulateContract({
    account: address ?? QUOTE_ACCOUNT,
    address: zap,
    abi: basketZapAbi,
    functionName: mode === "buy" ? "quoteMint" : "quoteRedeem",
    args: [basket, units, pools],
    query: { enabled: units > 0n, refetchInterval: 15_000 },
  });
  const quoted = quote.data?.result[0];
  const limit = quoted === undefined ? undefined : withSlippage(quoted, SLIPPAGE_BPS, mode === "buy" ? "max" : "min");

  const reads = useReadContracts({
    allowFailure: false,
    query: { enabled: !!address, refetchInterval: 8_000 },
    contracts: address
      ? ([
          {
            address: USDC,
            abi: erc20Abi,
            functionName: "balanceOf",
            args: [address],
          },
          {
            address: USDC,
            abi: erc20Abi,
            functionName: "allowance",
            args: [address, zap],
          },
          {
            address: basket,
            abi: erc20Abi,
            functionName: "balanceOf",
            args: [address],
          },
          {
            address: basket,
            abi: erc20Abi,
            functionName: "allowance",
            args: [address, zap],
          },
        ] as const)
      : [],
  });
  const [usdcBal = 0n, usdcAllowance = 0n, basketBal = 0n, basketAllowance = 0n] = (reads.data ?? []) as bigint[];

  const { writeContract, data: hash, isPending, error, reset } = useWriteContract();
  const client = usePublicClient();
  const [estimating, setEstimating] = useState(false);
  const receipt = useWaitForTransactionReceipt({ hash });
  const busy = isPending || receipt.isLoading || estimating;
  const { refetch } = reads;
  useEffect(() => {
    if (receipt.isSuccess) void refetch();
  }, [receipt.isSuccess, refetch]);

  const needsApproval = limit !== undefined && (mode === "buy" ? usdcAllowance < limit : basketAllowance < units);
  const short = mode === "buy" ? limit !== undefined && usdcBal < limit : basketBal < units;

  async function act() {
    if (!address || units === 0n || limit === undefined) return;
    reset();
    if (needsApproval) {
      writeContract(
        mode === "buy"
          ? {
              address: USDC,
              abi: erc20Abi,
              functionName: "approve",
              args: [zap, limit],
              dataSuffix: DATA_SUFFIX,
            }
          : {
              address: basket,
              abi: erc20Abi,
              functionName: "approve",
              args: [zap, units],
              dataSuffix: DATA_SUFFIX,
            },
      );
      return;
    }
    const deadline = BigInt(Math.floor(Date.now() / 1000) + DEADLINE_SECONDS);
    const request = {
      address: zap,
      abi: basketZapAbi,
      functionName: mode === "buy" ? ("mintWithUsdc" as const) : ("redeemToUsdc" as const),
      args: [basket, units, limit, address, pools, deadline] as const,
    };
    setEstimating(true);
    const gas = await gasWithHeadroom(client, address, request, ZAP_FALLBACK_GAS);
    setEstimating(false);
    writeContract({ ...request, gas, dataSuffix: DATA_SUFFIX });
  }

  const quotedUsd = quoted === undefined ? undefined : Number(quoted) / 1e6;
  const perUnit = quotedUsd !== undefined && units > 0n ? quotedUsd / (Number(units) / 1e18) : undefined;
  const vsNavBps =
    perUnit !== undefined && navPerUnit > 0 ? Math.round(((perUnit - navPerUnit) / navPerUnit) * 1e4) : undefined;

  let label = mode === "buy" ? `Buy ${symbol} with USDC` : `Sell ${symbol} for USDC`;
  let disabled = busy || units === 0n || !address || limit === undefined;
  if (!address) {
    label = "Connect a wallet to trade";
  } else if (quote.isError) {
    label = "No quote: pools too thin?";
    disabled = true;
  } else if (short) {
    label = mode === "buy" ? "Not enough USDC" : `Not enough ${symbol}`;
    disabled = true;
  } else if (needsApproval) {
    label = mode === "buy" ? "Approve USDC" : `Approve ${symbol}`;
  }
  if (busy) label = receipt.isLoading ? "Confirming…" : "Check your wallet…";

  return (
    <aside className="h-fit space-y-4 rounded-xl border border-line bg-surface p-5">
      <div className="grid grid-cols-2 rounded-lg border border-line p-1 text-sm">
        {(["buy", "sell"] as const).map((m) => (
          <button
            key={m}
            onClick={() => {
              setMode(m);
              reset();
            }}
            className={`rounded-md py-1.5 capitalize ${mode === m ? "bg-accent text-white" : "text-muted"}`}
          >
            {m}
          </button>
        ))}
      </div>

      <label className="block text-sm">
        <span className="text-muted">Basket units</span>
        <input
          inputMode="decimal"
          value={input}
          onChange={(e) => setInput(e.target.value.replace(/[^0-9.]/g, ""))}
          className="num mt-1 w-full rounded-lg border border-line bg-bg px-3 py-2 text-lg outline-none focus:border-accent"
        />
        {address && (
          <span className="mt-1 block text-xs text-muted">
            You hold {num(Number(basketBal) / 1e18, 6)} {symbol} · {usd(Number(usdcBal) / 1e6)} USDC
          </span>
        )}
      </label>

      <dl className="space-y-1.5 text-sm">
        <div className="flex justify-between">
          <dt className="text-muted">{mode === "buy" ? "You pay" : "You receive"}</dt>
          <dd className="num">{quotedUsd === undefined ? (quote.isLoading ? "…" : "–") : usd(quotedUsd)}</dd>
        </div>
        <div className="flex justify-between">
          <dt className="text-muted">{mode === "buy" ? "Max with 1% slippage" : "Min with 1% slippage"}</dt>
          <dd className="num">{limit === undefined ? "–" : usd(Number(limit) / 1e6)}</dd>
        </div>
        <div className="flex justify-between">
          <dt className="text-muted">Price per unit vs NAV</dt>
          <dd className="num">
            {perUnit === undefined
              ? "–"
              : `${usd(perUnit)} (${vsNavBps! >= 0 ? "+" : ""}${(vsNavBps! / 100).toFixed(2)}%)`}
          </dd>
        </div>
      </dl>

      {parts.length > 0 && units > 0n && (
        <Breakdown
          parts={parts}
          units={Number(units) / 1e18}
          quotedUsd={quotedUsd}
          mode={mode}
          vsNavBps={vsNavBps}
          open={open}
          onToggle={() => setOpen((o) => !o)}
        />
      )}

      <button
        onClick={act}
        disabled={disabled}
        className="w-full rounded-lg bg-accent hover:bg-accent-hover py-2.5 font-medium text-white disabled:opacity-50"
      >
        {label}
      </button>

      {receipt.isSuccess && <p className="text-sm text-good">Confirmed.</p>}
      {error && <p className="break-words text-sm text-warn">{error.message.split("\n")[0]}</p>}
      <p className="text-xs text-muted">
        One transaction buys every component on Aerodrome and mints {symbol}, or redeems it and sells every component.
        Unused USDC is refunded.
      </p>
    </aside>
  );
}

/**
 * Where the money goes: each stock's cost at its 24/7 pool price against its feed value, the stock with the
 * biggest premium, what the remainder (fees and price impact) comes to, and what you end up owning.
 */
function Breakdown({
  parts,
  units,
  quotedUsd,
  mode,
  vsNavBps,
  open,
  onToggle,
}: {
  parts: ZapPart[];
  units: number;
  quotedUsd?: number;
  mode: "buy" | "sell";
  vsNavBps?: number;
  open: boolean;
  onToggle: () => void;
}) {
  const rows = parts.map((p) => {
    const tokens = p.unitAmount * units;
    const pool = p.marketPrice !== undefined ? tokens * p.marketPrice : undefined;
    const nav = p.price !== undefined ? tokens * p.price : undefined;
    const prem = pool !== undefined && nav ? pool / nav - 1 : undefined;
    return { ...p, tokens, pool, nav, prem, shares: p.sharesPerUnit * units };
  });
  const poolTotal = rows.every((r) => r.pool !== undefined) ? rows.reduce((a, r) => a + r.pool!, 0) : undefined;
  const dearest = rows.filter((r) => r.prem !== undefined).sort((a, b) => b.prem! - a.prem!)[0];
  const costs =
    quotedUsd !== undefined && poolTotal !== undefined
      ? mode === "buy"
        ? quotedUsd - poolTotal
        : poolTotal - quotedUsd
      : undefined;
  const closed = [0, 6].includes(new Date().getUTCDay());
  const notes: string[] = [];
  if (vsNavBps !== undefined && Math.abs(vsNavBps) >= 100)
    notes.push(
      `${mode === "buy" ? "You'd pay" : "You'd get"} ${(Math.abs(vsNavBps) / 100).toFixed(2)}% ${vsNavBps > 0 ? "above" : "below"} value${closed ? ": weekend pools can drift from Friday's close" : ""}.`,
    );
  if (dearest && dearest.prem! > 0.005 && mode === "buy")
    notes.push(`${dearest.symbol.replace(/c$/, "")} is the priciest to buy right now (+${(dearest.prem! * 100).toFixed(2)}% over its feed value).`);

  return (
    <div className="rounded-lg bg-tint p-3 text-sm">
      <button type="button" onClick={onToggle} aria-expanded={open} className="flex w-full items-center justify-between">
        <span className="font-medium">{mode === "buy" ? "Where your USDC goes" : "Where your USDC comes from"}</span>
        <span className="text-xs text-accent-ink">{open ? "Hide" : "Show"}</span>
      </button>
      {costs !== undefined && (
        <p className="mt-1 text-xs text-muted">
          {usd(poolTotal!)} of stock at pool prices, plus{" "}
          {costs < 0.01 ? "under $0.01" : usd(costs)} in pool fees and price impact.
        </p>
      )}
      {notes.map((n) => (
        <p key={n} className="mt-1 text-xs text-warn">
          {n}
        </p>
      ))}
      {open && (
        <table className="mt-3 w-full text-xs">
          <thead className="text-left text-muted">
            <tr>
              <th className="pb-1 font-medium">Stock</th>
              <th className="pb-1 text-right font-medium">Shares</th>
              <th className="pb-1 text-right font-medium">Cost</th>
              <th className="pb-1 text-right font-medium">vs feed</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.symbol}>
                <td className="py-1">
                  <span className="flex items-center gap-1.5">
                    <StockLogo src={r.icon} symbol={r.symbol} size={16} />
                    {r.symbol.replace(/c$/, "")}
                  </span>
                </td>
                <td className="num py-1 text-right">{num(r.shares, 5)}</td>
                <td className="num py-1 text-right">{r.pool === undefined ? "–" : usd(r.pool)}</td>
                <td className={`num py-1 text-right ${r.prem !== undefined && r.prem > 0.005 ? "text-warn" : "text-muted"}`}>
                  {r.prem === undefined ? "–" : `${r.prem >= 0 ? "+" : ""}${(r.prem * 100).toFixed(2)}%`}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {open && <p className="mt-2 text-xs text-muted">Shares are company shares you end up owning through the basket, dividends included.</p>}
    </div>
  );
}
