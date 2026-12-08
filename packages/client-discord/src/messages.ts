import { composeContext, composeRandomUser, generateText, embed } from "@elizaos/core";
import { generateMessageResponse, generateShouldRespond } from "@elizaos/core";
import {
    type Content,
    type HandlerCallback,
    type IAgentRuntime,
    type IBrowserService,
    type ISpeechService,
    type IVideoService,
    type Media,
    type Memory,
    ModelClass,
    ServiceType,
    type State,
    type UUID,
} from "@elizaos/core";
import { stringToUuid, getEmbeddingZeroVector, parseBooleanFromText, parseJSONObjectFromText } from "@elizaos/core";
import {
    ChannelType,
    type Client,
    type Message as DiscordMessage,
    PermissionsBitField,
    type TextChannel,
} from "discord.js";
import { elizaLogger } from "@elizaos/core";
import { AttachmentManager } from "./attachments.ts";
import type { VoiceManager } from "./voice.ts";
import {
    discordShouldRespondTemplate,
    discordMessageHandlerTemplate,
    discordAutoPostTemplate,
    discordAnnouncementHypeTemplate
} from "./templates.ts";
import {
    IGNORE_RESPONSE_WORDS,
    LOSE_INTEREST_WORDS,
    MESSAGE_CONSTANTS,
    MESSAGE_LENGTH_THRESHOLDS,
    RESPONSE_CHANCES,
    TEAM_COORDINATION,
    TIMING_CONSTANTS,
} from "./constants";
import {
    sendMessageInChunks,
    canSendMessage,
    cosineSimilarity,
} from "./utils.ts";
import * as fs from "fs";
import * as path from "path";

const CYGNX_FORCED_ACTIONS = [
    "INJECTIVE_REGISTER_ADDRESS",
    "INJECTIVE_UNREGISTER_ADDRESS",
    "CYGNX_REWARD",
    "CYGNX_LEADERBOARD",
];

interface MessageContext {
    content: string;
    timestamp: number;
}

interface AutoPostConfig {
    enabled: boolean;
    monitorTime: number;
    inactivityThreshold: number; // milliseconds
    mainChannelId: string;
    announcementChannelIds: string[];
    lastAutoPost?: number;
    minTimeBetweenPosts?: number; // minimum time between auto posts
}

type ModerationSignal = {
    shouldDelete: boolean;
    shouldInspectWithLlm: boolean;
    reason?: string;
};

type RecentModerationMessage = {
    channelId: string;
    normalizedText: string;
    timestamp: number;
};

type DiscordModerationConfig = {
    shouldDeleteScamOrSpam?: boolean;
    shouldUseLlmModeration?: boolean;
    moderationExemptRoleIds?: string[];
    crossChannelDuplicateDetection?: boolean;
    duplicateMessageWindowMs?: number;
    duplicateMessageThreshold?: number;
};

const DISCORD_SCAM_BAIT_PATTERNS = [
    "free nitro",
    "steam gift",
    "verify your wallet",
    "sync your wallet",
    "wallet validation",
    "claim your reward",
    "claim your airdrop",
    "double your crypto",
    "send 1 get 2",
    "guaranteed profit",
    "guaranteed returns",
    "instant returns",
    "click here to claim",
];

const DISCORD_PROMOTION_PATTERNS = [
    "airdrop",
    "claim",
    "bonus",
    "giveaway",
    "reward",
    "profit",
    "returns",
];

const DISCORD_URGENCY_PATTERNS = [
    "urgent",
    "limited time",
    "expires soon",
    "last chance",
    "act now",
    "immediately",
];

const DISCORD_CREDENTIAL_PATTERNS = [
    "seed phrase",
    "mnemonic phrase",
    "private key",
    "secret recovery phrase",
];

const DISCORD_SUPPORT_TICKET_PATTERNS = [
    "support ticket",
    "open a ticket",
    "open ticket",
    "create a ticket",
    "contact support",
    "dm support",
    "help desk",
    "customer support",
];

const DISCORD_JOB_OFFER_PATTERNS = [
    "open to projects",
    "open to work",
    "open for work",
    "open to full time",
    "available for work",
    "available for projects",
    "looking for a dev",
    "looking for a developer",
    "looking for an engineer",
    "is anyone who is looking for a dev",
    "is anyone looking for a dev",
    "dm if you are building",
    "dm if you're building",
    "feel free to reach out",
    "reach out",
    "i would be excited to work",
    "open to projects or full time",
    "for hire",
    "job offer",
];

const DISCORD_SERVICE_SKILL_PATTERNS = [
    "ai/ml engineer",
    "fullstack developer",
    "blockchain dev",
    "smart contract",
    "dapps",
    "trading bot",
    "web3 game",
    "typescript",
    "python",
    "rust",
    "golang",
    "next.js",
    "vue",
    "langgraph",
    "autogen",
    "crewai",
    "solidity",
    "solana",
    "ethereum",
    "base",
    "blast",
    "erc-4337",
];

export type InterestChannels = {
    [key: string]: {
        currentHandler: string | undefined;
        lastMessageSent: number;
        messages: { userId: UUID; userName: string; content: Content }[];
        previousContext?: MessageContext;
        contextSimilarityThreshold?: number;
    };
};

export class MessageManager {
    private client: Client;
    private runtime: IAgentRuntime;
    private attachmentManager: AttachmentManager;
    private interestChannels: InterestChannels = {};
    private recentModerationMessages: Map<string, RecentModerationMessage[]> = new Map();
    private discordClient: any;
    private voiceManager: VoiceManager;
    //Auto post
    private autoPostConfig: AutoPostConfig;
    private lastChannelActivity: { [channelId: string]: number } = {};
    private autoPostInterval: NodeJS.Timeout;
    // User analysis cache
    private userAnalysisCache: { [username: string]: string | null } = {};
    private cacheExpiry: { [username: string]: number } = {};
    private readonly CACHE_DURATION_MS = 30 * 60 * 1000; // 30 minutes

    /**
     * Generate a thought summary using the LLM for better embedding representation
     */
    async generateThoughtSummary(messageText: string): Promise<string> {
        const prompt = `Summarize your thoughts about the current topic and conversation in a concise way that captures the core meaning and intent.

Message: "${messageText}"

Provide a brief summary (1-2 sentences) that captures:
- The main topic/theme
- The intent or purpose 
- Key concepts or emotions
- Context that would be useful for future similarity matching

Summary:`;

        try {
            console.log(`[Thought Debug] Generating thought summary for Discord message text: "${messageText.slice(0, 100)}..."`);

            const response = await generateText({
                runtime: this.runtime,
                context: prompt,
                modelClass: ModelClass.SMALL,
            });

            const summary = response.trim();
            console.log(`[Thought Debug] Generated summary: "${summary}"`);

            // Fallback to original text if summary is empty or too short
            if (summary.length < 10) {
                console.log(`[Thought Debug] Summary too short (${summary.length} chars), using original text fallback`);
                return messageText.slice(0, 200); // Use first 200 chars as fallback
            }

            console.log(`[Thought Debug] Using generated thought summary for embedding (${summary.length} chars)`);
            return summary;
        } catch (error) {
            console.log(`[Thought Debug] Error generating summary: ${error.message}, using original text fallback`);
            // Fallback to truncated original text
            return messageText.slice(0, 200);
        }
    }

    constructor(discordClient: any, voiceManager: VoiceManager) {
        this.client = discordClient.client;
        this.voiceManager = voiceManager;
        this.discordClient = discordClient;
        this.runtime = discordClient.runtime;
        this.attachmentManager = new AttachmentManager(this.runtime);

        this.autoPostConfig = {
            enabled: this.runtime.character.clientConfig?.discord?.autoPost?.enabled || false,
            monitorTime: this.runtime.character.clientConfig?.discord?.autoPost?.monitorTime || 300000,
            inactivityThreshold: this.runtime.character.clientConfig?.discord?.autoPost?.inactivityThreshold || 3600000, // 1 hour default
            mainChannelId: this.runtime.character.clientConfig?.discord?.autoPost?.mainChannelId,
            announcementChannelIds: this.runtime.character.clientConfig?.discord?.autoPost?.announcementChannelIds || [],
            minTimeBetweenPosts: this.runtime.character.clientConfig?.discord?.autoPost?.minTimeBetweenPosts || 7200000, // 2 hours default
        };

        if (this.autoPostConfig.enabled) {
            this._startAutoPostMonitoring();
        }
    }

    private _getDuplicateMessageWindowMs(): number {
        const discordConfig =
            this.runtime.character.clientConfig?.discord as DiscordModerationConfig | undefined;
        return (
            discordConfig?.duplicateMessageWindowMs ||
            2 * 60 * 1000
        );
    }

    private _getDuplicateMessageThreshold(): number {
        const discordConfig =
            this.runtime.character.clientConfig?.discord as DiscordModerationConfig | undefined;
        return (
            discordConfig?.duplicateMessageThreshold ||
            2
        );
    }

    private _normalizeModerationText(text: string): string {
        return text
            .toLowerCase()
            .replace(/https?:\/\/\S+/g, "<url>")
            .replace(/discord\.gg\/\S+/g, "<invite>")
            .replace(/discordapp\.com\/invite\/\S+/g, "<invite>")
            .replace(/<@!?\d+>/g, "<mention>")
            .replace(/<@&\d+>/g, "<role>")
            .replace(/[^a-z0-9<>\s]/g, " ")
            .replace(/\s+/g, " ")
            .trim();
    }

    private _rememberModerationMessage(
        message: DiscordMessage,
        moderationText: string
    ): void {
        if (!message.inGuild()) {
            return;
        }

        const normalizedText = this._normalizeModerationText(moderationText);
        if (!normalizedText) {
            return;
        }

        const userId = message.author.id;
        const now = Date.now();
        const windowMs = this._getDuplicateMessageWindowMs();
        const existing = this.recentModerationMessages.get(userId) || [];
        const recentMessages = existing.filter(
            (entry) => now - entry.timestamp <= windowMs
        );

        recentMessages.push({
            channelId: message.channelId,
            normalizedText,
            timestamp: now,
        });

        this.recentModerationMessages.set(userId, recentMessages);
    }

