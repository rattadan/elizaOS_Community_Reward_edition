import type { IAgentRuntime } from "@elizaos/core";
import {
    createPublicClient,
    createWalletClient,
    erc20Abi,
    http,
    parseUnits,
    type Address as EvmAddress,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { base } from "viem/chains";
import { decimalToBaseUnits } from "./injective.ts";

export type EvmRewardConfig = {
    rpcUrl: string;
    explorerTxUrl: (txHash: string) => string;
    privateKeyHex: string;
    tokenAddress?: EvmAddress;
    symbol: string;
    decimals: number;
};

function normalizePrivateKey(value: string): `0x${string}` {
    const trimmed = value.trim();
    return (trimmed.startsWith("0x") ? trimmed : `0x${trimmed}`) as `0x${string}`;
}

function parseDecimals(value: string | null, fallback: number): number {
    if (!value) {
        return fallback;
    }
    const parsed = Number(value);
    if (!Number.isInteger(parsed) || parsed < 0 || parsed > 36) {
        throw new Error("EVM_TOKEN_DECIMALS must be an integer from 0 to 36");
    }
    return parsed;
}

export function getEvmConfig(runtime: IAgentRuntime): EvmRewardConfig | null {
    const privateKeyHex =
        runtime.getSetting("EVM_REWARD_PRIVATE_KEY")?.trim() ||
        runtime.getSetting("INJECTIVE_PRIVATE_KEY")?.trim();
    if (!privateKeyHex) {
        return null;
    }

    const tokenAddress = runtime.getSetting("EVM_REWARD_TOKEN")?.trim() as
        | EvmAddress
        | undefined;
    const explorerBase = (
        runtime.getSetting("EVM_EXPLORER_URL")?.trim() || "https://basescan.org"
    ).replace(/\/+$/, "");

    return {
        rpcUrl:
            runtime.getSetting("EVM_RPC_URL")?.trim() ||
            "https://mainnet.base.org",
        explorerTxUrl: (txHash) => `${explorerBase}/tx/${txHash}`,
        privateKeyHex,
        tokenAddress: tokenAddress || undefined,
        symbol:
            runtime.getSetting("EVM_TOKEN_SYMBOL")?.trim() ||
            (tokenAddress ? "TOKEN" : "ETH"),
        decimals: parseDecimals(
            runtime.getSetting("EVM_TOKEN_DECIMALS"),
            tokenAddress ? 18 : 18,
        ),
    };
}

export async function sendEvmReward(params: {
    config: EvmRewardConfig;
    recipient: string;
    amount?: string;
}): Promise<{ txHash: string; sender: string; baseAmount: string }> {
    const { config, recipient } = params;
    const account = privateKeyToAccount(normalizePrivateKey(config.privateKeyHex));
    const transport = http(config.rpcUrl);
    const probeClient = createPublicClient({ chain: base, transport });
    const chainId = await probeClient.getChainId();
    const chain = { ...base, id: chainId, name: `evm-${chainId}` };
    const publicClient = createPublicClient({ chain, transport });
    const walletClient = createWalletClient({
        account,
        chain,
        transport,
    });

    const baseAmount = decimalToBaseUnits(params.amount || "1", config.decimals);
    const value = BigInt(baseAmount);
    const to = recipient as EvmAddress;

    const txHash = config.tokenAddress
        ? await walletClient.writeContract({
              address: config.tokenAddress,
              abi: erc20Abi,
              functionName: "transfer",
              args: [to, value],
          })
        : await walletClient.sendTransaction({ to, value });

    const receipt = await publicClient.waitForTransactionReceipt({
        hash: txHash,
    });
    if (receipt.status !== "success") {
        throw new Error(`EVM transaction reverted: ${txHash}`);
    }

    return { txHash, sender: account.address, baseAmount };
}
