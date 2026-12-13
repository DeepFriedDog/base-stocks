import type { Abi, Address, ContractFunctionArgs, ContractFunctionName, PublicClient } from "viem";

/**
 * A gas limit with 30% headroom over our own estimate. Wallets often pad their estimate by only a few percent, and a
 * multi-swap buy can need a little more on-chain than in simulation (a pool moves between the two), which then runs
 * out of gas. If the estimate fails (an RPC hiccup, say), returns `fallbackGas` when given, so the wallet doesn't swap
 * in its own tight estimate; otherwise undefined, so the wallet estimates and shows its own error.
 */
export async function gasWithHeadroom<
  const abi extends Abi,
  fn extends ContractFunctionName<abi, "nonpayable" | "payable">,
>(
  client: PublicClient | undefined,
  account: Address,
  request: { address: Address; abi: abi; functionName: fn; args: ContractFunctionArgs<abi, "nonpayable" | "payable", fn> },
  fallbackGas?: bigint,
): Promise<bigint | undefined> {
  if (!client) return fallbackGas;
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const est = await client.estimateContractGas({ ...(request as any), account });
    return (est * 13n) / 10n;
  } catch {
    return fallbackGas;
  }
}
