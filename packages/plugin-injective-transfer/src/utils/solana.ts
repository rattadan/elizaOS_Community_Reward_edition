import type { IAgentRuntime } from "@elizaos/core";
import {
    Connection,
    Keypair,
    PublicKey,
    SystemProgram,
    Transaction,
    sendAndConfirmTransaction,
} from "@solana/web3.js";
import {
    getOrCreateAssociatedTokenAccount,
    createTransferInstruction,
} from "@solana/spl-token";
import bs58 from "bs58";
import { decimalToBaseUnits } from "./injective.ts";

export type SolanaRewardConfig = {
    rpcUrl: string;
    explorerTxUrl: (txHash: string) => string;
    keypair: Keypair;
    mint?: PublicKey;
    symbol: string;
    decimals: number;
};

function parseDecimals(value: string | null, fallback: number): number {
    if (!value) {
        return fallback;
    }
    const parsed = Number(value);
    if (!Number.isInteger(parsed) || parsed < 0 || parsed > 36) {
        throw new Error("SOLANA_TOKEN_DECIMALS must be an integer from 0 to 36");
    }
    return parsed;
}

function parseSecretKey(raw: string): Uint8Array {
    const trimmed = raw.trim();
    if (trimmed.startsWith("[")) {
        return Uint8Array.from(JSON.parse(trimmed));
    }
    if (/^[0-9a-fA-F]{128}$/.test(trimmed)) {
        return Uint8Array.from(Buffer.from(trimmed, "hex"));
    }
    return bs58.decode(trimmed);
}

export function getSolanaConfig(
    runtime: IAgentRuntime,
): SolanaRewardConfig | null {
    const secret = runtime.getSetting("SOLANA_REWARD_PRIVATE_KEY")?.trim();
    if (!secret) {
        return null;
    }

    const mintRaw = runtime.getSetting("SOLANA_REWARD_MINT")?.trim();
    const explorerBase = (
        runtime.getSetting("SOLANA_EXPLORER_URL")?.trim() ||
        "https://solscan.io"
    ).replace(/\/+$/, "");

    return {
        rpcUrl:
            runtime.getSetting("SOLANA_RPC_URL")?.trim() ||
            "https://api.mainnet-beta.solana.com",
        explorerTxUrl: (txHash) => `${explorerBase}/tx/${txHash}`,
        keypair: Keypair.fromSecretKey(parseSecretKey(secret)),
        mint: mintRaw ? new PublicKey(mintRaw) : undefined,
        symbol:
            runtime.getSetting("SOLANA_TOKEN_SYMBOL")?.trim() ||
            (mintRaw ? "TOKEN" : "SOL"),
        decimals: parseDecimals(
            runtime.getSetting("SOLANA_TOKEN_DECIMALS"),
            9,
        ),
    };
}

export async function sendSolanaReward(params: {
    config: SolanaRewardConfig;
    recipient: string;
    amount?: string;
}): Promise<{ txHash: string; sender: string; baseAmount: string }> {
    const { config, recipient } = params;
    const connection = new Connection(config.rpcUrl, "confirmed");
    const destination = new PublicKey(recipient);
    const baseAmount = decimalToBaseUnits(params.amount || "1", config.decimals);
    const value = BigInt(baseAmount);

    let txHash: string;
    if (config.mint) {
        const sourceAta = await getOrCreateAssociatedTokenAccount(
            connection,
            config.keypair,
            config.mint,
            config.keypair.publicKey,
        );
        const destinationAta = await getOrCreateAssociatedTokenAccount(
            connection,
            config.keypair,
            config.mint,
            destination,
        );
        const tx = new Transaction().add(
            createTransferInstruction(
                sourceAta.address,
                destinationAta.address,
                config.keypair.publicKey,
                value,
            ),
        );
        txHash = await sendAndConfirmTransaction(connection, tx, [
            config.keypair,
        ]);
    } else {
        const tx = new Transaction().add(
            SystemProgram.transfer({
                fromPubkey: config.keypair.publicKey,
                toPubkey: destination,
                lamports: value,
            }),
        );
        txHash = await sendAndConfirmTransaction(connection, tx, [
            config.keypair,
        ]);
    }

    return {
        txHash,
        sender: config.keypair.publicKey.toBase58(),
        baseAmount,
    };
}
