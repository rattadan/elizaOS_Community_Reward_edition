import {
    elizaLogger,
    generateText,
    ModelClass,
    parseJSONObjectFromText,
    type Action,
    type HandlerCallback,
    type IAgentRuntime,
    type Memory,
    type State,
} from "@elizaos/core";
import { extractSelfRegistrationAddress } from "./registerAddress.ts";
import { detectChainFromAddress } from "../utils/chains.ts";
import {
    getCygnxConfig,
    sendCygnxReward,
} from "../utils/injective.ts";
import { getEvmConfig, sendEvmReward } from "../utils/evm.ts";
import { getSolanaConfig, sendSolanaReward } from "../utils/solana.ts";
import {
    buildRewardKey,
    countRewardsSince,
    countUserRewards,
    getActorDisplayName,
    getRegistryPath,
    loadRegistry,
    markNotificationSent,
    mutateRegistry,
    notificationAlreadySent,
    rewardAlreadyExists,
    saveRegistry,
    updateStoredDisplayName,
    upsertUserProfile,
} from "../utils/registry.ts";

type RewardAssessment = {
    shouldReward: boolean;
    targetMemory?: Memory;
    targetUserId?: string;
    reason?: string;
    targetLabel?: string;
    nomination?: boolean;
    amount?: number;
    gm?: boolean;
    greeting?: "gm" | "gn";
};

type TranscriptEntry = {
    label: string;
    memory: Memory;
    senderName: string;
    isCurrent: boolean;
};

const rewardAssessmentCache = new Map<string, RewardAssessment>();
const pendingRewards = new Set<string>();
const MAX_ASSESSMENT_CACHE_SIZE = 500;

function isPossibleRewardCandidate(text: string): boolean {
    const trimmed = text.trim();
    return Boolean(trimmed && !extractSelfRegistrationAddress(trimmed));
}

function oneLine(text: string, maxLength = 550): string {
    const normalized = text.replace(/\s+/g, " ").trim();
    return normalized.length > maxLength
        ? `${normalized.slice(0, maxLength)}...`
        : normalized;
}

function buildTranscript(
    runtime: IAgentRuntime,
    message: Memory,
    state?: State,
): { transcript: string; entries: TranscriptEntry[] } {
    const priorMessages = (state?.recentMessagesData || [])
        .filter(
            (candidate) =>
                candidate.id !== message.id &&
                candidate.content?.text &&
                candidate.userId !== runtime.agentId,
        )
        .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
        .slice(0, 7);

    const entries: TranscriptEntry[] = [message, ...priorMessages].map(
        (memory, index) => ({
            label: `M${index}`,
            memory,
            senderName:
                memory.userId === runtime.agentId
                    ? runtime.character?.name || "Bud"
                    : getActorDisplayName(state, memory.userId),
            isCurrent: index === 0,
        }),
    );

    const labelByMemoryId = new Map(
        entries.map((entry) => [entry.memory.id, entry.label]),
    );

    const transcript = entries
        .map((entry) => {
            const replyTo = entry.memory.content?.inReplyTo
                ? labelByMemoryId.get(entry.memory.content.inReplyTo)
                : undefined;
            return [
                `${entry.label}${entry.isCurrent ? " [CURRENT MESSAGE]" : ""}`,
                `sender=${entry.senderName}`,
                replyTo ? `replyTo=${replyTo}` : null,
                `text=${oneLine(entry.memory.content?.text || "")}`,
            ]
                .filter(Boolean)
                .join(" | ");
        })
        .join("\n");

    return { transcript, entries };
}

function cacheAssessment(key: string, assessment: RewardAssessment): RewardAssessment {
    rewardAssessmentCache.set(key, assessment);
    if (rewardAssessmentCache.size > MAX_ASSESSMENT_CACHE_SIZE) {
        const oldestKey = rewardAssessmentCache.keys().next().value;
        if (oldestKey) {
            rewardAssessmentCache.delete(oldestKey);
        }
    }
    return assessment;
}

function emptyAssessment(): RewardAssessment {
    return { shouldReward: false };
}

