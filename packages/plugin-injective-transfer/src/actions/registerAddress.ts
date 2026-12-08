import {
    elizaLogger,
    type Action,
    type HandlerCallback,
    type IAgentRuntime,
    type Memory,
    type State,
} from "@elizaos/core";
import { detectChainFromAddress } from "../utils/chains.ts";
import {
    getActorDisplayName,
    getRegistryPath,
    mutateRegistry,
} from "../utils/registry.ts";

const ADDRESS_CAPTURE =
    "(inj1[02-9ac-hj-np-z]{38}|0x[0-9a-fA-F]{40}|[1-9A-HJ-NP-Za-km-z]{32,44})";

const registrationPatterns = [
    new RegExp(
        `(?:^|\\s)(?:\\/register(?:@\\w+)?|register)(?:\\s+my)?(?:\\s+(?:injective|cygnx|evm|solana))?(?:\\s+address)?\\s+${ADDRESS_CAPTURE}\\b`,
        "i",
    ),
    new RegExp(
        `\\bmy\\s+(?:(?:injective|cygnx|evm|solana)\\s+)?address\\s+(?:is|=)\\s+${ADDRESS_CAPTURE}\\b`,
        "i",
    ),
    new RegExp(
        `\\bset\\s+my\\s+(?:(?:injective|cygnx|evm|solana)\\s+)?address\\s+(?:to\\s+)?${ADDRESS_CAPTURE}\\b`,
        "i",
    ),
];

export function extractSelfRegistrationAddress(text: string): string | null {
    for (const pattern of registrationPatterns) {
        const match = text.match(pattern);
        if (match?.[1]) {
            return match[1];
        }
    }

    return null;
}

function shortenAddress(address: string): string {
    return `${address.slice(0, 10)}...${address.slice(-6)}`;
}

async function respond(
    callback: HandlerCallback | undefined,
    text: string,
    extra: Record<string, unknown> = {},
) {
    if (callback) {
        await callback({ text, ...extra });
    }
}

export const injectiveRegisterAddressAction: Action = {
    name: "INJECTIVE_REGISTER_ADDRESS",
    similes: [
        "REGISTER_INJECTIVE_ADDRESS",
        "REGISTER_CYGNX_ADDRESS",
        "SAVE_INJECTIVE_ADDRESS",
    ],
    description:
        "Register the sender's own payout address for community rewards. Supported formats: Injective 'inj1...', EVM '0x...' (Base), or Solana base58. Use when a user says 'register inj1...', 'register 0x...', 'my address is ...', or 'set my address to ...'. This action only ever registers the address for the sender of the current message, never for another user.",
    validate: async (_runtime: IAgentRuntime, message: Memory) => {
        const address = extractSelfRegistrationAddress(
            message.content?.text || "",
        );
        return Boolean(address && detectChainFromAddress(address));
    },
    handler: async (
        runtime: IAgentRuntime,
        message: Memory,
        state?: State,
        _options?: { [key: string]: unknown },
        callback?: HandlerCallback,
    ) => {
        const text = message.content?.text || "";
        const address = extractSelfRegistrationAddress(text);
        const chain = address ? detectChainFromAddress(address) : null;

        if (!address || !chain) {
            await respond(
                callback,
                "I couldn't parse that registration or the address isn't valid. Use: register inj1... , register 0x... , or register <solana-address>",
                { error: "invalid_registration" },
            );
            return false;
        }

        try {
            const displayName = getActorDisplayName(state, message.userId);
            const registryPath = getRegistryPath(runtime);
            const now = Date.now();

            mutateRegistry(registryPath, (registry) => {
                const existing = registry.users[message.userId];
                registry.users[message.userId] = {
                    userId: message.userId,
                    address,
                    chain,
                    username: displayName,
                    displayName,
                    registeredAt: existing?.registeredAt || now,
                    updatedAt: now,
                };
            });

            elizaLogger.success(
                `Registered ${chain} reward address for ${displayName}`,
            );

            await respond(
                callback,
                `Registered ${displayName}'s ${chain} address for community rewards: ${shortenAddress(address)}`,
                {
                    success: true,
                    userId: message.userId,
                    address,
                    chain,
                    action: "INJECTIVE_REGISTER_ADDRESS",
                },
            );
            return true;
        } catch (error) {
            const errorMessage =
                error instanceof Error ? error.message : String(error);
            elizaLogger.error("Failed to register Injective address:", errorMessage);
            await respond(
                callback,
                `I couldn't save that Injective address: ${errorMessage}`,
                { error: errorMessage },
            );
            return false;
        }
    },
    examples: [
        [
            {
                user: "{{user1}}",
                content: {
                    text: "register inj10e0525sfrf53yh2aljmm3sn9jq5njk7lwfmzjf",
                },
            },
            {
                user: "{{user2}}",
                content: {
                    text: "Registering your Injective address.",
                    action: "INJECTIVE_REGISTER_ADDRESS",
                },
            },
        ],
        [
            {
                user: "{{user1}}",
                content: {
                    text: "my injective address is inj10e0525sfrf53yh2aljmm3sn9jq5njk7lwfmzjf",
                },
            },
            {
                user: "{{user2}}",
                content: {
                    text: "Saving your Injective reward address.",
                    action: "INJECTIVE_REGISTER_ADDRESS",
                },
            },
        ],
    ],
};
