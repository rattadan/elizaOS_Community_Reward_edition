import { isAddress as isEvmAddress } from "viem";
import { PublicKey } from "@solana/web3.js";
import { INJECTIVE_ADDRESS_REGEX } from "./injective.ts";

export type RewardChain = "injective" | "evm" | "solana";

const EVM_ADDRESS_REGEX = /0x[0-9a-fA-F]{40}/;
const SOLANA_ADDRESS_REGEX = /[1-9A-HJ-NP-Za-km-z]{32,44}/;

export function extractRewardAddress(text: string): string | null {
    return (
        text.match(INJECTIVE_ADDRESS_REGEX)?.[0] ??
        text.match(EVM_ADDRESS_REGEX)?.[0] ??
        null
    );
}

export function extractSolanaAddress(text: string): string | null {
    return text.match(SOLANA_ADDRESS_REGEX)?.[0] ?? null;
}

export function detectChainFromAddress(address: string): RewardChain | null {
    if (INJECTIVE_ADDRESS_REGEX.test(address)) {
        return "injective";
    }
    if (isEvmAddress(address)) {
        return "evm";
    }
    try {
        new PublicKey(address);
        return "solana";
    } catch {
        return null;
    }
}