    private _getCrossChannelDuplicateSignal(
        message: DiscordMessage,
        moderationText: string
    ): ModerationSignal | null {
        if (!message.inGuild()) {
            return null;
        }

        if (
            (
                this.runtime.character.clientConfig?.discord as
                | DiscordModerationConfig
                | undefined
            )?.crossChannelDuplicateDetection === false
        ) {
            return null;
        }

        const normalizedText = this._normalizeModerationText(moderationText);
        if (!normalizedText || normalizedText.length < 80) {
            return null;
        }

        const userId = message.author.id;
        const now = Date.now();
        const windowMs = this._getDuplicateMessageWindowMs();
        const threshold = this._getDuplicateMessageThreshold();
        const existing = this.recentModerationMessages.get(userId) || [];
        const recentMessages = existing.filter(
            (entry) => now - entry.timestamp <= windowMs
        );

        if (recentMessages.length === 0) {
            return null;
        }

        const duplicateChannels = new Set<string>();
        for (const entry of recentMessages) {
            if (entry.channelId === message.channelId) {
                continue;
            }

            const similarity = cosineSimilarity(
                normalizedText,
                entry.normalizedText
            );
            if (
                entry.normalizedText === normalizedText ||
                similarity >= 0.96
            ) {
                duplicateChannels.add(entry.channelId);
            }
        }

        if (duplicateChannels.size + 1 < threshold) {
            return null;
        }

        return {
            shouldDelete: true,
            shouldInspectWithLlm: false,
            reason: "cross-channel duplicate spam",
        };
    }

    private _getModerationText(message: DiscordMessage): string {
        const attachmentText = Array.from(message.attachments.values())
            .map((attachment) =>
                [
                    attachment.name,
                    attachment.description,
                    attachment.contentType,
                    attachment.url,
                ]
                    .filter(Boolean)
                    .join(" ")
            )
            .join("\n");

        return [message.content, attachmentText].filter(Boolean).join("\n").trim();
    }

    private _countKeywordMatches(text: string, keywords: string[]): number {
        return keywords.filter((keyword) => text.includes(keyword)).length;
    }

    private _hasRepeatedLineSpam(text: string): boolean {
        const lines = text
            .split("\n")
            .map((line) => line.trim())
            .filter((line) => line.length >= 12);
        const lineCounts = new Map<string, number>();

        for (const line of lines) {
            const nextCount = (lineCounts.get(line) || 0) + 1;
            lineCounts.set(line, nextCount);
            if (nextCount >= 3) {
                return true;
            }
        }

        return false;
    }

    private _hasRepeatedTokenSpam(text: string): boolean {
        const tokenCounts = new Map<string, number>();
        const tokens = text
            .split(/\s+/)
            .map((token) => token.replace(/[^a-z0-9]/g, ""))
            .filter((token) => token.length >= 5 && !token.startsWith("http"));

        for (const token of tokens) {
            const nextCount = (tokenCounts.get(token) || 0) + 1;
            tokenCounts.set(token, nextCount);
            if (nextCount >= 6) {
                return true;
            }
        }

        return false;
    }

    private _getModerationSignal(
        message: DiscordMessage,
        moderationText: string
    ): ModerationSignal {
        const normalizedText = moderationText.toLowerCase();
        const urlCount = (
            normalizedText.match(/https?:\/\/|discord\.gg\/|discordapp\.com\/invite\//g) ||
            []
        ).length;
        const mentionCount =
            message.mentions.users.size +
            message.mentions.roles.size +
            (normalizedText.includes("@everyone") ? 5 : 0) +
            (normalizedText.includes("@here") ? 3 : 0);
        const baitMatches = this._countKeywordMatches(
            normalizedText,
            DISCORD_SCAM_BAIT_PATTERNS
        );
        const promotionMatches = this._countKeywordMatches(
            normalizedText,
            DISCORD_PROMOTION_PATTERNS
        );
        const urgencyMatches = this._countKeywordMatches(
            normalizedText,
            DISCORD_URGENCY_PATTERNS
        );
        const credentialMatches = this._countKeywordMatches(
            normalizedText,
            DISCORD_CREDENTIAL_PATTERNS
        );
        const supportTicketMatches = this._countKeywordMatches(
            normalizedText,
            DISCORD_SUPPORT_TICKET_PATTERNS
        );
        const jobOfferMatches = this._countKeywordMatches(
            normalizedText,
            DISCORD_JOB_OFFER_PATTERNS
        );
        const skillMatches = this._countKeywordMatches(
            normalizedText,
            DISCORD_SERVICE_SKILL_PATTERNS
        );
        const hasRepeatedLines = this._hasRepeatedLineSpam(normalizedText);
        const hasRepeatedTokens = this._hasRepeatedTokenSpam(normalizedText);
        const hasDirectContactCallToAction =
            normalizedText.includes(" dm ") ||
            normalizedText.startsWith("dm ") ||
            normalizedText.includes("direct message") ||
            normalizedText.includes("reach out") ||
            normalizedText.includes("contact me");

        if (urlCount > 0 && baitMatches > 0) {
            return {
                shouldDelete: true,
                shouldInspectWithLlm: false,
                reason: "scam bait with external link",
            };
        }

        if (
            urlCount > 0 &&
            credentialMatches > 0 &&
            promotionMatches + urgencyMatches > 0
        ) {
            return {
                shouldDelete: true,
                shouldInspectWithLlm: false,
                reason: "credential phishing pattern",
            };
        }

        if (
            supportTicketMatches > 0 &&
            urlCount > 0 &&
            (urgencyMatches > 0 || baitMatches > 0 || hasDirectContactCallToAction)
        ) {
            return {
                shouldDelete: true,
                shouldInspectWithLlm: false,
                reason: "support ticket scam",
            };
        }

        if (hasRepeatedLines) {
            return {
                shouldDelete: true,
                shouldInspectWithLlm: false,
                reason: "repeated spam text",
            };
        }

        if (hasRepeatedTokens && (urlCount > 0 || mentionCount >= 4)) {
            return {
                shouldDelete: true,
                shouldInspectWithLlm: false,
                reason: "repetitive spam pattern",
            };
        }

        if (mentionCount >= 6 && (urlCount > 0 || promotionMatches > 0)) {
            return {
                shouldDelete: true,
                shouldInspectWithLlm: false,
                reason: "mass mention spam",
            };
        }

        if (urlCount >= 3 && (promotionMatches > 0 || hasRepeatedTokens)) {
            return {
                shouldDelete: true,
                shouldInspectWithLlm: false,
                reason: "multi-link promotional spam",
            };
        }

        if (
            jobOfferMatches >= 2 &&
            (skillMatches >= 2 || hasDirectContactCallToAction) &&
            normalizedText.length >= 180
        ) {
            return {
                shouldDelete: true,
                shouldInspectWithLlm: false,
                reason: "unsolicited job or service offer",
            };
        }

        if (
            urlCount > 0 &&
            (baitMatches + promotionMatches + urgencyMatches >= 3 ||
                (credentialMatches > 0 && promotionMatches > 0))
        ) {
            return {
                shouldDelete: false,
                shouldInspectWithLlm: true,
                reason: "suspicious scam or spam language",
            };
        }

        if (
            supportTicketMatches > 0 &&
            (urlCount > 0 || hasDirectContactCallToAction || urgencyMatches > 0)
        ) {
            return {
                shouldDelete: false,
                shouldInspectWithLlm: true,
                reason: "possible support ticket scam",
            };
        }

        if (
            jobOfferMatches > 0 &&
            (skillMatches >= 2 || hasDirectContactCallToAction || normalizedText.length >= 250)
        ) {
            return {
                shouldDelete: false,
                shouldInspectWithLlm: true,
                reason: "possible unsolicited job or service offer",
            };
        }

        if (mentionCount >= 4 && (promotionMatches > 0 || urlCount > 0)) {
            return {
                shouldDelete: false,
                shouldInspectWithLlm: true,
                reason: "possible mention spam",
            };
        }

        return {
            shouldDelete: false,
            shouldInspectWithLlm: false,
        };
    }

    private async _confirmModerationWithLlm(
        moderationText: string
    ): Promise<boolean> {
        const prompt = `You are moderating a Discord community.
Return YES only if the post below is clearly scam, spam, phishing, malicious link bait, fake giveaway, credential theft, wallet-drain bait, impersonation bait, support ticket scam, job offer spam, or unsolicited mass promotion / service promotion.
Return NO for normal discussion, legitimate support, normal announcements, ordinary link sharing, or explicitly allowed recruiting/job posts.
Be conservative.
Respond with YES or NO only.

Post:
<post>
${moderationText.slice(0, 3000)}
</post>`;

        for (let attempt = 0; attempt < 2; attempt++) {
            try {
                const response = await generateText({
                    runtime: this.runtime,
                    context: prompt,
                    modelClass: ModelClass.SMALL,
                });
                const parsed = parseBooleanFromText(response.trim());
                if (parsed !== null) {
                    return parsed;
                }
            } catch (error) {
                elizaLogger.warn("[Discord Moderation] LLM moderation check failed", error);
            }
        }

        return false;
    }

    private _getModerationNotice(reason: string): string {
        if (reason === "credential phishing pattern") {
            return "I removed a message because it looked like phishing or an attempt to collect sensitive credentials.";
        }

        if (reason === "cross-channel duplicate spam") {
            return "I removed a message because the same content was posted repeatedly across multiple channels.";
        }

        if (reason === "support ticket scam" || reason === "possible support ticket scam") {
            return "I removed a message because it looked like a fake support or ticket-related scam attempt.";
        }

        if (reason === "scam bait with external link") {
            return "I removed a message because it looked like a scam or malicious link bait post.";
        }

        if (reason === "mass mention spam") {
            return "I removed a message because it looked like mass-mention spam or unsolicited promotion.";
        }

        if (reason === "repeated spam text" || reason === "repetitive spam pattern") {
            return "I removed a message because it looked like repetitive spam.";
        }

        if (reason === "multi-link promotional spam") {
            return "I removed a message because it looked like multi-link promotional spam.";
        }

        if (
            reason === "unsolicited job or service offer" ||
            reason === "possible unsolicited job or service offer"
        ) {
            return "I removed a message because it looked like an unsolicited job or service promotion post.";
        }

        return "I removed a message because it appeared to be scam or spam content.";
    }

    private _isModerationExempt(message: DiscordMessage): boolean {
        if (!message.inGuild()) {
            return true;
        }

        const exemptRoleIds =
            this.runtime.character.clientConfig?.discord?.moderationExemptRoleIds ||
            [];
        const member = message.member;

        if (!member) {
            return false;
        }

        if (
            exemptRoleIds.length > 0 &&
            member.roles.cache.some((role) => exemptRoleIds.includes(role.id))
        ) {
            return true;
        }

        return member.permissions.has(PermissionsBitField.Flags.Administrator);
    }

    private _canDeleteMessage(message: DiscordMessage): boolean {
        if (!message.inGuild() || !message.deletable) {
            return false;
        }

        const me = message.guild?.members.me;
        if (!me) {
            return false;
        }

        const permissions = message.channel.permissionsFor(me);
        return Boolean(
            permissions?.has(PermissionsBitField.Flags.ManageMessages)
        );
    }

    private async _handleScamOrSpam(message: DiscordMessage): Promise<boolean> {
        const discordConfig =
            this.runtime.character.clientConfig?.discord as DiscordModerationConfig | undefined;
        if (discordConfig?.shouldDeleteScamOrSpam === false) {
            elizaLogger.debug("[Discord Moderation] Moderation disabled in config");
            return false;
        }

        if (this._isModerationExempt(message)) {
            elizaLogger.debug("[Discord Moderation] Message exempt from moderation");
            return false;
        }

        const moderationText = this._getModerationText(message);
        if (!moderationText) {
            elizaLogger.debug("[Discord Moderation] No moderation text found");
            return false;
        }

        elizaLogger.debug(`[Discord Moderation] Analyzing message ${message.id} from ${message.author.username}: "${moderationText.slice(0, 200)}..."`);

        let signal = this._getModerationSignal(message, moderationText);
        const duplicateSignal = this._getCrossChannelDuplicateSignal(
            message,
            moderationText
        );
        this._rememberModerationMessage(message, moderationText);

        if (!signal.shouldDelete && duplicateSignal) {
            signal = duplicateSignal;
        }

        elizaLogger.debug(`[Discord Moderation] Signal: shouldDelete=${signal.shouldDelete}, shouldInspect=${signal.shouldInspectWithLlm}, reason=${signal.reason || "none"}`);

        if (!signal.shouldDelete && !signal.shouldInspectWithLlm) {
            return false;
        }

        let shouldDelete = signal.shouldDelete;
        if (!shouldDelete && discordConfig?.shouldUseLlmModeration !== false) {
            shouldDelete = await this._confirmModerationWithLlm(moderationText);
        }

        if (!shouldDelete) {
            return false;
        }

        const reason = signal.reason || "suspicious scam or spam content";

        if (!this._canDeleteMessage(message)) {
            elizaLogger.warn(
                `[Discord Moderation] Flagged message ${message.id} in ${message.channelId} but could not delete it: ${reason}`
            );
            return true;
        }

        try {
            await message.delete();
            elizaLogger.warn(
                `[Discord Moderation] Deleted message ${message.id} from ${message.author.username} in ${message.channelId}: ${reason}`
            );

            const moderationNotice = this._getModerationNotice(reason);
            const canSendResult = canSendMessage(message.channel);
            if (canSendResult.canSend) {
                await (message.channel as TextChannel).send({
                    content: moderationNotice,
                });
            } else {
                elizaLogger.warn(
                    `[Discord Moderation] Deleted message ${message.id} but could not post moderation notice in ${message.channelId}`,
                    canSendResult
                );
            }
        } catch (error) {
            elizaLogger.error(
                `[Discord Moderation] Failed to delete message ${message.id}`,
                error
            );
        }

        return true;
    }

    async handleMessage(message: DiscordMessage) {
        elizaLogger.debug(`[Discord Message] Received message ${message.id} from ${message.author.username} in channel ${message.channelId}`);

        if (this.runtime.character.clientConfig?.discord?.allowedChannelIds &&
            !this.runtime.character.clientConfig.discord.allowedChannelIds.includes(message.channelId)) {
            elizaLogger.debug(`[Discord Message] Channel ${message.channelId} not in allowedChannelIds, skipping`);
            return;
        }

        // Update last activity time for the channel
        this.lastChannelActivity[message.channelId] = Date.now();

        if (
            message.interaction ||
            message.author.id ===
            this.client.user?.id /* || message.author?.bot*/
        ) {
            elizaLogger.debug(`[Discord Message] Skipping own message or interaction`);
            return;
        }

        if (
            this.runtime.character.clientConfig?.discord
                ?.shouldIgnoreBotMessages &&
            message.author?.bot
        ) {
            elizaLogger.debug(`[Discord Message] Ignoring bot message from ${message.author.username}`);
            return;
        }

        elizaLogger.debug(`[Discord Message] Passing to moderation check`);
        if (await this._handleScamOrSpam(message)) {
            return;
        }

        // Check for mentions-only mode setting
        if (
            this.runtime.character.clientConfig?.discord
                ?.shouldRespondOnlyToMentions
        ) {
            if (!this._isMessageForMe(message)) {
                return;
            }
        }

        if (
            this.runtime.character.clientConfig?.discord
                ?.shouldIgnoreDirectMessages &&
            message.channel.type === ChannelType.DM
        ) {
            return;
        }

        const userId = message.author.id as UUID;
        const userName = message.author.username;
        const name = message.author.displayName;
        const channelId = message.channel.id;
        const isDirectlyMentioned = this._isMessageForMe(message);
        const hasInterest = this._checkInterest(message.channelId);

        // Team handling
        if (
            this.runtime.character.clientConfig?.discord?.isPartOfTeam &&
            !this.runtime.character.clientConfig?.discord
                ?.shouldRespondOnlyToMentions
        ) {
            const authorId = this._getNormalizedUserId(message.author.id);

            if (
                !this._isTeamLeader() &&
                this._isRelevantToTeamMember(message.content, channelId)
            ) {
                this.interestChannels[message.channelId] = {
                    currentHandler: this.client.user?.id,
                    lastMessageSent: Date.now(),
                    messages: [],
                };
            }

            const isTeamRequest = this._isTeamCoordinationRequest(
                message.content
            );
            const isLeader = this._isTeamLeader();

            // After team-wide responses, check if we should maintain interest
            if (hasInterest && !isDirectlyMentioned) {
                const lastSelfMemories =
                    await this.runtime.messageManager.getMemories({
                        roomId: stringToUuid(
                            channelId + "-" + this.runtime.agentId
                        ),
                        unique: false,
                        count: 5,
                    });

                const lastSelfSortedMemories = lastSelfMemories
                    ?.filter((m) => m.userId === this.runtime.agentId)
                    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));

                const isRelevant = this._isRelevantToTeamMember(
                    message.content,
                    channelId,
                    lastSelfSortedMemories?.[0]
                );

                if (!isRelevant) {
                    // Clearing interest - conversation not relevant to team member
                    delete this.interestChannels[message.channelId];
                    return;
                }
            }

            if (isTeamRequest) {
                if (isLeader) {
                    this.interestChannels[message.channelId] = {
                        currentHandler: this.client.user?.id,
                        lastMessageSent: Date.now(),
                        messages: [],
                    };
                } else {
                    // Set temporary interest for this response
                    this.interestChannels[message.channelId] = {
                        currentHandler: this.client.user?.id,
                        lastMessageSent: Date.now(),
                        messages: [],
                    };

                    // Clear interest after this cycle unless directly mentioned
                    if (!isDirectlyMentioned) {
                        // Use existing message cycle to clear interest
                        this.interestChannels[
                            message.channelId
                        ].lastMessageSent = 0;
                    }
                }
            }

            // Check for other team member mentions
            const otherTeamMembers =
                this.runtime.character.clientConfig.discord.teamAgentIds.filter(
                    (id) => id !== this.client.user?.id
                );
            const mentionedTeamMember = otherTeamMembers.find((id) =>
                message.content.includes(`<@${id}>`)
            );

            // If another team member is mentioned, clear our interest
            if (mentionedTeamMember) {
                if (
                    hasInterest ||
                    this.interestChannels[message.channelId]?.currentHandler ===
                    this.client.user?.id
                ) {
                    delete this.interestChannels[message.channelId];

                    // Only return if we're not the mentioned member
                    if (!isDirectlyMentioned) {
                        return;
                    }
                }
            }

            // Set/maintain interest only if we're mentioned or already have interest
            if (isDirectlyMentioned) {
                this.interestChannels[message.channelId] = {
                    currentHandler: this.client.user?.id,
                    lastMessageSent: Date.now(),
                    messages: [],
                };
            } else if (!isTeamRequest && !hasInterest) {
                return;
            }

            // Bot-specific checks
            if (message.author.bot) {
                if (this._isTeamMember(authorId) && !isDirectlyMentioned) {
                    return;
                } else if (
                    this.runtime.character.clientConfig.discord
                        .shouldIgnoreBotMessages
                ) {
                    return;
                }
            }
        }

