import {
    elizaLogger,
    type Action,
    type HandlerCallback,
    type IAgentRuntime,
    type Memory,
    type State,
} from "@elizaos/core";
import {
    getActorDisplayName,
    getRegistryPath,
    mutateRegistry,
} from "../utils/registry.ts";

const unregistrationPatterns = [
    /(?:^|\s)\/?unregister(?:@\w+)?(?:\s+(?:me|my|injective|cygnx|address))*\b/i,
    /\b(?:remove|delete|forget)\s+my\s+(?:(?:injective|cygnx)\s+)?address\b/i,
];

export function isSelfUnregistrationRequest(text: string): boolean {
    return unregistrationPatterns.some((pattern) => pattern.test(text));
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

export const injectiveUnregisterAddressAction: Action = {
    name: "INJECTIVE_UNREGISTER_ADDRESS",
    similes: [
        "UNREGISTER_INJECTIVE_ADDRESS",
        "UNREGISTER_CYGNX_ADDRESS",
        "REMOVE_INJECTIVE_ADDRESS",
        "DELETE_INJECTIVE_ADDRESS",
    ],
    description:
        "Remove the sender's own registered Injective address so they stop receiving CYGNX rewards or can register a different address. Use when a user says 'unregister me', 'unregister my address', or 'remove my injective address'. This action only ever unregisters the sender of the current message, never another user.",
    validate: async (_runtime: IAgentRuntime, message: Memory) => {
        return isSelfUnregistrationRequest(message.content?.text || "");
    },
    handler: async (
        runtime: IAgentRuntime,
        message: Memory,
        state?: State,
        _options?: { [key: string]: unknown },
        callback?: HandlerCallback,
    ) => {
        const text = message.content?.text || "";

        if (!isSelfUnregistrationRequest(text)) {
            await respond(
                callback,
                "I couldn't parse that unregistration. Use: unregister me",
                { error: "invalid_unregistration_syntax" },
            );
            return false;
        }

        try {
            const displayName = getActorDisplayName(state, message.userId);
            const registryPath = getRegistryPath(runtime);

            const removed = mutateRegistry(registryPath, (registry) => {
                const existing = registry.users[message.userId];
                if (existing) {
                    delete registry.users[message.userId];
                }
                return Boolean(existing);
            });

            if (!removed) {
                await respond(
                    callback,
                    `${displayName} has no Injective address registered. Register one with: register inj1...`,
                    { error: "no_address_registered", userId: message.userId },
                );
                return false;
            }

            elizaLogger.success(
                `Unregistered Injective reward address for ${displayName}`,
            );

            await respond(
                callback,
                `Removed ${displayName}'s registered Injective address. You will not receive CYGNX rewards until you register again with: register inj1...`,
                {
                    success: true,
                    userId: message.userId,
                    action: "INJECTIVE_UNREGISTER_ADDRESS",
                },
            );
            return true;
        } catch (error) {
            const errorMessage =
                error instanceof Error ? error.message : String(error);
            elizaLogger.error(
                "Failed to unregister Injective address:",
                errorMessage,
            );
            await respond(
                callback,
                `I couldn't remove that Injective address: ${errorMessage}`,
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
                    text: "unregister me",
                },
            },
            {
                user: "{{user2}}",
                content: {
                    text: "Removing your Injective reward address.",
                    action: "INJECTIVE_UNREGISTER_ADDRESS",
                },
            },
        ],
        [
            {
                user: "{{user1}}",
                content: {
                    text: "remove my injective address",
                },
            },
            {
                user: "{{user2}}",
                content: {
                    text: "Unregistering your Injective address.",
                    action: "INJECTIVE_UNREGISTER_ADDRESS",
                },
            },
        ],
    ],
};