function escapeRegExp(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function replaceLabelsWithNames(
    reason: string,
    entries: TranscriptEntry[],
): string {
    return reason.replace(/\bM(\d+)\b/g, (match, index) => {
        const entry = entries[Number(index)];
        return entry ? entry.senderName : match;
    });
}

function findUserIdByUsername(
    state: State | undefined,
    username: string,
): string | undefined {
    const normalized = username.replace(/^@/, "").toLowerCase();
    const actor = state?.actorsData?.find(
        (candidate) =>
            candidate.username?.toLowerCase() === normalized ||
            candidate.name?.toLowerCase() === normalized,
    );

    return (actor as unknown as { id?: string } | undefined)?.id;
}

function isUsernameMentioned(text: string, username: string): boolean {
    const normalized = username.replace(/^@/, "");
    if (!normalized) {
        return false;
    }
    return new RegExp(`@${escapeRegExp(normalized)}\\b`, "i").test(text);
}

function isGreetingOnly(text: string): "gm" | "gn" | null {
    const trimmed = text.trim();
    if (trimmed.length > 30 || trimmed.includes("?")) {
        return null;
    }
    if (/^(gm+|good\s+morning)\b/i.test(trimmed)) {
        return "gm";
    }
    if (/^(gn+|good\s*night|goodnight)\b/i.test(trimmed)) {
        return "gn";
    }
    return null;
}

async function assessReward(
    runtime: IAgentRuntime,
    message: Memory,
    state?: State,
): Promise<RewardAssessment> {
    const text = message.content?.text || "";
    const cacheKey =
        message.id || `${message.userId}:${message.createdAt}:${text.slice(0, 80)}`;
    const cached = rewardAssessmentCache.get(cacheKey);
    if (cached) {
        return cached;
    }

    if (
        message.userId === runtime.agentId ||
        !isPossibleRewardCandidate(text) ||
        (!runtime.getSetting("INJECTIVE_MNEMONIC") &&
            !runtime.getSetting("INJECTIVE_PRIVATE_KEY") &&
            !runtime.getSetting("EVM_REWARD_PRIVATE_KEY") &&
            !runtime.getSetting("SOLANA_REWARD_PRIVATE_KEY"))
    ) {
        return cacheAssessment(cacheKey, emptyAssessment());
    }

    const greetingKind = isGreetingOnly(text);
    if (greetingKind) {
        elizaLogger.info(
            `CYGNX greeting reward candidate: ${greetingKind} from ${message.userId}`,
        );
        return cacheAssessment(cacheKey, {
            shouldReward: true,
            targetMemory: message,
            targetUserId: message.userId,
            targetLabel: "M0",
            reason:
                greetingKind === "gm"
                    ? "spreading good morning vibes"
                    : "spreading good night vibes",
            amount: 0.5,
            gm: true,
            greeting: greetingKind,
        });
    }

    const { transcript, entries } = buildTranscript(runtime, message, state);

    const registryPath = getRegistryPath(runtime);
    const registry = mutateRegistry(registryPath, (mutableRegistry) => {
        for (const entry of entries) {
            if (entry.memory.userId !== runtime.agentId) {
                upsertUserProfile(
                    mutableRegistry,
                    entry.memory.userId,
                    entry.senderName,
                );
            }
        }
        return mutableRegistry;
    });

    const participantInfo = entries
        .filter((entry) => entry.memory.userId !== runtime.agentId)
        .map((entry) => {
            const userId = entry.memory.userId;
            const profile = registry.profiles[userId];
            const registered = registry.users[userId] ? "yes" : "no";
            const rewardCount = countUserRewards(registry, userId);
            const firstSeen = profile
                ? new Date(profile.firstSeenAt).toISOString().slice(0, 10)
                : "unknown";
            return `- ${entry.senderName}: registered=${registered}, rewardsReceived=${rewardCount}, firstSeen=${firstSeen}`;
        })
        .join("\n");

    const prompt = `You are a strict classifier for a crypto community reward system.

Decide whether the CURRENT MESSAGE M0 deserves a fixed community reward, and which message author should receive it.

Evaluate semantic meaning rather than keywords or message length. Even a very short message can qualify if it is genuinely helpful, substantive, kind, or appreciative in context.

Reward rules:
1. If M0 is itself a substantive helpful answer, useful explanation, or clearly kind/supportive contribution to another community member, target M0.
2. If M0 expresses thanks, appreciation, praise, or gratitude for another person's answer/help, target the earlier message that provided that answer/help, not M0.
3. If the exact contribution is not visible, but M0 clearly identifies another participant with an @username and expresses concrete gratitude or praise for that person's help, kindness, answer, or positive contribution, set targetUsername to that mentioned username. Use this only for clear contribution-based praise, not vague popularity, jokes, or reward requests without a contribution.
4. If M0 treats Bud (the agent) with genuine respect or politeness, or politely answers or responds to one of Bud's posts or questions, target M0. For such politeness rewards the amount should be 1, or at most 2 when the polite response also contains real substance. Do not reward empty flattery, sarcasm, or repetitive buttering-up.
5. If M0 is merely a greeting, question, request, command to the bot, generic chat, speculation, spam, or a compliment with no helpful/kind contribution and no respectful engagement with Bud, do not reward it.
6. Never target Bud, the agent, or a bot as the reward recipient.
7. If the correct target is unclear, do not reward.
8. Be conservative. False negatives are better than false positives.
9. In the reason field, ALWAYS refer to people by their sender names, NEVER by labels like M0 or M1. Labels are only for targetLabel.
10. Choose an amount from 1 to 10 based on the cleverness, quality, and impact of the contribution:
   - 1-2: simple but genuine help or kindness (most rewards should be here)
   - 3-4: clearly useful, thoughtful, or clever contribution
   - 5-6: exceptional explanation or effort that helped significantly
   - 7-10: reserved for truly outstanding, rare contributions - almost never use these
   When in doubt, pick a lower number. For nominations where the exact contribution is not visible, never go above 3.

Conversation labels:
${transcript}

Participant info:
${participantInfo || "none"}

Return JSON only, with no markdown and no explanation:
{"shouldReward":true_or_false,"targetLabel":"M0_or_M1_or_..._or_NONE","targetUsername":"username_or_NONE","amount":integer_1_to_10,"reason":"short reason using sender names, never M labels"}`;

    try {
        const response = await generateText({
            runtime,
            context: prompt,
            modelClass: ModelClass.SMALL,
        });
        const parsed = parseJSONObjectFromText(response);

        const shouldReward =
            parsed?.shouldReward === true || parsed?.shouldReward === "true";
        if (!parsed || !shouldReward) {
            return cacheAssessment(cacheKey, emptyAssessment());
        }

        const reason =
            typeof parsed.reason === "string"
                ? replaceLabelsWithNames(parsed.reason.slice(0, 180), entries)
                : "positive community contribution";
        const maxAmount = parseOptionalPositiveInteger(
            runtime.getSetting("COMMUNITY_MAX_REWARD_AMOUNT"),
        ) || 10;
        const rawAmount = Number(parsed.amount);
        const amount = Number.isFinite(rawAmount)
            ? Math.min(Math.max(Math.round(rawAmount), 1), maxAmount)
            : 1;
        const targetEntry =
            typeof parsed.targetLabel === "string" &&
            parsed.targetLabel !== "NONE"
                ? entries.find((entry) => entry.label === parsed.targetLabel)
                : undefined;

        if (
            targetEntry &&
            targetEntry.memory.userId !== runtime.agentId &&
            !(
                targetEntry.memory.id !== message.id &&
                targetEntry.memory.userId === message.userId
            )
        ) {
            return cacheAssessment(cacheKey, {
                shouldReward: true,
                targetMemory: targetEntry.memory,
                targetUserId: targetEntry.memory.userId,
                targetLabel: targetEntry.label,
                reason,
                amount,
            });
        }

        const targetUsername =
            typeof parsed.targetUsername === "string"
                ? parsed.targetUsername.replace(/^@/, "")
                : "";
        if (
            !targetUsername ||
            targetUsername.toUpperCase() === "NONE" ||
            !isUsernameMentioned(text, targetUsername)
        ) {
            return cacheAssessment(cacheKey, emptyAssessment());
        }

        const targetUserId = findUserIdByUsername(state, targetUsername);
        if (
            !targetUserId ||
            targetUserId === runtime.agentId ||
            targetUserId === message.userId
        ) {
            return cacheAssessment(cacheKey, emptyAssessment());
        }

        const targetMemory = entries.find(
            (entry) =>
                entry.memory.id !== message.id &&
                entry.memory.userId === targetUserId,
        )?.memory;

        return cacheAssessment(cacheKey, {
            shouldReward: true,
            targetMemory,
            targetUserId,
            nomination: true,
            reason,
            amount: Math.min(amount, 3),
        });
    } catch (error) {
        elizaLogger.error("CYGNX reward classification failed:", error);
        return cacheAssessment(cacheKey, emptyAssessment());
    }
}

function parseOptionalPositiveInteger(value: string | null): number | null {
    if (!value) {
        return null;
    }
    const parsed = Number(value);
    if (!Number.isInteger(parsed) || parsed <= 0) {
        return null;
    }
    return parsed;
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

export const cygnxRewardAction: Action = {
    name: "CYGNX_REWARD",
    similes: [
        "SEND_CYGNX_REWARD",
        "REWARD_WITH_CYGNX",
        "CYGNX_COMMUNITY_REWARD",
    ],
    description:
        "Send 1 to 10 CYGNX as a community reward (0.5 for good-morning greetings), with the amount reflecting how clever, helpful, or impactful the contribution was. Use when a user posts a substantive helpful answer or kind contribution, when a user appreciates another person's answer and the original answerer can be identified, or when a user explicitly praises another participant by @username for concrete help or kindness. Rewards only go to the Injective address that the recipient personally registered. Never send more than 10 CYGNX and never send to an address supplied in the current message.",
    validate: async (runtime: IAgentRuntime, message: Memory, state?: State) => {
        const assessment = await assessReward(runtime, message, state);
        return assessment.shouldReward;
    },
    handler: async (
        runtime: IAgentRuntime,
        message: Memory,
        state?: State,
        _options?: { [key: string]: unknown },
        callback?: HandlerCallback,
    ) => {
        const assessment = await assessReward(runtime, message, state);
        if (!assessment.shouldReward || !assessment.targetUserId) {
            return false;
        }
        elizaLogger.info(
            `CYGNX reward handler: target=${assessment.targetUserId} amount=${assessment.amount} gm=${Boolean(assessment.gm)} nomination=${Boolean(assessment.nomination)}`,
        );

        const targetMemory = assessment.targetMemory;
        const targetUserId = assessment.targetUserId;
        const rewardDay = new Date().toISOString().slice(0, 10);
        const rewardKey = assessment.nomination
            ? `nomination:${rewardDay}:${message.userId}:${targetUserId}`
            : assessment.gm
                ? `${assessment.greeting || "gm"}:${Math.floor(Date.now() / (12 * 60 * 60 * 1000))}:${targetUserId}`
                : buildRewardKey(message, targetMemory);
        const registryPath = getRegistryPath(runtime);
        const displayName = getActorDisplayName(state, targetUserId);

        if (pendingRewards.has(rewardKey)) {
            return true;
        }

        pendingRewards.add(rewardKey);
        try {
            const registry = loadRegistry(registryPath);
            updateStoredDisplayName(registry, targetUserId, displayName);
            saveRegistry(registryPath, registry);

            const registeredUser = registry.users[targetUserId];
            if (!registeredUser) {
                const notificationKey = `unregistered:${targetUserId}:${rewardDay}`;
                const shouldNotify = !notificationAlreadySent(
                    registry,
                    notificationKey,
                );

                if (shouldNotify) {
                    mutateRegistry(registryPath, (mutableRegistry) => {
                        markNotificationSent(mutableRegistry, notificationKey);
                    });
                    await respond(
                        callback,
                        `${displayName} earned a community reward, but no payout address is registered for them yet. They can register their own address with: register inj1... , register 0x... , or register <solana-address>`,
                        {
                            success: false,
                            error: "recipient_not_registered",
                            recipientUserId: targetUserId,
                            action: "CYGNX_REWARD",
                        },
                    );
                }
                return false;
            }

            if (rewardAlreadyExists(registry, rewardKey)) {
                elizaLogger.info(`CYGNX reward dedup hit: ${rewardKey}`);
                return true;
            }

            const since = Date.now() - 24 * 60 * 60 * 1000;
            const globalDailyLimit = parseOptionalPositiveInteger(
                runtime.getSetting("COMMUNITY_DAILY_REWARD_LIMIT"),
            );
            const userDailyLimit = parseOptionalPositiveInteger(
                runtime.getSetting("COMMUNITY_USER_DAILY_REWARD_LIMIT"),
            );

            if (
                globalDailyLimit &&
                countRewardsSince(registry, since) >= globalDailyLimit
            ) {
                elizaLogger.warn("CYGNX global daily reward limit reached");
                return false;
            }

            if (
                userDailyLimit &&
                countRewardsSince(registry, since, targetUserId) >= userDailyLimit
            ) {
                elizaLogger.warn(
                    `CYGNX user daily reward limit reached for ${displayName}`,
                );
                return false;
            }

            const chain =
                registeredUser.chain ||
                detectChainFromAddress(registeredUser.address);
            if (!chain) {
                elizaLogger.warn(
                    `Unknown chain for registered address ${registeredUser.address}`,
                );
                return false;
            }

            const amount = String(assessment.amount || 1);
            const memoReason = (assessment.reason || "positive community contribution")
                .replace(/\s+/g, " ")
                .trim()
                .slice(0, 200);
            elizaLogger.info(
                `CYGNX transfer starting on ${chain}: ${amount} to ${registeredUser.address || "unknown"}`,
            );

            let txHash: string;
            let symbol: string;
            let tokenId: string;
            let explorerUrl: string;
            if (chain === "evm") {
                const evmConfig = getEvmConfig(runtime);
                if (!evmConfig) {
                    throw new Error(
                        "EVM rewards are not configured (set EVM_REWARD_PRIVATE_KEY or INJECTIVE_PRIVATE_KEY)",
                    );
                }
                const transfer = await sendEvmReward({
                    config: evmConfig,
                    recipient: registeredUser.address,
                    amount,
                });
                txHash = transfer.txHash;
                symbol = evmConfig.symbol;
                tokenId = evmConfig.tokenAddress || "native";
                explorerUrl = evmConfig.explorerTxUrl(txHash);
            } else if (chain === "solana") {
                const solanaConfig = getSolanaConfig(runtime);
                if (!solanaConfig) {
                    throw new Error(
                        "Solana rewards are not configured (set SOLANA_REWARD_PRIVATE_KEY)",
                    );
                }
                const transfer = await sendSolanaReward({
                    config: solanaConfig,
                    recipient: registeredUser.address,
                    amount,
                });
                txHash = transfer.txHash;
                symbol = solanaConfig.symbol;
                tokenId = solanaConfig.mint?.toBase58() || "native";
                explorerUrl = solanaConfig.explorerTxUrl(txHash);
            } else {
                const config = getCygnxConfig(runtime);
                const transfer = await sendCygnxReward({
                    config,
                    recipient: registeredUser.address,
                    amount,
                    memo: `CYGNX community reward: ${memoReason}`,
                });
                txHash = transfer.txHash;
                symbol = config.symbol;
                tokenId = config.denom;
                explorerUrl = `https://injscan.com/transaction/0x${txHash.toLowerCase()}/`;
            }

            mutateRegistry(registryPath, (mutableRegistry) => {
                updateStoredDisplayName(
                    mutableRegistry,
                    targetUserId,
                    displayName,
                );
                mutableRegistry.rewards[rewardKey] = {
                    key: rewardKey,
                    sourceMessageId: message.id,
                    targetMessageId: targetMemory?.id,
                    sourceUserId: message.userId,
                    nomination: assessment.nomination || false,
                    recipientUserId: targetUserId,
                    recipientAddress: registeredUser.address,
                    recipientChain: chain,
                    recipientName: displayName,
                    amount,
                    symbol,
                    denom: tokenId,
                    txHash,
                    reason: assessment.reason,
                    createdAt: Date.now(),
                };
            });

            elizaLogger.success(
                `Sent ${amount} ${symbol} reward to ${displayName} on ${chain}: ${txHash}`,
            );

            await respond(
                callback,
                `Sent ${amount} ${symbol} to ${displayName} (${shortenAddress(registeredUser.address)}) for ${assessment.reason || "a positive community contribution"}.\nTransaction: ${explorerUrl}`,
                {
                    success: true,
                    txHash,
                    amount,
                    denom: tokenId,
                    symbol,
                    chain,
                    recipient: registeredUser.address,
                    recipientUserId: targetUserId,
                    recipientName: displayName,
                    rewardKey,
                    action: "CYGNX_REWARD",
                },
            );
            return true;
        } catch (error) {
            const errorMessage =
                error instanceof Error ? error.message : String(error);
            elizaLogger.error("CYGNX reward failed:", errorMessage);
            await respond(
                callback,
                `I identified a CYGNX reward, but couldn't broadcast it: ${errorMessage}`,
                { error: errorMessage, action: "CYGNX_REWARD" },
            );
            return false;
        } finally {
            pendingRewards.delete(rewardKey);
        }
    },
    examples: [
        [
            {
                user: "{{user1}}",
                content: {
                    text: "You can derive the amount by converting the display units into base units first, then broadcast MsgSend.",
                },
            },
            {
                user: "{{user2}}",
                content: {
                    text: "That was helpful. Sending a CYGNX reward.",
                    action: "CYGNX_REWARD",
                },
            },
        ],
        [
            {
                user: "{{user1}}",
                content: {
                    text: "Thanks, that explanation really answered my question.",
                },
            },
            {
                user: "{{user2}}",
                content: {
                    text: "Rewarding the helpful answer with CYGNX.",
                    action: "CYGNX_REWARD",
                },
            },
        ],
    ],
};
