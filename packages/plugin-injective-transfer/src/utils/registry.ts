import fs from "node:fs";
import path from "node:path";
import type { IAgentRuntime, Memory, State } from "@elizaos/core";

export type RegisteredInjectiveUser = {
    userId: string;
    address: string;
    chain?: "injective" | "evm" | "solana";
    username?: string;
    displayName?: string;
    registeredAt: number;
    updatedAt: number;
};

export type RewardRecord = {
    key: string;
    sourceMessageId?: string;
    targetMessageId?: string;
    sourceUserId?: string;
    nomination?: boolean;
    recipientUserId: string;
    recipientAddress: string;
    recipientChain?: "injective" | "evm" | "solana";
    recipientName?: string;
    amount: string;
    symbol: string;
    denom: string;
    txHash: string;
    reason?: string;
    createdAt: number;
};

export type UserProfile = {
    userId: string;
    username?: string;
    displayName?: string;
    firstSeenAt: number;
    lastSeenAt: number;
};

export type CygnxRegistry = {
    version: 1;
    users: Record<string, RegisteredInjectiveUser>;
    rewards: Record<string, RewardRecord>;
    notifications: Record<string, number>;
    profiles: Record<string, UserProfile>;
};

function emptyRegistry(): CygnxRegistry {
    return {
        version: 1,
        users: {},
        rewards: {},
        notifications: {},
        profiles: {},
    };
}

export function getRegistryPath(runtime: IAgentRuntime): string {
    return (
        runtime.getSetting("COMMUNITY_REGISTRY_PATH") ||
        path.resolve(process.cwd(), "agent/data/community-registry.json")
    );
}

export function loadRegistry(filePath: string): CygnxRegistry {
    if (!fs.existsSync(filePath)) {
        return emptyRegistry();
    }

    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return {
        ...emptyRegistry(),
        ...parsed,
        users: parsed.users || {},
        rewards: parsed.rewards || {},
        notifications: parsed.notifications || {},
        profiles: parsed.profiles || {},
    };
}

export function saveRegistry(filePath: string, registry: CygnxRegistry): void {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const temporaryPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(temporaryPath, `${JSON.stringify(registry, null, 2)}\n`, {
        mode: 0o600,
    });
    fs.renameSync(temporaryPath, filePath);
    try {
        fs.chmodSync(filePath, 0o600);
    } catch {}
}

export function mutateRegistry<T>(
    filePath: string,
    mutate: (registry: CygnxRegistry) => T,
): T {
    const registry = loadRegistry(filePath);
    const result = mutate(registry);
    saveRegistry(filePath, registry);
    return result;
}

export function getActorDisplayName(
    state: State | undefined,
    userId: string,
): string {
    const actor = state?.actorsData?.find(
        (candidate) => (candidate as unknown as { id?: string }).id === userId,
    );

    return (
        actor?.username ||
        actor?.name ||
        `user-${userId.slice(0, 8)}`
    );
}

export function updateStoredDisplayName(
    registry: CygnxRegistry,
    userId: string,
    displayName?: string,
): void {
    const user = registry.users[userId];
    if (!user || !displayName) {
        return;
    }
    user.displayName = displayName;
    user.username = displayName;
    user.updatedAt = Date.now();
}

export function upsertUserProfile(
    registry: CygnxRegistry,
    userId: string,
    displayName?: string,
): void {
    const now = Date.now();
    const existing = registry.profiles[userId];
    if (existing) {
        if (displayName) {
            existing.displayName = displayName;
            existing.username = displayName;
        }
        existing.lastSeenAt = now;
        return;
    }
    registry.profiles[userId] = {
        userId,
        username: displayName,
        displayName,
        firstSeenAt: now,
        lastSeenAt: now,
    };
}

export function countUserRewards(
    registry: CygnxRegistry,
    recipientUserId: string,
): number {
    return Object.values(registry.rewards).filter(
        (reward) => reward.recipientUserId === recipientUserId,
    ).length;
}

export function rewardAlreadyExists(
    registry: CygnxRegistry,
    rewardKey: string,
): boolean {
    return Boolean(registry.rewards[rewardKey]);
}

export function countRewardsSince(
    registry: CygnxRegistry,
    since: number,
    recipientUserId?: string,
): number {
    return Object.values(registry.rewards).filter(
        (reward) =>
            reward.createdAt >= since &&
            (!recipientUserId || reward.recipientUserId === recipientUserId),
    ).length;
}

export function notificationAlreadySent(
    registry: CygnxRegistry,
    key: string,
): boolean {
    return Boolean(registry.notifications[key]);
}

export function markNotificationSent(
    registry: CygnxRegistry,
    key: string,
): void {
    registry.notifications[key] = Date.now();
}

export function buildRewardKey(
    sourceMessage: Memory,
    targetMessage?: Memory,
): string {
    return targetMessage?.id || sourceMessage.id || `${sourceMessage.userId}:${sourceMessage.createdAt}`;
}
