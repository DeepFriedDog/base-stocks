"use client";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useState } from "react";
import { WagmiProvider, createConfig, fallback, http } from "wagmi";
import { base } from "wagmi/chains";
import { injected } from "@wagmi/core";
import { baseAccount } from "wagmi/connectors/baseAccount";

export const wagmiConfig = createConfig({
  chains: [base],
  // Base Account first: a passkey smart wallet that needs no extension or seed phrase.
  connectors: [
    baseAccount({ appName: "Punnet", appLogoUrl: "https://punnet.lopeselio.online/icon.svg" }),
    injected(),
  ],
  // Base's public RPC rate-limits busy pages, which made gas estimates fail; fall back to a second public node.
  transports: {
    [base.id]: fallback([http(process.env.NEXT_PUBLIC_BASE_RPC_URL), http("https://base-rpc.publicnode.com")]),
  },
  ssr: true,
});

export function Providers({ children }: { children: React.ReactNode }) {
  const [queryClient] = useState(() => new QueryClient());
  return (
    <WagmiProvider config={wagmiConfig}>
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    </WagmiProvider>
  );
}