        try {
            const { processedContent, attachments } =
                await this.processMessageMedia(message);

            const audioAttachments = message.attachments.filter((attachment) =>
                attachment.contentType?.startsWith("audio/")
            );
            if (audioAttachments.size > 0) {
                const processedAudioAttachments =
                    await this.attachmentManager.processAttachments(
                        audioAttachments
                    );
                attachments.push(...processedAudioAttachments);
            }

            const roomId = stringToUuid(channelId + "-" + this.runtime.agentId);
            const userIdUUID = stringToUuid(userId);

            await this.runtime.ensureConnection(
                userIdUUID,
                roomId,
                userName,
                name,
                "discord"
            );

            const messageId = stringToUuid(
                message.id + "-" + this.runtime.agentId
            );

            let shouldIgnore = false;
            let shouldRespond = true;

            const content: Content = {
                text: processedContent,
                attachments: attachments,
                source: "discord",
                url: message.url,
                inReplyTo: message.reference?.messageId
                    ? stringToUuid(
                        message.reference.messageId +
                        "-" +
                        this.runtime.agentId
                    )
                    : undefined,
            };

            const userMessage = {
                content,
                userId: userIdUUID,
                agentId: this.runtime.agentId,
                roomId,
            };

            let messageEmbedding: number[];
            try {
                console.log(`[Embedding Debug] Processing incoming Discord message with text length: ${content.text?.length || 0} chars`);

                if (content.text && content.text.trim()) {
                    console.log(`[Embedding Debug] Starting thought summary generation for incoming Discord message...`);
                    const thoughtSummary = await this.generateThoughtSummary(content.text);
                    console.log(`[Thought Summary] Incoming Discord message: "${thoughtSummary}"`);

                    // Generate embedding from thought summary
                    console.log(`[Embedding Debug] Generating embedding from thought summary (${thoughtSummary.length} chars)...`);
                    const startTime = Date.now();
                    messageEmbedding = await embed(this.runtime, thoughtSummary);
                    const endTime = Date.now();

                    console.log(`[Embedding Debug] Generated incoming Discord message embedding in ${endTime - startTime}ms with ${messageEmbedding.length} dimensions`);
                    console.log(`[Embedding Debug] First 5 dimensions: [${messageEmbedding.slice(0, 5).map(v => v.toFixed(6)).join(', ')}...]`);
                } else {
                    console.log(`[Embedding Debug] Incoming Discord message has no text content, using zero vector`);
                    messageEmbedding = getEmbeddingZeroVector();
                }
            } catch (error) {
                console.log(`[Embedding Debug] Error generating embedding for incoming Discord message: ${error.message}, using zero vector fallback`);
                elizaLogger.error(`Failed to generate embedding for incoming Discord message: ${error.message}`);
                messageEmbedding = getEmbeddingZeroVector();
            }

            const memory: Memory = {
                id: stringToUuid(`${message.id}-${userIdUUID}`),
                agentId: this.runtime.agentId,
                userId: userIdUUID,
                roomId,
                content,
                createdAt: message.createdTimestamp,
                embedding: messageEmbedding,
            };

            if (content.text) {
                await this.runtime.messageManager.createMemory(memory);

                // Passively collect durable facts about the user (fire and forget)
                this.extractAndStoreUserFacts(
                    userIdUUID,
                    userName,
                    content.text,
                    async (emoji) => {
                        await message.react(emoji);
                    },
                ).catch((error) =>
                    elizaLogger.warn(
                        `User fact extraction failed: ${error.message}`,
                    ),
                );

                if (this.interestChannels[message.channelId]) {
                    // Add new message
                    this.interestChannels[message.channelId].messages.push({
                        userId: userIdUUID,
                        userName: userName,
                        content: content,
                    });

                    // Trim to keep only recent messages
                    if (
                        this.interestChannels[message.channelId].messages
                            .length > MESSAGE_CONSTANTS.MAX_MESSAGES
                    ) {
                        this.interestChannels[message.channelId].messages =
                            this.interestChannels[
                                message.channelId
                            ].messages.slice(-MESSAGE_CONSTANTS.MAX_MESSAGES);
                    }
                }
            }

            let state = await this.runtime.composeState(userMessage, {
                discordClient: this.client,
                discordMessage: message,
                agentName:
                    this.runtime.character.name ||
                    this.client.user?.displayName,
            });

            const validatedCygnxActions = [];
            for (const action of this.runtime.actions.filter((candidate) =>
                CYGNX_FORCED_ACTIONS.includes(candidate.name)
            )) {
                try {
                    if (await action.validate(this.runtime, memory, state)) {
                        validatedCygnxActions.push(action);
                    }
                } catch (error) {
                    elizaLogger.error(
                        `CYGNX action validation failed for ${action.name}:`,
                        error
                    );
                }
            }
            state.actionsData = [
                ...(state.actionsData || []),
                ...validatedCygnxActions,
            ];

            // Execute validated CYGNX actions directly. The LLM response chain
            // can silently drop actions (empty/IGNORE responses), so execution
            // must not depend on it.
            for (const action of validatedCygnxActions) {
                try {
                    await action.handler(
                        this.runtime,
                        memory,
                        state,
                        undefined,
                        async (content) => {
                            if (!content?.text) return [];
                            try {
                                await message.channel.sendTyping();
                            } catch {}
                            await new Promise((resolve) =>
                                setTimeout(resolve, 3000),
                            );
                            const sent = await message.channel.send(
                                content.text,
                            );
                            if (content.action === "CYGNX_REWARD") {
                                setTimeout(() => {
                                    sent.delete().catch((error) =>
                                        elizaLogger.warn(
                                            `Failed to auto-delete CYGNX reward message: ${error.message}`,
                                        ),
                                    );
                                }, 5 * 60 * 1000);
                            }
                            return [];
                        },
                    );
                } catch (error) {
                    elizaLogger.error(
                        `CYGNX direct execution failed for ${action.name}:`,
                        error,
                    );
                }
            }

            const canSendResult = canSendMessage(message.channel);
            if (!canSendResult.canSend) {
                return elizaLogger.warn(
                    `Cannot send message to channel ${message.channel}`,
                    canSendResult
                );
            }

            if (!shouldIgnore) {
                shouldIgnore = await this._shouldIgnore(message);
            }

            if (shouldIgnore) {
                return;
            }

            const agentUserState =
                await this.runtime.databaseAdapter.getParticipantUserState(
                    roomId,
                    this.runtime.agentId
                );

            if (
                agentUserState === "MUTED" &&
                !message.mentions.has(this.client.user.id) &&
                !hasInterest &&
                validatedCygnxActions.length === 0
            ) {
                console.log("Ignoring muted room");
                // Ignore muted rooms unless explicitly mentioned
                return;
            }

            if (agentUserState === "FOLLOWED") {
                shouldRespond = true; // Always respond in followed rooms
            } else if (
                (!shouldRespond && hasInterest) ||
                (shouldRespond && !hasInterest)
            ) {
                shouldRespond = await this._shouldRespond(message, state);
            }

            if (validatedCygnxActions.length > 0) {
                elizaLogger.info("CYGNX registration or reward action detected");
                shouldRespond = true;
            }

            // Get user analysis context
            const currentUser = message.author.username || message.author.globalName || message.author.id;
            const userContext = await this._getUserContext(currentUser);

            // Retrieve RAG knowledge for this message, if available
            const messageTextForRag = message.content || "";
            const { knowledge: ragKnowledge, ragResults } = await this._getKnowledgeForMessage(messageTextForRag, state, currentUser);

            if (shouldRespond) {
                const context = composeContext({
                    state: {
                        ...state,
                        knowledge: ragKnowledge, // Add RAG knowledge to state
                        userContext: userContext, // Add user context to state
                    },
                    template:
                        this.runtime.character.templates
                            ?.discordMessageHandlerTemplate ||
                        discordMessageHandlerTemplate,
                });

                // simulate discord typing while generating a response
                const stopTyping = this.simulateTyping(message);

                const responseContent = await this._generateResponse(
                    memory,
                    state,
                    context
                ).finally(() => {
                    stopTyping();
                });

                responseContent.text = responseContent.text?.trim();
                responseContent.inReplyTo = stringToUuid(
                    message.id + "-" + this.runtime.agentId
                );

                if (!responseContent.text) {
                    return;
                }


                const callback: HandlerCallback = async (
                    content: Content,
                    files: any[]
                ) => {
                    try {
                        if (message.id && !content.inReplyTo) {
                            content.inReplyTo = stringToUuid(
                                message.id + "-" + this.runtime.agentId
                            );
                        }
                        const messages = await sendMessageInChunks(
                            message.channel as TextChannel,
                            content.text,
                            message.id,
                            files
                        );

                        if (content.action === "CYGNX_REWARD") {
                            const sentMessages = [...messages];
                            setTimeout(() => {
                                for (const sentMessage of sentMessages) {
                                    sentMessage.delete().catch((error) =>
                                        elizaLogger.warn(
                                            `Failed to auto-delete CYGNX reward message: ${error.message}`,
                                        ),
                                    );
                                }
                            }, 5 * 60 * 1000);
                        }

                        const memories: Memory[] = [];
                        for (const m of messages) {
                            let action = content.action;
                            // If there's only one message or it's the last message, keep the original action
                            // For multiple messages, set all but the last to 'CONTINUE'
                            if (
                                messages.length > 1 &&
                                m !== messages[messages.length - 1]
                            ) {
                                action = "CONTINUE";
                            }

                            const memory: Memory = {
                                id: stringToUuid(
                                    m.id + "-" + this.runtime.agentId
                                ),
                                userId: this.runtime.agentId,
                                agentId: this.runtime.agentId,
                                content: {
                                    ...content,
                                    action,
                                    inReplyTo: messageId,
                                    url: m.url,
                                },
                                roomId,
                                embedding: getEmbeddingZeroVector(),
                                createdAt: m.createdTimestamp,
                            };
                            memories.push(memory);
                        }
                        for (const m of memories) {
                            await this.runtime.messageManager.createMemory(m);
                        }
                        return memories;
                    } catch (error) {
                        console.error("Error sending message:", error);
                        return [];
                    }
                };

                const action = this.runtime.actions.find((a) => a.name === responseContent.action);
                const shouldSuppressInitialMessage = action?.suppressInitialMessage;

                let responseMessages = [];

                if (!shouldSuppressInitialMessage) {
                    responseMessages = await callback(responseContent);
                } else {
                    responseMessages = [
                        {
                            id: stringToUuid(messageId + "-" + this.runtime.agentId),
                            userId: this.runtime.agentId,
                            agentId: this.runtime.agentId,
                            content: responseContent,
                            roomId,
                            embedding: getEmbeddingZeroVector(),
                            createdAt: Date.now(),
                        }
                    ]
                }

                state = await this.runtime.updateRecentMessageState(state);

                await this.runtime.processActions(
                    memory,
                    responseMessages,
                    state,
                    callback
                );
            }
            await this.runtime.evaluate(memory, state, shouldRespond);
        } catch (error) {
            console.error("Error handling message:", error);
            if (message.channel.type === ChannelType.GuildVoice) {
                // For voice channels, use text-to-speech for the error message
                const errorMessage = "Sorry, I had a glitch. What was that?";

                const speechService = this.runtime.getService<ISpeechService>(
                    ServiceType.SPEECH_GENERATION
                );
                if (!speechService) {
                    throw new Error("Speech generation service not found");
                }

                const audioStream = await speechService.generate(
                    this.runtime,
                    errorMessage
                );
                await this.voiceManager.playAudioStream(userId, audioStream);
            } else {
                // For text channels, send the error message
                console.error("Error sending message:", error);
            }
        }
    }

    async cacheMessages(channel: TextChannel, count = 20) {
        const messages = await channel.messages.fetch({ limit: count });

        // TODO: This is throwing an error but seems to work?
        for (const [_, message] of messages) {
            await this.handleMessage(message);
        }
    }

    private _startAutoPostMonitoring(): void {
        // Wait for client to be ready
        if (!this.client.isReady()) {
            elizaLogger.info('[AutoPost Discord] Client not ready, waiting for ready event')
            this.client.once('ready', () => {
                elizaLogger.info('[AutoPost Discord] Client ready, starting monitoring')
                this._initializeAutoPost();
            });
        } else {
            elizaLogger.info('[AutoPost Discord] Client already ready, starting monitoring')
            this._initializeAutoPost();
        }
    }

    private _initializeAutoPost(): void {
        // Give the client a moment to fully load its cache
        setTimeout(() => {
            // Monitor with random intervals between 2-6 hours
            this.autoPostInterval = setInterval(() => {
                this._checkChannelActivity();
            }, Math.floor(Math.random() * (4 * 60 * 60 * 1000) + 2 * 60 * 60 * 1000));

            // Start monitoring announcement channels
            this._monitorAnnouncementChannels();
        }, 5000); // 5 second delay to ensure everything is loaded
    }

    private async _checkChannelActivity(): Promise<void> {
        if (!this.autoPostConfig.enabled || !this.autoPostConfig.mainChannelId) return;

        const channel = this.client.channels.cache.get(this.autoPostConfig.mainChannelId) as TextChannel;
        if (!channel) return;

        try {
            // Get last message time
            const messages = await channel.messages.fetch({ limit: 1 });
            const lastMessage = messages.first();
            const lastMessageTime = lastMessage ? lastMessage.createdTimestamp : 0;

            const now = Date.now();
            const timeSinceLastMessage = now - lastMessageTime;
            const timeSinceLastAutoPost = now - (this.autoPostConfig.lastAutoPost || 0);

            // Add some randomness to the inactivity threshold (±30 minutes)
            const randomThreshold = this.autoPostConfig.inactivityThreshold +
                (Math.random() * 1800000 - 900000);

            // Check if we should post
            if ((timeSinceLastMessage > randomThreshold) &&
                timeSinceLastAutoPost > (this.autoPostConfig.minTimeBetweenPosts || 0)) {

                try {
                    // Create memory and generate response
                    const roomId = stringToUuid(channel.id + "-" + this.runtime.agentId);

                    const memory = {
                        id: stringToUuid(`autopost-${Date.now()}`),
                        userId: this.runtime.agentId,
                        agentId: this.runtime.agentId,
                        roomId,
                        content: { text: "AUTO_POST_ENGAGEMENT", source: "discord" },
                        embedding: getEmbeddingZeroVector(),
                        createdAt: Date.now()
                    };

                    let state = await this.runtime.composeState(memory, {
                        discordClient: this.client,
                        discordMessage: null,
                        agentName: this.runtime.character.name || this.client.user?.displayName
                    });

                    // Generate response using template
                    const context = composeContext({
                        state,
                        template: this.runtime.character.templates?.discordAutoPostTemplate || discordAutoPostTemplate
                    });

                    const responseContent = await this._generateResponse(memory, state, context);
                    if (!responseContent?.text) return;

                    // Send message and update memory
                    const messages = await sendMessageInChunks(channel, responseContent.text.trim(), null, []);

                    // Create and store memories
                    const memories = messages.map(m => ({
                        id: stringToUuid(m.id + "-" + this.runtime.agentId),
                        userId: this.runtime.agentId,
                        agentId: this.runtime.agentId,
                        content: {
                            ...responseContent,
                            url: m.url,
                        },
                        roomId,
                        embedding: getEmbeddingZeroVector(),
                        createdAt: m.createdTimestamp,
                    }));

                    for (const m of memories) {
                        await this.runtime.messageManager.createMemory(m);
                    }

                    // Update state and last post time
                    this.autoPostConfig.lastAutoPost = Date.now();
                    state = await this.runtime.updateRecentMessageState(state);
                    await this.runtime.evaluate(memory, state, true);
                } catch (error) {
                    elizaLogger.warn("[AutoPost Discord] Error:", error);
                }
            } else {
                elizaLogger.warn("[AutoPost Discord] Activity within threshold. Not posting.");
            }
        } catch (error) {
            elizaLogger.warn("[AutoPost Discord] Error checking last message:", error);
        }
    }

    private async _monitorAnnouncementChannels(): Promise<void> {
        if (!this.autoPostConfig.enabled || !this.autoPostConfig.announcementChannelIds.length) {
            elizaLogger.warn('[AutoPost Discord] Auto post config disabled or no announcement channels')
            return;
        }

        for (const announcementChannelId of this.autoPostConfig.announcementChannelIds) {
            const channel = this.client.channels.cache.get(announcementChannelId);

            if (channel) {
                // Check if it's either a text channel or announcement channel
                // ChannelType.GuildAnnouncement is 5
                // ChannelType.GuildText is 0
                if (channel instanceof TextChannel || channel.type === ChannelType.GuildAnnouncement) {
                    const newsChannel = channel as TextChannel;
                    try {
                        newsChannel.createMessageCollector().on('collect', async (message: DiscordMessage) => {
                            if (message.author.bot || Date.now() - message.createdTimestamp > 300000) return;

                            const mainChannel = this.client.channels.cache.get(this.autoPostConfig.mainChannelId) as TextChannel;
                            if (!mainChannel) return;

                            try {
                                // Create memory and generate response
                                const roomId = stringToUuid(mainChannel.id + "-" + this.runtime.agentId);
                                const memory = {
                                    id: stringToUuid(`announcement-${Date.now()}`),
                                    userId: this.runtime.agentId,
                                    agentId: this.runtime.agentId,
                                    roomId,
                                    content: {
                                        text: message.content,
                                        source: "discord",
                                        metadata: { announcementUrl: message.url }
                                    },
                                    embedding: getEmbeddingZeroVector(),
                                    createdAt: Date.now()
                                };

                                let state = await this.runtime.composeState(memory, {
                                    discordClient: this.client,
                                    discordMessage: message,
                                    announcementContent: message?.content,
                                    announcementChannelId: channel.id,
                                    agentName: this.runtime.character.name || this.client.user?.displayName
                                });

                                // Generate response using template
                                const context = composeContext({
                                    state,
                                    template: this.runtime.character.templates?.discordAnnouncementHypeTemplate || discordAnnouncementHypeTemplate

                                });

                                const responseContent = await this._generateResponse(memory, state, context);
                                if (!responseContent?.text) return;

                                // Send message and update memory
                                const messages = await sendMessageInChunks(mainChannel, responseContent.text.trim(), null, []);

                                // Generate embedding for Discord response using thought summary
                                const responseMemories = [];
                                for (const m of messages) {
                                    let responseEmbedding: number[];
                                    try {
                                        console.log(`[Embedding Debug] Processing Discord response message with text length: ${responseContent.text?.length || 0} chars`);

                                        if (responseContent.text && responseContent.text.trim()) {
                                            console.log(`[Embedding Debug] Starting thought summary generation for Discord response...`);
                                            const thoughtSummary = await this.generateThoughtSummary(responseContent.text);
                                            console.log(`[Thought Summary] Discord response: "${thoughtSummary}"`);

                                            // Generate embedding from thought summary
                                            console.log(`[Embedding Debug] Generating embedding from thought summary (${thoughtSummary.length} chars)...`);
                                            const startTime = Date.now();
                                            responseEmbedding = await embed(this.runtime, thoughtSummary);
                                            const endTime = Date.now();

                                            console.log(`[Embedding Debug] Generated Discord response embedding in ${endTime - startTime}ms with ${responseEmbedding.length} dimensions`);
                                            console.log(`[Embedding Debug] First 5 dimensions: [${responseEmbedding.slice(0, 5).map(v => v.toFixed(6)).join(', ')}...]`);
                                        } else {
                                            console.log(`[Embedding Debug] Discord response has no text content, using zero vector`);
                                            responseEmbedding = getEmbeddingZeroVector();
                                        }
                                    } catch (error) {
                                        console.log(`[Embedding Debug] Error generating embedding for Discord response: ${error.message}, using zero vector fallback`);
                                        elizaLogger.error(`Failed to generate embedding for Discord response: ${error.message}`);
                                        responseEmbedding = getEmbeddingZeroVector();
                                    }

                                    const responseMemory = {
                                        id: stringToUuid(m.id + "-" + this.runtime.agentId),
                                        userId: this.runtime.agentId,
                                        agentId: this.runtime.agentId,
                                        content: {
                                            ...responseContent,
                                            url: m.url,
                                        },
                                        roomId,
                                        embedding: responseEmbedding,
                                        createdAt: m.createdTimestamp,
                                    };
                                    responseMemories.push(responseMemory);
                                }

                                for (const m of responseMemories) {
                                    await this.runtime.messageManager.createMemory(m);
                                }

                                // Update state
                                state = await this.runtime.updateRecentMessageState(state);
                                await this.runtime.evaluate(memory, state, true);
                            } catch (error) {
                                elizaLogger.warn("[AutoPost Discord] Announcement Error:", error);
                            }
                        });
                        elizaLogger.info(`[AutoPost Discord] Successfully set up collector for announcement channel: ${newsChannel.name}`);
                    } catch (error) {
                        elizaLogger.warn(`[AutoPost Discord] Error setting up announcement channel collector:`, error);
                    }
                } else {
                    elizaLogger.warn(`[AutoPost Discord] Channel ${announcementChannelId} is not a valid announcement or text channel, type:`, channel.type);
                }
            } else {
                elizaLogger.warn(`[AutoPost Discord] Could not find channel ${announcementChannelId} directly`);
            }
        }
    }

    private _isMessageForMe(message: DiscordMessage): boolean {
        const isMentioned = message.mentions.users?.has(
            this.client.user?.id as string
        );
        const guild = message.guild;
        const member = guild?.members.cache.get(this.client.user?.id as string);
        const nickname = member?.nickname;

        // Don't consider role mentions as direct mentions
        const hasRoleMentionOnly =
            message.mentions.roles.size > 0 && !isMentioned;

        // If it's only a role mention and we're in team mode, let team logic handle it
        if (
            hasRoleMentionOnly &&
            this.runtime.character.clientConfig?.discord?.isPartOfTeam
        ) {
            return false;
        }

        const hasBotName =
            /\bbud\b/i.test(message.content) ||
            /\bbot spencer\b/i.test(message.content) ||
            /\bbud spencer\b/i.test(message.content);
        const isReplyToBot =
            message.mentions.repliedUser?.id === this.client.user?.id;

        return (
            isMentioned ||
            isReplyToBot ||
            (!this.runtime.character.clientConfig?.discord
                ?.shouldRespondOnlyToMentions &&
                (hasBotName ||
                    message.content
                        .toLowerCase()
                        .includes(
                            this.client.user?.username.toLowerCase() as string
                        ) ||
                    message.content
                        .toLowerCase()
                        .includes(
                            this.client.user?.tag.toLowerCase() as string
                        ) ||
                    (nickname &&
                        message.content
                            .toLowerCase()
                            .includes(nickname.toLowerCase()))))
        );
    }

    async processMessageMedia(
        message: DiscordMessage
    ): Promise<{ processedContent: string; attachments: Media[] }> {
        let processedContent = message.content;

        // Normalize user mentions (<@id> / <@!id>) to readable @username text
        for (const [mentionId, mentionedUser] of message.mentions.users) {
            processedContent = processedContent.replace(
                new RegExp(`<@!?${mentionId}>`, "g"),
                `@${mentionedUser.username}`
            );
        }

        let attachments: Media[] = [];

        // Process code blocks in the message content
        const codeBlockRegex = /```([\s\S]*?)```/g;
        let match;
        while ((match = codeBlockRegex.exec(processedContent))) {
            const codeBlock = match[1];
            const lines = codeBlock.split("\n");
            const title = lines[0];
            const description = lines.slice(0, 3).join("\n");
            const attachmentId =
                `code-${Date.now()}-${Math.floor(Math.random() * 1000)}`.slice(
                    -5
                );
            attachments.push({
                id: attachmentId,
                url: "",
                title: title || "Code Block",
                source: "Code",
                description: description,
                text: codeBlock,
            });
            processedContent = processedContent.replace(
                match[0],
                `Code Block (${attachmentId})`
            );
        }

        // Process message attachments
        if (message.attachments.size > 0) {
            attachments = await this.attachmentManager.processAttachments(
                message.attachments
            );
        }

        // TODO: Move to attachments manager
        const urlRegex = /(https?:\/\/[^\s]+)/g;
        const urls = processedContent.match(urlRegex) || [];

        for (const url of urls) {
            try {
                if (
                    this.runtime
                        .getService<IVideoService>(ServiceType.VIDEO)
                        ?.isVideoUrl(url)
                ) {
                    const videoService = this.runtime.getService<IVideoService>(
                        ServiceType.VIDEO
                    );
                    if (!videoService) {
                        continue;
                    }
                    const videoInfo = await videoService.processVideo(
                        url,
                        this.runtime
                    );

                    attachments.push({
                        id: `youtube-${Date.now()}`,
                        url: url,
                        title: videoInfo.title,
                        source: "YouTube",
                        description: videoInfo.description,
                        text: videoInfo.text,
                    });
                } else {
                    const browserService = this.runtime.getService<IBrowserService>(
                        ServiceType.BROWSER
                    );
                    if (!browserService) {
                        continue;
                    }

                    const { title, description: summary } =
                        await browserService.getPageContent(url, this.runtime);

                    attachments.push({
                        id: `webpage-${Date.now()}`,
                        url: url,
                        title: title || "Web Page",
                        source: "Web",
                        description: summary,
                        text: summary,
                    });
                }
            } catch (error) {
                elizaLogger.warn(
                    `Skipping link attachment for ${url}: ${error.message}`,
                );
            }
        }

        return { processedContent, attachments };
    }

    private _getNormalizedUserId(id: string): string {
        return id.toString().replace(/[^0-9]/g, "");
    }

    private _isTeamMember(userId: string): boolean {
        const teamConfig = this.runtime.character.clientConfig?.discord;
        if (!teamConfig?.isPartOfTeam || !teamConfig.teamAgentIds) return false;

        const normalizedUserId = this._getNormalizedUserId(userId);

        const isTeamMember = teamConfig.teamAgentIds.some(
            (teamId) => this._getNormalizedUserId(teamId) === normalizedUserId
        );

        return isTeamMember;
    }

    private _isTeamLeader(): boolean {
        return (
            this.client.user?.id ===
            this.runtime.character.clientConfig?.discord?.teamLeaderId
        );
    }

    private _isTeamCoordinationRequest(content: string): boolean {
        const contentLower = content.toLowerCase();
        return TEAM_COORDINATION.KEYWORDS?.some((keyword) =>
            contentLower.includes(keyword.toLowerCase())
        );
    }

    private _isRelevantToTeamMember(
        content: string,
        channelId: string,
        lastAgentMemory: Memory | null = null
    ): boolean {
        const teamConfig = this.runtime.character.clientConfig?.discord;

        if (this._isTeamLeader() && lastAgentMemory?.content.text) {
            const timeSinceLastMessage = Date.now() - lastAgentMemory.createdAt;
            if (timeSinceLastMessage > MESSAGE_CONSTANTS.INTEREST_DECAY_TIME) {
                return false; // Memory too old, not relevant
            }

            const similarity = cosineSimilarity(
                content.toLowerCase(),
                lastAgentMemory.content.text.toLowerCase()
            );

            return (
                similarity >=
                MESSAGE_CONSTANTS.DEFAULT_SIMILARITY_THRESHOLD_FOLLOW_UPS
            );
        }

        // If no keywords defined, only leader maintains conversation
        if (!teamConfig?.teamMemberInterestKeywords) {
            return false;
        }

        return teamConfig.teamMemberInterestKeywords.some((keyword) =>
            content.toLowerCase().includes(keyword.toLowerCase())
        );
    }

    private async _analyzeContextSimilarity(
        currentMessage: string,
        previousContext?: MessageContext,
        agentLastMessage?: string
    ): Promise<number> {
        if (!previousContext) return 1; // No previous context to compare against

        // If more than 5 minutes have passed, reduce similarity weight
        const timeDiff = Date.now() - previousContext.timestamp;
        const timeWeight = Math.max(0, 1 - timeDiff / (5 * 60 * 1000)); // 5 minutes threshold

        // Calculate content similarity
        const similarity = cosineSimilarity(
            currentMessage.toLowerCase(),
            previousContext.content.toLowerCase(),
            agentLastMessage?.toLowerCase()
        );

        // Weight the similarity by time factor
        const weightedSimilarity = similarity * timeWeight;

        return weightedSimilarity;
    }

    private async _shouldRespondBasedOnContext(
        message: DiscordMessage,
        channelState: InterestChannels[string]
    ): Promise<boolean> {
        // Always respond if directly mentioned
        if (this._isMessageForMe(message)) return true;

        // If we're not the current handler, don't respond
        if (channelState?.currentHandler !== this.client.user?.id) return false;

        // Check if we have messages to compare
        if (!channelState.messages?.length) return false;

        // Get last user message (not from the bot)
        const lastUserMessage = [...channelState.messages].reverse().find(
            (m, index) =>
                index > 0 && // Skip first message (current)
                m.userId !== this.runtime.agentId
        );

        if (!lastUserMessage) return false;

        const lastSelfMemories = await this.runtime.messageManager.getMemories({
            roomId: stringToUuid(
                message.channel.id + "-" + this.runtime.agentId
            ),
            unique: false,
            count: 5,
        });

        const lastSelfSortedMemories = lastSelfMemories
            ?.filter((m) => m.userId === this.runtime.agentId)
            .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));

        // Calculate context similarity
        const contextSimilarity = await this._analyzeContextSimilarity(
            message.content,
            {
                content: lastUserMessage.content.text || "",
                timestamp: Date.now(),
            },
            lastSelfSortedMemories?.[0]?.content?.text
        );

        const similarityThreshold =
            this.runtime.character.clientConfig?.discord
                ?.messageSimilarityThreshold ||
            channelState.contextSimilarityThreshold ||
            MESSAGE_CONSTANTS.DEFAULT_SIMILARITY_THRESHOLD;

        return contextSimilarity >= similarityThreshold;
    }

    private _checkInterest(channelId: string): boolean {
        const channelState = this.interestChannels[channelId];
        if (!channelState) return false;

        const lastMessage =
            channelState.messages[channelState.messages.length - 1];
        // If it's been more than 5 minutes since last message, reduce interest
        const timeSinceLastMessage = Date.now() - channelState.lastMessageSent;

        if (timeSinceLastMessage > MESSAGE_CONSTANTS.INTEREST_DECAY_TIME) {
            delete this.interestChannels[channelId];
            return false;
        } else if (
            timeSinceLastMessage > MESSAGE_CONSTANTS.PARTIAL_INTEREST_DECAY
        ) {
            // Require stronger relevance for continued interest
            return this._isRelevantToTeamMember(
                lastMessage.content.text || "",
                channelId
            );
        }

        // If team leader and messages exist, check for topic changes and team member responses
        if (this._isTeamLeader() && channelState.messages.length > 0) {
            // If leader's keywords don't match and another team member has responded, drop interest
            if (
                !this._isRelevantToTeamMember(
                    lastMessage.content.text || "",
                    channelId
                )
            ) {
                const recentTeamResponses = channelState.messages
                    .slice(-3)
                    .some(
                        (m) =>
                            m.userId !== this.client.user?.id &&
                            this._isTeamMember(m.userId)
                    );

                if (recentTeamResponses) {
                    delete this.interestChannels[channelId];
                    return false;
                }
            }
        }

        // Check if conversation has shifted to a new topic
        if (channelState.messages.length > 0) {
            const recentMessages = channelState.messages.slice(
                -MESSAGE_CONSTANTS.RECENT_MESSAGE_COUNT
            );
            const differentUsers = new Set(recentMessages.map((m) => m.userId))
                .size;

            // If multiple users are talking and we're not involved, reduce interest
            if (
                differentUsers > 1 &&
                !recentMessages.some((m) => m.userId === this.client.user?.id)
            ) {
                delete this.interestChannels[channelId];
                return false;
            }
        }

        return true;
    }

    private async _shouldIgnore(message: DiscordMessage): Promise<boolean> {
        // if the message is from us, ignore
        if (message.author.id === this.client.user?.id) return true;

        // Honor mentions-only mode
        if (
            this.runtime.character.clientConfig?.discord
                ?.shouldRespondOnlyToMentions
        ) {
            return !this._isMessageForMe(message);
        }

        // Team-based ignore logic
        if (this.runtime.character.clientConfig?.discord?.isPartOfTeam) {
            const authorId = this._getNormalizedUserId(message.author.id);

            if (this._isTeamLeader()) {
                if (this._isTeamCoordinationRequest(message.content)) {
                    return false;
                }
                // Ignore if message is only about team member interests and not directed to leader
                if (!this._isMessageForMe(message)) {
                    const otherMemberInterests =
                        this.runtime.character.clientConfig?.discord
                            ?.teamMemberInterestKeywords || [];
                    const hasOtherInterests = otherMemberInterests.some(
                        (keyword) =>
                            message.content
                                .toLowerCase()
                                .includes(keyword.toLowerCase())
                    );
                    if (hasOtherInterests) {
                        return true;
                    }
                }
            } else if (this._isTeamCoordinationRequest(message.content)) {
                const randomDelay =
                    Math.floor(
                        Math.random() *
                        (TIMING_CONSTANTS.TEAM_MEMBER_DELAY_MAX -
                            TIMING_CONSTANTS.TEAM_MEMBER_DELAY_MIN)
                    ) + TIMING_CONSTANTS.TEAM_MEMBER_DELAY_MIN; // 1-3 second random delay
                await new Promise((resolve) =>
                    setTimeout(resolve, randomDelay)
                );
                return false;
            }

            if (this._isTeamMember(authorId)) {
                if (!this._isMessageForMe(message)) {
                    // If message contains our interests, don't ignore
                    if (
                        this._isRelevantToTeamMember(
                            message.content,
                            message.channelId
                        )
                    ) {
                        return false;
                    }
                    return true;
                }
            }

            // Check if we're in an active conversation based on context
            const channelState = this.interestChannels[message.channelId];

            if (channelState?.currentHandler) {
                // If we're the current handler, check context
                if (channelState.currentHandler === this.client.user?.id) {
                    //If it's our keywords, bypass context check
                    if (
                        this._isRelevantToTeamMember(
                            message.content,
                            message.channelId
                        )
                    ) {
                        return false;
                    }

                    const shouldRespondContext =
                        await this._shouldRespondBasedOnContext(
                            message,
                            channelState
                        );

                    // If context is different, ignore. If similar, don't ignore
                    return !shouldRespondContext;
                }

                // If another team member is handling and we're not mentioned or coordinating
                else if (
                    !this._isMessageForMe(message) &&
                    !this._isTeamCoordinationRequest(message.content)
                ) {
                    return true;
                }
            }
        }

        let messageContent = message.content.toLowerCase();

        // Replace the bot's @ping with the character name
        const botMention = `<@!?${this.client.user?.id}>`;
        messageContent = messageContent.replace(
            new RegExp(botMention, "gi"),
            this.runtime.character.name.toLowerCase()
        );

        // Replace the bot's username with the character name
        const botUsername = this.client.user?.username.toLowerCase();
        messageContent = messageContent.replace(
            new RegExp(`\\b${botUsername}\\b`, "g"),
            this.runtime.character.name.toLowerCase()
        );

        // strip all special characters
        messageContent = messageContent.replace(/[^a-zA-Z0-9\s]/g, "");

        // short responses where eliza should stop talking and disengage unless mentioned again
        if (
            messageContent.length < MESSAGE_LENGTH_THRESHOLDS.LOSE_INTEREST &&
            LOSE_INTEREST_WORDS.some((word) => messageContent.includes(word))
        ) {
            delete this.interestChannels[message.channelId];
            return true;
        }

        // If we're not interested in the channel and it's a short message, ignore it
        if (
            messageContent.length < MESSAGE_LENGTH_THRESHOLDS.SHORT_MESSAGE &&
            !this.interestChannels[message.channelId]
        ) {
            return true;
        }

        const targetedPhrases = [
            this.runtime.character.name + " stop responding",
            this.runtime.character.name + " stop talking",
            this.runtime.character.name + " shut up",
            this.runtime.character.name + " stfu",
            "stop talking" + this.runtime.character.name,
            this.runtime.character.name + " stop talking",
            "shut up " + this.runtime.character.name,
            this.runtime.character.name + " shut up",
            "stfu " + this.runtime.character.name,
            this.runtime.character.name + " stfu",
            "chill" + this.runtime.character.name,
            this.runtime.character.name + " chill",
        ];

        // lose interest if pinged and told to stop responding
        if (targetedPhrases.some((phrase) => messageContent.includes(phrase))) {
            delete this.interestChannels[message.channelId];
            return true;
        }

        // if the message is short, ignore but maintain interest
        if (
            !this.interestChannels[message.channelId] &&
            messageContent.length < MESSAGE_LENGTH_THRESHOLDS.VERY_SHORT_MESSAGE
        ) {
            return true;
        }

        if (
            message.content.length <
            MESSAGE_LENGTH_THRESHOLDS.IGNORE_RESPONSE &&
            IGNORE_RESPONSE_WORDS.some((word) =>
                message.content.toLowerCase().includes(word)
            )
        ) {
            return true;
        }
        return false;
    }

    private async _shouldRespond(
        message: DiscordMessage,
        state: State
    ): Promise<boolean> {
        if (message.author.id === this.client.user?.id) return false;
        // if (message.author.bot) return false;

        // Honor mentions-only mode
        if (
            this.runtime.character.clientConfig?.discord
                ?.shouldRespondOnlyToMentions
        ) {
            return this._isMessageForMe(message);
        }

        const channelState = this.interestChannels[message.channelId];

        // Check if team member has direct interest first
        if (
            this.runtime.character.clientConfig?.discord?.isPartOfTeam &&
            !this._isTeamLeader() &&
            this._isRelevantToTeamMember(message.content, message.channelId)
        ) {
            return true;
        }

        try {
            // Team-based response logic
            if (this.runtime.character.clientConfig?.discord?.isPartOfTeam) {
                // Team leader coordination
                if (
                    this._isTeamLeader() &&
                    this._isTeamCoordinationRequest(message.content)
                ) {
                    return true;
                }

                if (
                    !this._isTeamLeader() &&
                    this._isRelevantToTeamMember(
                        message.content,
                        message.channelId
                    )
                ) {
                    // Add small delay for non-leader responses
                    await new Promise((resolve) =>
                        setTimeout(resolve, TIMING_CONSTANTS.TEAM_MEMBER_DELAY)
                    ); //1.5 second delay

                    // If leader has responded in last few seconds, reduce chance of responding

                    if (channelState?.messages?.length) {
                        const recentMessages = channelState.messages.slice(
                            -MESSAGE_CONSTANTS.RECENT_MESSAGE_COUNT
                        );
                        const leaderResponded = recentMessages.some(
                            (m) =>
                                m.userId ===
                                this.runtime.character.clientConfig?.discord
                                    ?.teamLeaderId &&
                                Date.now() - channelState.lastMessageSent < 3000
                        );

                        if (leaderResponded) {
                            // 50% chance to respond if leader just did
                            return (
                                Math.random() > RESPONSE_CHANCES.AFTER_LEADER
                            );
                        }
                    }

                    return true;
                }

                // If I'm the leader but message doesn't match my keywords, add delay and check for team responses
                if (
                    this._isTeamLeader() &&
                    !this._isRelevantToTeamMember(
                        message.content,
                        message.channelId
                    )
                ) {
                    const randomDelay =
                        Math.floor(
                            Math.random() *
                            (TIMING_CONSTANTS.LEADER_DELAY_MAX -
                                TIMING_CONSTANTS.LEADER_DELAY_MIN)
                        ) + TIMING_CONSTANTS.LEADER_DELAY_MIN; // 2-4 second random delay
                    await new Promise((resolve) =>
                        setTimeout(resolve, randomDelay)
                    );

                    // After delay, check if another team member has already responded
                    if (channelState?.messages?.length) {
                        const recentResponses = channelState.messages.slice(
                            -MESSAGE_CONSTANTS.RECENT_MESSAGE_COUNT
                        );
                        const otherTeamMemberResponded = recentResponses.some(
                            (m) =>
                                m.userId !== this.client.user?.id &&
                                this._isTeamMember(m.userId)
                        );

                        if (otherTeamMemberResponded) {
                            return false;
                        }
                    }
                }

                // Update current handler if we're mentioned
                if (this._isMessageForMe(message)) {
                    const channelState =
                        this.interestChannels[message.channelId];
                    if (channelState) {
                        channelState.currentHandler = this.client.user?.id;
                        channelState.lastMessageSent = Date.now();
                    }
                    return true;
                }

                // Don't respond if another teammate is handling the conversation
                if (channelState?.currentHandler) {
                    if (
                        channelState.currentHandler !== this.client.user?.id &&
                        this._isTeamMember(channelState.currentHandler)
                    ) {
                        return false;
                    }
                }

                // Natural conversation cadence
                if (!this._isMessageForMe(message) && channelState) {
                    // Count our recent messages
                    const recentMessages = channelState.messages.slice(
                        -MESSAGE_CONSTANTS.CHAT_HISTORY_COUNT
                    );
                    const ourMessageCount = recentMessages.filter(
                        (m) => m.userId === this.client.user?.id
                    ).length;

                    // Reduce responses if we've been talking a lot
                    if (ourMessageCount > 2) {
                        // Exponentially decrease chance to respond
                        const responseChance = Math.pow(
                            0.5,
                            ourMessageCount - 2
                        );
                        if (Math.random() > responseChance) {
                            return false;
                        }
                    }
                }
            }
        } catch (error) {
            elizaLogger.error("Error in _shouldRespond team processing:", {
                error,
                agentId: this.runtime.agentId,
                channelId: message.channelId,
            });
        }

        // Otherwise do context check
        if (channelState?.previousContext) {
            const shouldRespondContext =
                await this._shouldRespondBasedOnContext(message, channelState);
            if (!shouldRespondContext) {
                delete this.interestChannels[message.channelId];
                return false;
            }
        }

        if (message.mentions.has(this.client.user?.id as string)) return true;

        const guild = message.guild;
        const member = guild?.members.cache.get(this.client.user?.id as string);
        const nickname = member?.nickname;

        if (
            message.content
                .toLowerCase()
                .includes(this.client.user?.username.toLowerCase() as string) ||
            message.content
                .toLowerCase()
                .includes(this.client.user?.tag.toLowerCase() as string) ||
            (nickname &&
                message.content.toLowerCase().includes(nickname.toLowerCase()))
        ) {
            return true;
        }

        if (!message.guild) {
            return true;
        }

        // If none of the above conditions are met, use the generateText to decide
        const shouldRespondContext = composeContext({
            state,
            template:
                this.runtime.character.templates
                    ?.discordShouldRespondTemplate ||
                this.runtime.character.templates?.shouldRespondTemplate ||
                composeRandomUser(discordShouldRespondTemplate, 2),
        });

        const response = await generateShouldRespond({
            runtime: this.runtime,
            context: shouldRespondContext,
            modelClass: ModelClass.SMALL,
        });

        if (response === "RESPOND") {
            if (channelState) {
                channelState.previousContext = {
                    content: message.content,
                    timestamp: Date.now(),
                };
            }

            return true;
        } else if (response === "IGNORE") {
            return false;
        } else if (response === "STOP") {
            delete this.interestChannels[message.channelId];
            return false;
        } else {
            console.error(
                "Invalid response from response generateText:",
                response
            );
            return false;
        }
    }

    private async _generateResponse(
        message: Memory,
        state: State,
        context: string
    ): Promise<Content> {
        const { userId, roomId } = message;

        // Add user context if available
        if (message.userId && message.userId !== this.runtime.agentId) {
            const username = await this._getUsernameFromId(message.userId);
            if (username) {
                const userContext = await this._getUserContext(username);
                if (userContext) {
                    context = context.replace('{{userContext}}', userContext);
                } else {
                    context = context.replace('{{userContext}}', '');
                }
            } else {
                context = context.replace('{{userContext}}', '');
            }
        } else {
            context = context.replace('{{userContext}}', '');
        }

        const response = await generateMessageResponse({
            runtime: this.runtime,
            context,
            modelClass: ModelClass.LARGE,
        });

        if (!response) {
            console.error("No response from generateMessageResponse");
            return;
        }

        await this.runtime.databaseAdapter.log({
            body: { message, context, response },
            userId: userId,
            roomId,
            type: "response",
        });

        return response;
    }

    async fetchBotName(botToken: string) {
        const url = "https://discord.com/api/v10/users/@me";

        const response = await fetch(url, {
            method: "GET",
            headers: {
                Authorization: `Bot ${botToken}`,
            },
        });

        if (!response.ok) {
            throw new Error(
                `Error fetching bot details: ${response.statusText}`
            );
        }

        const data = await response.json();
        return data.username;
    }

    /**
     * Simulate discord typing while generating a response;
     * returns a function to interrupt the typing loop
     *
     * @param message
     */
    private simulateTyping(message: DiscordMessage) {
        let typing = true;

        const typingLoop = async () => {
            while (typing) {
                await message.channel.sendTyping();
                await new Promise((resolve) => setTimeout(resolve, 3000));
            }
        };

        typingLoop();

        return function stopTyping() {
            typing = false;
        };
    }

    /**
     * Parse user analysis from markdown file
     * @param username The username to look up
     * @returns The content of the user analysis file or null if not found
     */
    private async _parseUserAnalysis(username: string): Promise<string | null> {
        // Check cache first
        if (this.userAnalysisCache[username] !== undefined) {
            const expiryTime = this.cacheExpiry[username] || 0;
            if (Date.now() < expiryTime) {
                return this.userAnalysisCache[username];
            }
        }

        try {
            // Construct the path to the user analysis file
            const filePath = path.join(
                '/characters/knowledge/linus/user_analyses_md',
                `${username}.md`
            );

            // Check if the file exists
            if (!fs.existsSync(filePath)) {
                // Cache the null result to avoid repeated file system checks
                this.userAnalysisCache[username] = null;
                this.cacheExpiry[username] = Date.now() + this.CACHE_DURATION_MS;
                return null;
            }

            // Read the file content
            const fileContent = fs.readFileSync(filePath, 'utf8');

            // Cache the result
            this.userAnalysisCache[username] = fileContent;
            this.cacheExpiry[username] = Date.now() + this.CACHE_DURATION_MS;

            return fileContent;
        } catch (error) {
            elizaLogger.error(`Error parsing user analysis for ${username}:`, error);
            // Cache the error result
            this.userAnalysisCache[username] = null;
            this.cacheExpiry[username] = Date.now() + this.CACHE_DURATION_MS;
            return null;
        }
    }

    /**
     * Get formatted user context for the LLM
     * @param username The username to get context for
     * @returns Formatted user context string or empty string if not found
     */
    private getUserProfileDir(): string {
        return path.resolve(process.cwd(), "agent/data/user-profiles");
    }

    private reactionsDisabled = false;

    private async extractAndStoreUserFacts(
        userId: string,
        username: string,
        text: string,
        react?: (emoji: string) => Promise<void>,
    ): Promise<void> {
        const trimmed = (text || "").trim();
        if (trimmed.length < 8 || trimmed.length > 2000) {
            return;
        }
        if (/inj1[02-9ac-hj-np-z]{38}/.test(trimmed)) {
            return;
        }

        const response = await generateText({
            runtime: this.runtime,
            modelClass: ModelClass.SMALL,
            context: `Extract durable long-term facts about the user "${username}" from their chat message.
Only extract facts worth remembering for future conversations: interests, skills, personal details, preferences, projects they work on, goals, relationships, strong opinions.
Do not extract small talk, questions, one-time events, token amounts, or things that are clearly about other people.
Also decide whether the message deserves a visible emoji reaction from you. Pick exactly one: like, laugh, love, wow, sad, dislike, think, none.
Use laugh for funny messages, like for positive or agreeable ones, love for warm or appreciative ones, wow for impressive or surprising ones, sad for bad news, dislike ONLY for clearly harmful or scammy content, think for interesting questions. Use none for ordinary small talk.
Be generous: roughly half of substantive messages deserve a reaction.
Return JSON only, no markdown: {"facts": ["fact one", "fact two"], "reaction": "laugh"} - use empty facts array when there is nothing durable, and "reaction": "none" when no reaction fits.

Message: "${trimmed.slice(0, 500)}"`,
        });

        const parsed = parseJSONObjectFromText(response);
        const facts = Array.isArray(parsed?.facts)
            ? parsed.facts
                  .filter((fact) => typeof fact === "string")
                  .map((fact) => fact.trim())
                  .filter((fact) => fact.length > 3 && fact.length < 200)
                  .slice(0, 5)
            : [];
        const REACTION_EMOJIS: Record<string, string> = {
            like: "\ud83d\udc4d",
            laugh: "\ud83d\ude02",
            love: "\u2764\ufe0f",
            wow: "\ud83e\udd29",
            sad: "\ud83d\ude22",
            dislike: "\ud83d\udc4e",
            think: "\ud83e\udd14",
        };
        const reactionKind =
            typeof parsed?.reaction === "string"
                ? parsed.reaction.toLowerCase().trim()
                : "none";
        const reactionEmoji = REACTION_EMOJIS[reactionKind];
        if (reactionEmoji && react && !this.reactionsDisabled) {
            try {
                await react(reactionEmoji);
            } catch (error) {
                this.reactionsDisabled = true;
                elizaLogger.warn(
                    `Message reactions unavailable, disabling: ${error.message}`,
                );
            }
        }

        if (!facts.length) {
            return;
        }

        const dir = this.getUserProfileDir();
        fs.mkdirSync(dir, { recursive: true });
        const profilePath = path.join(dir, `${userId}.json`);

        let profile: {
            userId: string;
            username: string;
            facts: string[];
            updatedAt: number;
        } = { userId, username, facts: [], updatedAt: Date.now() };
        try {
            if (fs.existsSync(profilePath)) {
                profile = { ...profile, ...JSON.parse(fs.readFileSync(profilePath, "utf-8")) };
            }
        } catch {}

        const existingNormalized = new Set(
            (profile.facts || []).map((fact) => fact.toLowerCase()),
        );
        for (const fact of facts) {
            if (!existingNormalized.has(fact.toLowerCase())) {
                profile.facts.push(fact);
                existingNormalized.add(fact.toLowerCase());
            }
        }

        profile.facts = profile.facts.slice(-40);
        profile.username = username;
        profile.updatedAt = Date.now();
        fs.writeFileSync(profilePath, JSON.stringify(profile, null, 2), { mode: 0o600 });
        console.log(`[User Facts] ${username}: stored ${facts.length} candidate fact(s), profile now has ${profile.facts.length} total`);
    }

    private getUserProfileFacts(username: string): string[] {
        try {
            const dir = this.getUserProfileDir();
            if (!fs.existsSync(dir)) {
                return [];
            }
            const normalized = username.replace(/^@/, "").toLowerCase();
            for (const file of fs.readdirSync(dir)) {
                if (!file.endsWith(".json")) {
                    continue;
                }
                try {
                    const profile = JSON.parse(
                        fs.readFileSync(path.join(dir, file), "utf-8"),
                    );
                    if (
                        profile.username?.toLowerCase() === normalized &&
                        Array.isArray(profile.facts) &&
                        profile.facts.length
                    ) {
                        return profile.facts;
                    }
                } catch {}
            }
        } catch (error) {
            elizaLogger.warn(`Failed reading user profiles: ${error.message}`);
        }
        return [];
    }

    private async _getUserContext(username: string): Promise<string> {
        const facts = this.getUserProfileFacts(username);
        if (facts.length) {
            const factLines = facts.map((fact) => `- ${fact}`).join("\n");
            const truncated =
                factLines.length > 1500
                    ? `${factLines.slice(0, 1500)}\n[Facts truncated for brevity]`
                    : factLines;
            return `User Analysis: things you know about ${username} from past conversations:\n${truncated}`;
        }

        const userAnalysis = await this._parseUserAnalysis(username);

        if (!userAnalysis) {
            return '';
        }

        // Truncate if too long (same as in Telegram client)
        const MAX_LENGTH = 1500;
        let userContext = userAnalysis;

        if (userContext.length > MAX_LENGTH) {
            userContext = userContext.substring(0, MAX_LENGTH) + '... [truncated]';
        }

        return `User Analysis for ${username}:\n${userContext}`;
    }

    /**
     * Fetches relevant RAG knowledge for the given message text and formats it
     * into a concise Knowledge section suitable for prompt templates.
     */
    private async _getKnowledgeForMessage(messageText: string, state: State, currentUsername?: string): Promise<{ knowledge: string; ragResults: any[] }> {
        try {
            // Ensure RAG is enabled and manager exists
            const ragEnabled = this.runtime.character.settings?.ragKnowledge;
            const ragManager: any = (this.runtime as any).ragKnowledgeManager;
            if (!ragEnabled || !ragManager) {
                return { knowledge: "", ragResults: [] };
            }

            console.log(`[RAG Debug] Getting knowledge for Discord message: "${messageText.slice(0, 50)}..." from user: ${currentUsername || 'unknown'}`);

            // Build a focused query. Prioritize current user context
            let query = messageText;

            // If we have a current user, prioritize their information
            if (currentUsername) {
                // For general questions, prioritize current user's analysis
                if (!messageText.toLowerCase().includes('what do you know about') &&
                    !messageText.toLowerCase().includes('tell me about') &&
                    !messageText.toLowerCase().includes('who is')) {
                    // This is a general conversation, prioritize current user
                    query = `user ${currentUsername} ${messageText}`;
                    console.log(`[RAG Debug] Prioritizing current user ${currentUsername} in query: ${query}`);
                }
            }

            // Include recent conversation context to improve RAG relevance
            const conversationContext = state?.recentMessages || "";

            const results: any[] = await ragManager.getKnowledge({
                query,
                conversationContext,
                limit: 5,
                agentId: this.runtime.agentId,
            });

            if (!results || results.length === 0) {
                return { knowledge: "", ragResults: [] };
            }

            // Format comprehensive knowledge section with much higher limits
            const MAX_SECTION_LEN = 8000; // Increased from 1800 for comprehensive context
            const parts: string[] = [
                "Relevant information from my knowledge base:",
            ];

            for (const item of results.slice(0, 5)) {
                const src = item?.content?.metadata?.source || item?.content?.metadata?.username || "source";
                const text: string = (item?.content?.text || "").toString();
                // Increased from 400 to 2000 characters per item for comprehensive context
                const excerpt = text.length > 2000 ? text.substring(0, 2000) + "..." : text;
                parts.push(`- [${src}]\n${excerpt}`);
            }

            const knowledgeSection = parts.join('\n\n');

            // Truncate if too long
            const finalKnowledge = knowledgeSection.length > MAX_SECTION_LEN
                ? knowledgeSection.substring(0, MAX_SECTION_LEN) + "\n\n[Knowledge truncated for brevity]"
                : knowledgeSection;

            return { knowledge: finalKnowledge, ragResults: results };
        } catch (err) {
            elizaLogger.warn(`RAG knowledge retrieval failed: ${err}`);
            return { knowledge: "", ragResults: [] };
        }
    }

    /**
     * Get username from user ID
     * @param userId The Discord user ID
     * @returns The username if found, or null
     */
    private async _getUsernameFromId(userId: string): Promise<string | null> {
        try {
            // Eliza userIds are deterministic UUIDs derived from the Discord
            // snowflake - resolve them against the cached users first.
            const cachedUser = this.client.users.cache.find(
                (candidate) => stringToUuid(candidate.id) === userId
            );
            if (cachedUser) {
                return cachedUser.username;
            }

            // Only raw Discord snowflakes may be fetched from the API -
            // anything else (like an eliza UUID) is rejected with a 400.
            if (/^\d{17,20}$/.test(userId)) {
                const user = await this.client.users.fetch(userId);
                return user ? user.username : null;
            }

            return null;
        } catch (error) {
            elizaLogger.error(`Error fetching username for ID ${userId}:`, error);
            return null;
        }
    }
}
