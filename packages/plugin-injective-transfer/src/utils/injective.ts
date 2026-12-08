import type { IAgentRuntime } from "@elizaos/core";
import {
    Address,
    MsgBroadcasterWithPk,
    MsgSend,
    PrivateKey,
} from "@injectivelabs/sdk-ts";

export const DEFAULT_COMMUNITY_DENOM =
    "factory/inj1cygx3qepe2za57pcklr8r2wkvn73qaryfx59ej/CYGNX";
export const DEFAULT_COMMUNITY_DECIMALS = 6;
export const DEFAULT_COMMUNITY_SYMBOL = "CYGNX";
export const INJECTIVE_ADDRESS_REGEX = /inj1[02-9ac-hj-np-z]{38}/;

export type CygnxRewardConfig = {
    denom: string;
    symbol: string;
    decimals: number;
    mnemonic?: string;
    privateKeyHex?: string;
    memo?: string;
};

export function validateInjectiveAddress(address: string): boolean {
    if (!INJECTIVE_ADDRESS_REGEX.test(address)) {
        return false;
    }

    try {
        Address.fromBech32(address, "inj");
        return true;
    } catch {
        return false;
    }
}

export function extractInjectiveAddress(text: string): string | null {
    return text.match(INJECTIVE_ADDRESS_REGEX)?.[0] ?? null;
}

function parsePositiveInteger(value: string | null, fallback: number): number {
    if (!value) {
        return fallback;
    }

    const parsed = Number(value);
    if (!Number.isInteger(parsed) || parsed < 0 || parsed > 36) {
        throw new Error("COMMUNITY_TOKEN_DECIMALS must be an integer from 0 to 36");
    }
    return parsed;
}

export function getCygnxConfig(runtime: IAgentRuntime): CygnxRewardConfig {
    const mnemonic = runtime.getSetting("INJECTIVE_MNEMONIC")?.trim();
    const privateKeyHex = runtime.getSetting("INJECTIVE_PRIVATE_KEY")?.trim();

    if (!mnemonic && !privateKeyHex) {
        throw new Error(
            "INJECTIVE_MNEMONIC or INJECTIVE_PRIVATE_KEY is not configured",
        );
    }

    return {
        denom:
            runtime.getSetting("COMMUNITY_TOKEN_DENOM")?.trim() ||
            DEFAULT_COMMUNITY_DENOM,
        symbol:
            runtime.getSetting("COMMUNITY_TOKEN_SYMBOL")?.trim() ||
            DEFAULT_COMMUNITY_SYMBOL,
        decimals: parsePositiveInteger(
            runtime.getSetting("COMMUNITY_TOKEN_DECIMALS"),
            DEFAULT_COMMUNITY_DECIMALS,
        ),
        mnemonic: mnemonic || undefined,
        privateKeyHex: privateKeyHex || undefined,
        memo: runtime.getSetting("INJECTIVE_MEMO") || undefined,
    };
}

export function decimalToBaseUnits(amountInput: string, decimals: number): string {
    const amount = amountInput.startsWith(".") ? `0${amountInput}` : amountInput;
    if (!/^\d+(?:\.\d+)?$/.test(amount)) {
        throw new Error(`Invalid amount: ${amountInput}`);
    }

    const [wholeRaw, fractionRaw = ""] = amount.split(".");
    if (fractionRaw.length > decimals) {
        throw new Error(
            `Amount has ${fractionRaw.length} decimal places, but this token supports only ${decimals}`,
        );
    }

    const whole = wholeRaw.replace(/^0+(?=\d)/, "");
    const fraction = fractionRaw.padEnd(decimals, "0");
    const baseUnits = `${whole}${fraction}`.replace(/^0+(?=\d)/, "");

    if (!baseUnits || /^0*$/.test(baseUnits)) {
        throw new Error("Amount must be greater than zero");
    }

    return baseUnits;
}

export function getPrivateKey(config: CygnxRewardConfig): PrivateKey {
    if (config.privateKeyHex) {
        return PrivateKey.fromHex(config.privateKeyHex);
    }
    return PrivateKey.fromMnemonic(config.mnemonic as string);
}

export function getRewardWalletAddress(config: CygnxRewardConfig): string {
    return getPrivateKey(config).toBech32();
}

export async function sendCygnxReward(params: {
    config: CygnxRewardConfig;
    recipient: string;
    amount?: string;
    memo?: string;
}): Promise<{ txHash: string; sender: string; baseAmount: string }> {
    const { config, recipient } = params;
    const privateKey = getPrivateKey(config);
    const senderAddress = privateKey.toBech32();
    const baseAmount = decimalToBaseUnits(params.amount || "1", config.decimals);

    const msg = MsgSend.fromJSON({
        amount: {
            denom: config.denom,
            amount: baseAmount,
        },
        srcInjectiveAddress: senderAddress,
        dstInjectiveAddress: recipient,
    });

    const broadcaster = new MsgBroadcasterWithPk({ privateKey });
    const txResponse = await broadcaster.broadcast({
        msgs: msg,
        memo: params.memo || config.memo || "CYGNX community reward",
    });

    if (txResponse.code !== 0) {
        throw new Error(txResponse.rawLog || "Transaction broadcast failed");
    }

    return {
        txHash: txResponse.txHash,
        sender: senderAddress,
        baseAmount,
    };
}
