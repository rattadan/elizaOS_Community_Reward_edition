import type { Message } from "@telegraf/types";
import type { Context, Telegraf } from "telegraf";
import { debugLLM } from "./debug";
import { sendTypingNotification } from "./typing-notification";
import {
    composeContext,
    elizaLogger,
    ServiceType,
    composeRandomUser,
    getEmbeddingZeroVector,
    stringToUuid,
    generateMessageResponse,
    generateText,
    generateShouldRespond,
    parseJSONObjectFromText,
    ModelClass,
    embed,
    type Content,
    type HandlerCallback,
    type IAgentRuntime,
    type IImageDescriptionService,
    type Memory,
    type State,
    type UUID,
    type Media
} from "@elizaos/core";
import {
    telegramMessageHandlerTemplate,
    telegramShouldRespondTemplate,
    telegramAutoPostTemplate,
    telegramPinnedMessageTemplate,
} from "./templates";
import { cosineSimilarity, escapeMarkdown } from "./utils";
import {
    MESSAGE_CONSTANTS,
    TIMING_CONSTANTS,
    RESPONSE_CHANCES,
    TEAM_COORDINATION,
} from "./constants";

import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

enum MediaType {
    PHOTO = "photo",
    VIDEO = "video",
    DOCUMENT = "document",
    AUDIO = "audio",
    ANIMATION = "animation",
}

const MAX_MESSAGE_LENGTH = 4096; // Telegram's max message length
const CURRENT_FILE_PATH = fileURLToPath(import.meta.url);
const CURRENT_DIR = path.dirname(CURRENT_FILE_PATH);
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
    pinnedMessagesGroups: string[]; // Instead of announcementChannelIds
    lastAutoPost?: number;
    minTimeBetweenPosts?: number;
    interval?: number;
}

export interface InterestChats {
    [chatId: string]: {
        currentHandler: string | undefined;
        lastMessageSent: number;
        messages: {
            userId: UUID;
            userName: string;
            content: Content;
            timestamp?: number; // Optional timestamp for message age filtering
        }[];
        previousContext?: MessageContext;
        contextSimilarityThreshold?: number;
    };
};

interface UserAnalysis {
    username: string;
    mainTopics: string[];
    personalityTraits: string[];
    communicationStyle: string;
    interests: string[];
    knowledgeLevel: string;
    preferredProjects: string[];
    decisionMakingStyle: string;
    emotionalPatterns: string[];
}

export class MessageManager {
    private reactionsDisabled = false;
    public bot: Telegraf<Context>;
    private runtime: IAgentRuntime;
    private autoPostConfig: AutoPostConfig = {
        enabled: false,
        monitorTime: 0,
        inactivityThreshold: 0,
        mainChannelId: "",
        pinnedMessagesGroups: [],
        lastAutoPost: 0,
        interval: 24 * 60 * 60 * 1000, // 24 hours
    };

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
            console.log(`[Thought Debug] Generating thought summary for message text: "${messageText.slice(0, 100)}..."`);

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
            elizaLogger.error(`Failed to generate thought summary: ${error.message}`);
            // Fallback to truncated original text
            return messageText.slice(0, 200);
        }
    }
    private interestChats: InterestChats = {};
    private teamMemberUsernames: Map<string, string> = new Map();

    private lastChannelActivity: { [channelId: string]: number } = {};
    private autoPostInterval: NodeJS.Timeout;

    private userAnalysisCache: Map<string, string> = new Map();
    private cacheExpiry: Map<string, number> = new Map();
    private readonly CACHE_DURATION_MS = 30 * 60 * 1000; // 30 minutes

    constructor(bot: Telegraf<Context>, runtime: IAgentRuntime) {
        this.bot = bot;
        this.runtime = runtime;

        this._initializeTeamMemberUsernames().catch((error) =>
            elizaLogger.error(
                "Error initializing team member usernames:",
                error
            )
        );

        this.autoPostConfig = {
            enabled:
                this.runtime.character.clientConfig?.telegram?.autoPost
                    ?.enabled || false,
            monitorTime:
                this.runtime.character.clientConfig?.telegram?.autoPost
                    ?.monitorTime || 300000,
            inactivityThreshold:
                this.runtime.character.clientConfig?.telegram?.autoPost
                    ?.inactivityThreshold || 3600000,
            mainChannelId:
                this.runtime.character.clientConfig?.telegram?.autoPost
                    ?.mainChannelId,
            pinnedMessagesGroups:
                this.runtime.character.clientConfig?.telegram?.autoPost
                    ?.pinnedMessagesGroups || [],
            minTimeBetweenPosts:
                this.runtime.character.clientConfig?.telegram?.autoPost
                    ?.minTimeBetweenPosts || 7200000,
        };

        if (this.autoPostConfig.enabled) {
            this._startAutoPostMonitoring();
        }
    }

    private async _initializeTeamMemberUsernames(): Promise<void> {
        if (!this.runtime.character.clientConfig?.telegram?.isPartOfTeam)
            return;

        const teamAgentIds =
            this.runtime.character.clientConfig.telegram.teamAgentIds || [];

        for (const id of teamAgentIds) {
            try {
                const chat = await this.bot.telegram.getChat(id);
                if ("username" in chat && chat.username) {
                    this.teamMemberUsernames.set(id, chat.username);
                    elizaLogger.info(
                        `Cached username for team member ${id}: ${chat.username}`
                    );
                }
            } catch (error) {
                elizaLogger.error(
                    `Error getting username for team member ${id}:`,
                    error
                );
            }
        }
    }

    private _startAutoPostMonitoring(): void {
        // Wait for bot to be ready
        if (this.bot.botInfo) {
            elizaLogger.info(
                "[AutoPost Telegram] Bot ready, starting monitoring"
            );
            this._initializeAutoPost();
        } else {
            elizaLogger.info(
                "[AutoPost Telegram] Bot not ready, waiting for ready event"
            );
            this.bot.telegram.getMe().then(() => {
                elizaLogger.info(
                    "[AutoPost Telegram] Bot ready, starting monitoring"
                );
                this._initializeAutoPost();
            });
        }
    }

    private _initializeAutoPost(): void {
        // Give the bot a moment to fully initialize
        setTimeout(() => {
            // Monitor with random intervals between 2-6 hours
            // Monitor with random intervals between 2-6 hours
            this.autoPostInterval = setInterval(() => {
                this._checkChannelActivity();
            }, Math.floor(Math.random() * (4 * 60 * 60 * 1000) + 2 * 60 * 60 * 1000));
        }, 5000);
    }

    private async _checkChannelActivity(): Promise<void> {
        if (!this.autoPostConfig.enabled || !this.autoPostConfig.mainChannelId)
            return;

        try {
            // Get last message time
            const now = Date.now();
            const lastActivityTime =
                this.lastChannelActivity[this.autoPostConfig.mainChannelId] ||
                0;
            const timeSinceLastMessage = now - lastActivityTime;
            const timeSinceLastAutoPost =
                now - (this.autoPostConfig.lastAutoPost || 0);

            // Add some randomness to the inactivity threshold (±30 minutes)
            const randomThreshold =
                this.autoPostConfig.inactivityThreshold +
                (Math.random() * 1800000 - 900000);

            // Check if we should post
            if (
                timeSinceLastMessage > randomThreshold &&
                timeSinceLastAutoPost >
                (this.autoPostConfig.minTimeBetweenPosts || 0)
            ) {
                try {
                    const roomId = stringToUuid(
                        this.autoPostConfig.mainChannelId +
                        "-" +
                        this.runtime.agentId
                    );
                    const memory = {
                        id: stringToUuid(`autopost-${Date.now()}`),
                        userId: this.runtime.agentId,
                        agentId: this.runtime.agentId,
                        roomId,
                        content: {
                            text: "AUTO_POST_ENGAGEMENT",
                            source: "telegram",
                        },
                        embedding: getEmbeddingZeroVector(),
                        createdAt: Date.now(),
                    };

                    let state = await this.runtime.composeState(memory, {
                        telegramBot: this.bot,
                        agentName: this.runtime.character.name,
                    });

                    const context = composeContext({
                        state,
                        template:
                            this.runtime.character.templates
                                ?.telegramAutoPostTemplate ||
                            telegramAutoPostTemplate,
                        templatingEngine: "handlebars",
                    });

                    const responseContent = await this._generateResponse(
                        memory,
                        state,
                        context
                    );
                    if (!responseContent?.text) return;

                    console.log(
                        `[Auto Post Telegram] Recent Messages: ${responseContent}`
                    );

                    // Send message directly using telegram bot
                    const messages = await Promise.all(
                        this.splitMessage(responseContent.text.trim()).map(
                            (chunk) =>
                                this.bot.telegram.sendMessage(
                                    this.autoPostConfig.mainChannelId,
                                    chunk
                                )
                        )
                    );

                    // Create and store memories
                    const memories = messages.map((m) => ({
                        id: stringToUuid(
                            roomId + "-" + m.message_id.toString()
                        ),
                        userId: this.runtime.agentId,
                        agentId: this.runtime.agentId,
                        content: {
                            ...responseContent,
                            text: m.text,
                        },
                        roomId,
                        embedding: getEmbeddingZeroVector(),
                        createdAt: m.date * 1000,
                    }));

                    for (const m of memories) {
                        await this.runtime.messageManager.createMemory(m);
                    }

                    this.autoPostConfig.lastAutoPost = Date.now();
            state = await this.runtime.updateRecentMessageState(state);
                    await this.runtime.evaluate(memory, state, true);
                } catch (error) {
                    elizaLogger.warn("[AutoPost Telegram] Error:", error);
                }
            } else {
                elizaLogger.warn(
                    "[AutoPost Telegram] Activity within threshold. Not posting."
                );
            }
        } catch (error) {
            elizaLogger.warn(
                "[AutoPost Telegram] Error checking channel activity:",
                error
            );
        }
    }

    private async _monitorPinnedMessages(ctx: Context): Promise<void> {
        if (!this.autoPostConfig.pinnedMessagesGroups.length) {
            elizaLogger.warn(
                "[AutoPost Telegram] Auto post config no pinned message groups"
            );
            return;
        }

        if (!ctx.message || !("pinned_message" in ctx.message)) {
            return;
        }

        const pinnedMessage = ctx.message.pinned_message;
        if (!pinnedMessage) return;

        if (
            !this.autoPostConfig.pinnedMessagesGroups.includes(
                ctx.chat.id.toString()
            )
        )
            return;

        const mainChannel = this.autoPostConfig.mainChannelId;
        if (!mainChannel) return;

        try {
            elizaLogger.info(
                `[AutoPost Telegram] Processing pinned message in group ${ctx.chat.id}`
            );

            // Get the message content from the pinned message and ensure it's a string
            const messageContent = ('text' in pinnedMessage && pinnedMessage.text
                ? String(pinnedMessage.text)
                : 'caption' in pinnedMessage && pinnedMessage.caption
                    ? String(pinnedMessage.caption)
                    : '') as string;

            // Create a room ID using the chat ID
            const roomId = stringToUuid(`telegram-${ctx.chat.id}`);

            const memory = {
                id: stringToUuid(`pinned-${Date.now()}`),
                userId: this.runtime.agentId,
                agentId: this.runtime.agentId,
                roomId: roomId,
                content: {
                    text: messageContent,
                    source: "telegram",
                    metadata: {
                        messageId: pinnedMessage.message_id,
                        pinnedMessageData: pinnedMessage,
                    },
                },
                embedding: getEmbeddingZeroVector(),
                createdAt: Date.now(),
            };

            let state = await this.runtime.composeState(memory, {
                telegramBot: this.bot,
                pinnedMessageContent: messageContent,
                pinnedGroupId: ctx.chat.id.toString(),
                agentName: this.runtime.character.name,
            });

            const context = composeContext({
                state,
                template:
                    this.runtime.character.templates
                        ?.telegramPinnedMessageTemplate ||
                    telegramPinnedMessageTemplate,
                templatingEngine: "handlebars",
            });

            const responseContent = await this._generateResponse(
                memory,
                state,
                context
            );
            if (!responseContent?.text) return;

            // Send message using telegram bot
            const messages = await Promise.all(
                this.splitMessage(responseContent.text.trim()).map((chunk) =>
                    this.bot.telegram.sendMessage(mainChannel, chunk)
                )
            );

            const memories = messages.map((m) => ({
                id: stringToUuid(roomId + "-" + m.message_id.toString()),
                userId: this.runtime.agentId,
                agentId: this.runtime.agentId,
                content: {
                    ...responseContent,
                    text: m.text,
                },
                roomId,
                embedding: getEmbeddingZeroVector(),
                createdAt: m.date * 1000,
            }));

            for (const m of memories) {
                await this.runtime.messageManager.createMemory(m);
            }

            state = await this.runtime.updateRecentMessageState(state);
            await this.runtime.evaluate(memory, state, true);
        } catch (error) {
            elizaLogger.warn(
                `[AutoPost Telegram] Error processing pinned message:`,
                error
            );
        }
    }

    private _getTeamMemberUsername(id: string): string | undefined {
        return this.teamMemberUsernames.get(id);
    }

    private _getNormalizedUserId(id: string | number): string {
        return id.toString().replace(/[^0-9]/g, "");
    }

    private _isTeamMember(userId: string | number): boolean {
        const teamConfig = this.runtime.character.clientConfig?.telegram;
        if (!teamConfig?.isPartOfTeam || !teamConfig.teamAgentIds) return false;

        const normalizedUserId = this._getNormalizedUserId(userId);
        return teamConfig.teamAgentIds.some(
            (teamId) => this._getNormalizedUserId(teamId) === normalizedUserId
        );
    }

    private _isTeamLeader(): boolean {
        return (
            this.bot.botInfo?.id.toString() ===
            this.runtime.character.clientConfig?.telegram?.teamLeaderId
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
        chatId: string,
        lastAgentMemory: Memory | null = null
    ): boolean {
        const teamConfig = this.runtime.character.clientConfig?.telegram;

        // Check leader's context based on last message
        if (this._isTeamLeader() && lastAgentMemory?.content.text) {
            const timeSinceLastMessage = Date.now() - lastAgentMemory.createdAt;
            if (timeSinceLastMessage > MESSAGE_CONSTANTS.INTEREST_DECAY_TIME) {
                return false;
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

        // Check team member keywords
        if (!teamConfig?.teamMemberInterestKeywords?.length) {
            return false; // If no keywords defined, only leader maintains conversation
        }

        // Check if content matches any team member keywords
        return teamConfig.teamMemberInterestKeywords.some((keyword) =>
            content.toLowerCase().includes(keyword.toLowerCase())
        );
    }

    private async _analyzeContextSimilarity(
        currentMessage: string,
        previousContext?: MessageContext,
        agentLastMessage?: string
    ): Promise<number> {
        if (!previousContext) return 1;

        const timeDiff = Date.now() - previousContext.timestamp;
        const timeWeight = Math.max(0, 1 - timeDiff / (5 * 60 * 1000));

        const similarity = cosineSimilarity(
            currentMessage.toLowerCase(),
            previousContext.content.toLowerCase(),
            agentLastMessage?.toLowerCase()
        );

        return similarity * timeWeight;
    }

    private async _shouldRespondBasedOnContext(
        message: Message,
        chatState: InterestChats[string]
    ): Promise<boolean> {
        const messageText =
            "text" in message
                ? message.text
                : "caption" in message
                    ? message.caption
                    : "";

        if (!messageText) return false;

        // Always respond if mentioned
        if (this._isMessageForMe(message)) return true;

        // If we're not the current handler, don't respond
        if (chatState?.currentHandler !== this.bot.botInfo?.id.toString())
            return false;

        // Check if we have messages to compare
        if (!chatState.messages?.length) return false;

        // Filter out messages older than 3 days
        const THREE_DAYS_MS = 3 * 24 * 60 * 60 * 1000;
        const now = Date.now();
        const recentMessages = chatState.messages.filter(msg =>
            !msg.timestamp || (now - msg.timestamp) <= THREE_DAYS_MS
        );

        if (!recentMessages.length) return false;

        // Get last user message (not from the bot) from recent messages
        const lastUserMessage = [...recentMessages].reverse().find(
            m => m.userId !== this.runtime.agentId
        );

        if (!lastUserMessage) return false;

        const lastSelfMemories = await this.runtime.messageManager.getMemories({
            roomId: stringToUuid(
                message.chat.id.toString() + "-" + this.runtime.agentId
            ),
            unique: false,
            count: 5,
        });

        const lastSelfSortedMemories = lastSelfMemories
            ?.filter((m) => m.userId === this.runtime.agentId)
            .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));

        // Calculate context similarity
        const contextSimilarity = await this._analyzeContextSimilarity(
            messageText,
            {
                content: lastUserMessage.content.text || "",
                timestamp: Date.now(),
            },
            lastSelfSortedMemories?.[0]?.content?.text
        );

        const similarityThreshold =
            this.runtime.character.clientConfig?.telegram
                ?.messageSimilarityThreshold ||
            chatState.contextSimilarityThreshold ||
            MESSAGE_CONSTANTS.DEFAULT_SIMILARITY_THRESHOLD;

        return contextSimilarity >= similarityThreshold;
    }

    private _isMessageForMe(message: Message): boolean {
        const botUsername = this.bot.botInfo?.username;
        if (!botUsername) return false;

        const messageText =
            "text" in message
                ? message.text
                : "caption" in message
                    ? message.caption
                    : "";

        if (!messageText) return false;

        const isReplyToBot =
            (message as any).reply_to_message?.from?.is_bot === true &&
            (message as any).reply_to_message?.from?.username === botUsername;
        const isMentioned = messageText.includes(`@${botUsername}`);
        const hasUsername = messageText
            .toLowerCase()
            .includes(botUsername.toLowerCase());
        const hasBotName =
            /\bbud\b/i.test(messageText) ||
            /\bbot[ _]spencer\b/i.test(messageText);

        return (
            isReplyToBot ||
            isMentioned ||
            (!this.runtime.character.clientConfig?.telegram
                ?.shouldRespondOnlyToMentions &&
                (hasUsername || hasBotName))
        );
    }

    private _checkInterest(chatId: string): boolean {
        const chatState = this.interestChats[chatId];
        if (!chatState) return false;

        // Filter out messages older than 3 days
        const THREE_DAYS_MS = 3 * 24 * 60 * 60 * 1000;
        const now = Date.now();
        const recentMessages = chatState.messages.filter(msg =>
            !msg.timestamp || (now - msg.timestamp) <= THREE_DAYS_MS
        );

        // If no recent messages, clear interest
        if (!recentMessages.length) {
            delete this.interestChats[chatId];
            return false;
        }

        const lastMessage = recentMessages[recentMessages.length - 1];
        const timeSinceLastMessage = now - chatState.lastMessageSent;

        if (timeSinceLastMessage > MESSAGE_CONSTANTS.INTEREST_DECAY_TIME) {
            delete this.interestChats[chatId];
            return false;
        } else if (
            timeSinceLastMessage > MESSAGE_CONSTANTS.PARTIAL_INTEREST_DECAY
        ) {
            return this._isRelevantToTeamMember(
                lastMessage?.content.text || "",
                chatId
            );
        }

        // Team leader specific checks
        if (this._isTeamLeader() && chatState.messages.length > 0) {
            if (
                !this._isRelevantToTeamMember(
                    lastMessage?.content.text || "",
                    chatId
                )
            ) {
                const recentTeamResponses = chatState.messages
                    .slice(-3)
                    .some(
                        (m) =>
                            m.userId !== this.runtime.agentId &&
                            this._isTeamMember(m.userId.toString())
                    );

                if (recentTeamResponses) {
                    delete this.interestChats[chatId];
                    return false;
                }
            }
        }

        return true;
    }

    // Process image messages and generate descriptions
    private async processImage(
        message: Message
    ): Promise<{ description: string } | null> {
        try {
            let imageUrl: string | null = null;

            elizaLogger.info(`Telegram Message: ${message}`);

            if ("photo" in message && message.photo?.length > 0) {
                const photo = message.photo[message.photo.length - 1];
                const fileLink = await this.bot.telegram.getFileLink(
                    photo.file_id
                );
                imageUrl = fileLink.toString();
            } else if (
                "document" in message &&
                message.document?.mime_type?.startsWith("image/")
            ) {
                const fileLink = await this.bot.telegram.getFileLink(
                    message.document.file_id
                );
                imageUrl = fileLink.toString();
            }

            if (imageUrl) {
                const imageDescriptionService =
                    this.runtime.getService<IImageDescriptionService>(
                        ServiceType.IMAGE_DESCRIPTION
                    );
                if (!imageDescriptionService) {
                    elizaLogger.warn(
                        "Image description service unavailable - skipping image content",
                    );
                    return null;
                }
                try {
                    const { title, description } =
                        await imageDescriptionService.describeImage(imageUrl);
                    return { description: `[Image: ${title}\n${description}]` };
                } catch (error) {
                    elizaLogger.warn(
                        `Image description failed, continuing without it: ${error.message}`,
                    );
                    return null;
                }
            }
        } catch (error) {
            elizaLogger.warn(
                `Image processing failed, continuing without it: ${error.message}`,
            );
        }

        return null;
    }

    // Decide if the bot should respond to the message
    private async _shouldRespond(
        message: Message,
        state: State
    ): Promise<boolean> {
        // Don't respond to messages older than 3 days
        const THREE_DAYS_MS = 3 * 24 * 60 * 60 * 1000;
        const messageDate = 'date' in message ? message.date * 1000 : Date.now();
        if (Date.now() - messageDate > THREE_DAYS_MS) {
            elizaLogger.info('Ignoring message older than 3 days');
            return false;
        }
        if (
            this.runtime.character.clientConfig?.telegram
                ?.shouldRespondOnlyToMentions
        ) {
            return this._isMessageForMe(message);
        }

        // Respond if bot is mentioned
        if (
            "text" in message &&
            message.text?.includes(`@${this.bot.botInfo?.username}`)
        ) {
            elizaLogger.info(`Bot mentioned`);
            return true;
        }

        // Respond to private chats
        if (message.chat.type === "private") {
            return true;
        }

        // Don't respond to images in group chats
        if (
            "photo" in message ||
            ("document" in message &&
                message.document?.mime_type?.startsWith("image/"))
        ) {
            return false;
        }

        const hasForcedCygnxAction = state.actionsData?.some((action) =>
            CYGNX_FORCED_ACTIONS.includes(action.name)
        );
        if (hasForcedCygnxAction) {
            elizaLogger.info("CYGNX registration or reward action detected");
            return true;
        }

        const chatId = message.chat.id.toString();
        const chatState = this.interestChats[chatId];
        const messageText =
            "text" in message
                ? message.text
                : "caption" in message
                    ? message.caption
                    : "";

        // Check if team member has direct interest first
        if (
            this.runtime.character.clientConfig?.telegram?.isPartOfTeam &&
            !this._isTeamLeader() &&
            this._isRelevantToTeamMember(messageText, chatId)
        ) {
            return true;
        }

        // Team-based response logic
        if (this.runtime.character.clientConfig?.telegram?.isPartOfTeam) {
            // Team coordination
            if (this._isTeamCoordinationRequest(messageText)) {
                if (this._isTeamLeader()) {
                    return true;
                } else {
                    const randomDelay =
                        Math.floor(
                            Math.random() *
                            (TIMING_CONSTANTS.TEAM_MEMBER_DELAY_MAX -
                                TIMING_CONSTANTS.TEAM_MEMBER_DELAY_MIN)
                        ) + TIMING_CONSTANTS.TEAM_MEMBER_DELAY_MIN; // 1-3 second random delay
                    await new Promise((resolve) =>
                        setTimeout(resolve, randomDelay)
                    );
                    return true;
                }
            }

            if (
                !this._isTeamLeader() &&
                this._isRelevantToTeamMember(messageText, chatId)
            ) {
                // Add small delay for non-leader responses
                await new Promise((resolve) =>
                    setTimeout(resolve, TIMING_CONSTANTS.TEAM_MEMBER_DELAY)
                ); //1.5 second delay

                // If leader has responded in last few seconds, reduce chance of responding
                if (chatState.messages?.length) {
                    const recentMessages = chatState.messages.slice(
                        -MESSAGE_CONSTANTS.RECENT_MESSAGE_COUNT
                    );
                    const leaderResponded = recentMessages.some(
                        (m) =>
                            m.userId ===
                            this.runtime.character.clientConfig?.telegram
                                ?.teamLeaderId &&
                            Date.now() - chatState.lastMessageSent < 3000
                    );

                    if (leaderResponded) {
                        // 50% chance to respond if leader just did
                        return Math.random() > RESPONSE_CHANCES.AFTER_LEADER;
                    }
                }

                return true;
            }

            // If I'm the leader but message doesn't match my keywords, add delay and check for team responses
            if (
                this._isTeamLeader() &&
                !this._isRelevantToTeamMember(messageText, chatId)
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
                if (chatState?.messages?.length) {
                    const recentResponses = chatState.messages.slice(
                        -MESSAGE_CONSTANTS.RECENT_MESSAGE_COUNT
                    );
                    const otherTeamMemberResponded = recentResponses.some(
                        (m) =>
                            m.userId !== this.runtime.agentId &&
                            this._isTeamMember(m.userId)
                    );

                    if (otherTeamMemberResponded) {
                        return false;
                    }
                }
            }

            // Update current handler if we're mentioned
            if (this._isMessageForMe(message)) {
                const channelState = this.interestChats[chatId];
                if (channelState) {
                    channelState.currentHandler =
                        this.bot.botInfo?.id.toString();
                    channelState.lastMessageSent = Date.now();
                }
                return true;
            }

            // Don't respond if another teammate is handling the conversation
            if (chatState?.currentHandler) {
                if (
                    chatState.currentHandler !==
                    this.bot.botInfo?.id.toString() &&
                    this._isTeamMember(chatState.currentHandler)
                ) {
                    return false;
                }
            }

            // Natural conversation cadence
            if (!this._isMessageForMe(message) && this.interestChats[chatId]) {
                const recentMessages = this.interestChats[
                    chatId
                ].messages.slice(-MESSAGE_CONSTANTS.CHAT_HISTORY_COUNT);
                const ourMessageCount = recentMessages.filter(
                    (m) => m.userId === this.runtime.agentId
                ).length;

                if (ourMessageCount > 2) {
                    const responseChance = Math.pow(0.5, ourMessageCount - 2);
                    if (Math.random() > responseChance) {
                        return;
                    }
                }
            }
        }

        // Check context-based response for team conversations
        if (chatState?.currentHandler) {
            const shouldRespondContext =
                await this._shouldRespondBasedOnContext(message, chatState);

            if (!shouldRespondContext) {
                return false;
            }
        }

        // Use AI to decide for text or captions
        if ("text" in message || ("caption" in message && message.caption)) {
            const shouldRespondContext = composeContext({
                state,
                template:
                    this.runtime.character.templates
                        ?.telegramShouldRespondTemplate ||
                    this.runtime.character?.templates?.shouldRespondTemplate ||
                    telegramShouldRespondTemplate,
                templatingEngine: "handlebars",
            });

            const response = await generateShouldRespond({
                runtime: this.runtime,
                context: shouldRespondContext,
                modelClass: ModelClass.SMALL,
            });

            return response === "RESPOND";
        }

        return false;
    }

    // Send long messages in chunks
    private async sendMessageInChunks(
        ctx: Context,
        content: Content,
        replyToMessageId?: number
    ): Promise<Message.TextMessage[]> {
        if (content.attachments && content.attachments.length > 0) {
            content.attachments.map(async (attachment: Media) => {
                const typeMap: { [key: string]: MediaType } = {
                    "image/gif": MediaType.ANIMATION,
                    image: MediaType.PHOTO,
                    doc: MediaType.DOCUMENT,
                    video: MediaType.VIDEO,
                    audio: MediaType.AUDIO,
                };

                let mediaType: MediaType | undefined = undefined;

                for (const prefix in typeMap) {
                    if (attachment.contentType.startsWith(prefix)) {
                        mediaType = typeMap[prefix];
                        break;
                    }
                }

                if (!mediaType) {
                    throw new Error(
                        `Unsupported Telegram attachment content type: ${attachment.contentType}`
                    );
                }

                await this.sendMedia(
                    ctx,
                    attachment.url,
                    mediaType,
                    attachment.description
                );
            });
        } else {
            const chunks = this.splitMessage(content.text);
            const sentMessages: Message.TextMessage[] = [];

            for (let i = 0; i < chunks.length; i++) {
                const chunk = escapeMarkdown(chunks[i]);
                const sentMessage = (await ctx.telegram.sendMessage(
                    ctx.chat.id,
                    chunk,
                    {
                        reply_parameters:
                            i === 0 && replyToMessageId
                                ? { message_id: replyToMessageId }
                                : undefined,
                        parse_mode: "Markdown",
                    }
                )) as Message.TextMessage;

                sentMessages.push(sentMessage);
            }

            return sentMessages;
        }
    }

    private async sendMedia(
        ctx: Context,
        mediaPath: string,
        type: MediaType,
        caption?: string
    ): Promise<void> {
        try {
            const isUrl = /^(http|https):\/\//.test(mediaPath);
            const sendFunctionMap: Record<MediaType, Function> = {
                [MediaType.PHOTO]: ctx.telegram.sendPhoto.bind(ctx.telegram),
                [MediaType.VIDEO]: ctx.telegram.sendVideo.bind(ctx.telegram),
                [MediaType.DOCUMENT]: ctx.telegram.sendDocument.bind(
                    ctx.telegram
                ),
                [MediaType.AUDIO]: ctx.telegram.sendAudio.bind(ctx.telegram),
                [MediaType.ANIMATION]: ctx.telegram.sendAnimation.bind(
                    ctx.telegram
                ),
            };

            const sendFunction = sendFunctionMap[type];

            if (!sendFunction) {
                throw new Error(`Unsupported media type: ${type}`);
            }

            if (isUrl) {
                // Handle HTTP URLs
                await sendFunction(ctx.chat.id, mediaPath, { caption });
            } else {
                // Handle local file paths
                if (!fs.existsSync(mediaPath)) {
                    throw new Error(`File not found at path: ${mediaPath}`);
                }

                const fileStream = fs.createReadStream(mediaPath);

                try {
                    await sendFunction(
                        ctx.chat.id,
                        { source: fileStream },
                        { caption }
                    );
                } finally {
                    fileStream.destroy();
                }
            }

            elizaLogger.info(
                `${type.charAt(0).toUpperCase() + type.slice(1)
                } sent successfully: ${mediaPath}`
            );
        } catch (error) {
            elizaLogger.error(
                `Failed to send ${type}. Path: ${mediaPath}. Error: ${error.message}`
            );
            elizaLogger.debug(error.stack);
            throw error;
        }
    }

    // Split message into smaller parts
    private splitMessage(text: string): string[] {
        const chunks: string[] = [];
        let currentChunk = "";

        const lines = text.split("\n");
        for (const line of lines) {
            if (currentChunk.length + line.length + 1 <= MAX_MESSAGE_LENGTH) {
                currentChunk += (currentChunk ? "\n" : "") + line;
            } else {
                if (currentChunk) chunks.push(currentChunk);
                currentChunk = line;
            }
        }

        if (currentChunk) chunks.push(currentChunk);
        return chunks;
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

            console.log(`[RAG Debug] Getting knowledge for message: "${messageText.slice(0, 50)}..." from user: ${currentUsername || 'unknown'}`);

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

            if (!Array.isArray(results) || results.length === 0) {
                return { knowledge: "", ragResults: [] };
            }

            const knowledge = results
                .map((result) => {
                    const text = result?.content?.text;
                    return typeof text === "string" ? text.trim() : "";
                })
                .filter(Boolean)
                .join("\n\n");

            return {
                knowledge,
                ragResults: results,
            };
        } catch (err) {
            elizaLogger.warn(`RAG knowledge retrieval failed: ${err}`);
            return { knowledge: "", ragResults: [] };
        }
    }

    /**
     * Saves the full context to debug logs for analysis
     * @param context The full context to analyze
     * @param isUserQuery Whether this is a user query
     * @private
     */
    private _saveFullContextToFile(context: string, isUserQuery: boolean | RegExpMatchArray): void {
        try {
            // Log context analysis information
            const timestamp = new Date().toISOString();

            // Check for knowledge sections
            const hasKnowledgeSection = context.includes("# Knowledge") || context.includes("Relevant information from my knowledge base:");
            const hasUserAnalysis = context.includes("User Analysis:") || context.includes("user_analyses_md");
            const hasCriticalInstruction = context.includes("CRITICAL INSTRUCTION: THIS IS A USER KNOWLEDGE QUERY");

            // Log the analysis results
            debugLLM.console("=== CONTEXT ANALYSIS ====", "Debug");
            debugLLM.console(`Timestamp: ${timestamp}`, "Debug");
            debugLLM.console(`Is User Query: ${!!isUserQuery}`, "Debug");
            debugLLM.console(`Context Length: ${context.length} characters`, "Debug");
            debugLLM.console(`Has Knowledge Section: ${hasKnowledgeSection}`, "Debug");
            debugLLM.console(`Has User Analysis: ${hasUserAnalysis}`, "Debug");
            debugLLM.console(`Has Critical Instruction: ${hasCriticalInstruction}`, "Debug");

            // Extract and log the knowledge section if it exists
            if (hasKnowledgeSection) {
                try {
                    const knowledgeMatch = context.match(/# Knowledge\s+(?:Relevant information from my knowledge base:)?\s+([\s\S]+?)(?=\s+#|$)/i);
                    if (knowledgeMatch && knowledgeMatch[1]) {
                        const knowledgeContent = knowledgeMatch[1].trim();
                        debugLLM.console("=== KNOWLEDGE SECTION CONTENT (first 500 chars) ====", "Debug");
                        debugLLM.console(knowledgeContent.substring(0, 500) + (knowledgeContent.length > 500 ? "..." : ""), "Debug");
                    }
                } catch (error) {
                    debugLLM.console(`Error extracting knowledge section: ${error}`, "Debug");
                }
            }

            // Extract and log any user analysis content
            if (hasUserAnalysis) {
                try {
                    // Look for user analysis patterns in the context
                    const userAnalysisMatch = context.match(/User Analysis:\s*([\s\S]+?)(?=\s+#|$)/i) ||
                        context.match(/user_analyses_md\/([\w@]+)\.md[\s\S]*?```([\s\S]+?)```/i);

                    if (userAnalysisMatch) {
                        const userAnalysisContent = userAnalysisMatch[1] || userAnalysisMatch[2] || "Content not extracted";
                        debugLLM.console("=== USER ANALYSIS CONTENT (first 500 chars) ====", "Debug");
                        debugLLM.console(userAnalysisContent.substring(0, 500) + (userAnalysisContent.length > 500 ? "..." : ""), "Debug");
                    }
                } catch (error) {
                    debugLLM.console(`Error extracting user analysis: ${error}`, "Debug");
                }
            }

            // Save excerpt and full context to debug logs
            const contextExcerpt = context.substring(0, 500) + "...";
            debugLLM.console(contextExcerpt, "Debug");
            debugLLM.log(context, `full_context_${isUserQuery ? 'user_query' : 'regular'}_${Date.now()}`);
        } catch (error) {
            elizaLogger.error(`Error analyzing context: ${error}`);
            debugLLM.console(`Error analyzing context: ${error}`, "Debug");
        }
    }

    /**
     * Extracts JSON from a string that might contain Markdown or other text
     * @param text The text that might contain JSON
     * @returns The extracted JSON object or null if no valid JSON is found
     */
    private _extractJsonFromText(text: string): Record<string, any> | null {
        try {
            // First, try to parse the entire text as JSON
            try {
                return JSON.parse(text);
            } catch (e) {
                // Not valid JSON, continue with extraction
            }

            // Look for JSON objects in the text
            const jsonRegex = /{[\s\S]*?}/g;
            const matches = text.match(jsonRegex);

            if (matches) {
                // Try each match to find valid JSON
                for (const match of matches) {
                    try {
                        const parsed = JSON.parse(match);
                        if (parsed && typeof parsed === 'object') {
                            return parsed;
                        }
                    } catch (e) {
                        // Not valid JSON, try next match
                    }
                }
            }

            // Look for JSON in markdown code blocks
            const codeBlockRegex = /```(?:json)?\s*([\s\S]*?)```/g;
            const codeMatches = Array.from(text.matchAll(codeBlockRegex));

            if (codeMatches.length > 0) {
                for (const match of codeMatches) {
                    try {
                        const parsed = JSON.parse(match[1]);
                        if (parsed && typeof parsed === 'object') {
                            return parsed;
                        }
                    } catch (e) {
                        // Not valid JSON, try next match
                    }
                }
            }

            // If we find a response section, try to extract structured content
            if (text.includes("Response")) {
                // Extract user and text from response patterns like "Linus's Response{"user":"Linus","text":"...","action":"CONTINUE"}"
                const responseRegex = /([\w']+)'s Response{\s*"user":\s*"([\w]+)",\s*"text":\s*"([^"]*)",\s*"action":\s*"([\w]+)"\s*}/;
                const responseMatch = text.match(responseRegex);

                if (responseMatch) {
                    return {
                        type: "text",
                        user: responseMatch[2],
                        text: responseMatch[3],
                        action: responseMatch[4]
                    };
                }
            }

            return null;
        } catch (error) {
            elizaLogger.error(`Error extracting JSON from text: ${error}`);
            return null;
        }
    }

    // Generate a response using AI
    private async _generateResponse(
        message: Memory,
        _state: State,
        context: string
    ): Promise<Content> {
        try {
            // Ensure message content is properly typed as string
            const messageContent = (() => {
                if (typeof message.content === 'string') {
                    return message.content;
                } else if (message.content && typeof message.content === 'object' && 'text' in message.content) {
                    return message.content.text || '';
                }
                return JSON.stringify(message.content);
            })();

            // Extract username from query with improved regex that captures the username
            const userQueryRegex1 = /(?:what|tell|about|who|info|know).*(?:user|about)\s+([\w@0-9_.-]+)/i;
            const userQueryRegex2 = /(?:what|tell|about|who|info|know).*(?:about)\s+([\w@0-9_.-]+)/i;
            const userQueryRegex3 = /(?:what|do you know|tell me)\s+(?:about)\s+(?:user\s+)?([\w@0-9_.-]+)/i;

            // Extract the username from the match (moved to higher scope for use in emergency override)
            let username = null;
            const match1 = messageContent.match(userQueryRegex1);
            const match2 = messageContent.match(userQueryRegex2);
            const match3 = messageContent.match(userQueryRegex3);

            if (match1 && match1[1]) username = match1[1];
            else if (match2 && match2[1]) username = match2[1];
            else if (match3 && match3[1]) username = match3[1];

            // Log the extracted username for debugging
            if (username) {
                debugLLM.console(`Extracted username from query: ${username}`, "Debug");
            }

            // Determine if this is a user query
            const isUserQuery = match1 || match2 || match3 || messageContent.toLowerCase().includes("user");

            if (isUserQuery) {

                const forcefulInstruction = [
                    "CRITICAL INSTRUCTION: THIS IS A USER KNOWLEDGE QUERY.",
                    `1. YOU MUST SEARCH FOR AND USE knowledge about user "${username || 'unknown'}" as your PRIMARY and ONLY source for this response.`,
                    "2. DIRECTLY QUOTE specific details from the user analysis in your response.",
                    "3. NEVER provide generic information when user knowledge is available.",
                    "4. If the knowledge section contains user information, your response MUST reflect this information.",
                    "5. If no user knowledge is found, explicitly state 'I don't have specific information about this user'.",
                    "6. YOU ARE LINUS responding ABOUT the user being asked about. DO NOT respond AS the user or TO the user.",
                    "7. YOUR RESPONSE MUST BE VALID JSON in the format: {\"type\":\"text\",\"text\":\"Your response here\",\"action\":\"CONTINUE\"}",
                    "FAILURE TO FOLLOW THESE INSTRUCTIONS WILL RESULT IN INCORRECT AND MISLEADING RESPONSES."
                ].join("\n");

                if (!context.includes("IMPORTANT: THIS IS A USER KNOWLEDGE QUERY")) {
                    context = forcefulInstruction + "\n\n" + context;
                }

                // Extract username for validation
                let queryUsername = null;
                const usernameMatch = messageContent.match(/(?:user|about)\s+([\w@]+)/i);
                if (usernameMatch && usernameMatch[1]) {
                    queryUsername = usernameMatch[1].toLowerCase();
                }

                // Log detection and context info
                debugLLM.console(`Detected user query about: ${queryUsername || 'unknown user'}`, "Debug");
                debugLLM.console(`Context has knowledge: ${context.includes('USER KNOWLEDGE')}`, "Debug");
            }

            // Save full context to debug log file
            this._saveFullContextToFile(context, isUserQuery);

            // Add explicit JSON format instruction to all prompts
            if (!context.includes("YOUR RESPONSE MUST BE VALID JSON")) {
                context += "\n\nIMPORTANT: YOU ARE LINUS responding to the user. YOUR RESPONSE MUST BE VALID JSON in the format: {\"type\":\"text\",\"text\":\"Your response here\",\"action\":\"CONTINUE\"}";
            }

            let rawResponse;
            try {
                rawResponse = await generateText({
                    runtime: this.runtime,
                    context,
                    modelClass: ModelClass.LARGE,
                });
            } catch (error) {
                elizaLogger.error(`Error from LLM: ${error}`);
                throw error;
            }

            // Log the raw response for debugging
            debugLLM.console("=== LLM DEBUG: RESPONSE ===", "Debug");
            debugLLM.console(rawResponse.substring(0, 500), "Debug");

            // Try to extract JSON from the response
            let response: Content | null = null;

            // First try the built-in parsing
            try {
                response = await generateMessageResponse({
                    runtime: this.runtime,
                    context,
                    modelClass: ModelClass.LARGE,
                });
            } catch (parseError) {
                const errorMessage = parseError instanceof Error ? parseError.message : String(parseError);
                elizaLogger.warn(`Failed to parse response using generateMessageResponse: ${errorMessage}`);
                debugLLM.console(`Failed to parse response using generateMessageResponse: ${errorMessage}`, "Debug");

                // Ensure rawResponse is a string before processing
                const responseText = typeof rawResponse === 'string' ? rawResponse : JSON.stringify(rawResponse);

                // Try our custom JSON extraction
                const extractedJson = this._extractJsonFromText(responseText);
                if (extractedJson) {
                    // Convert to Content format if needed
                    if (extractedJson.text && typeof extractedJson.text === 'string') {
                        response = {
                            type: "text",
                            text: extractedJson.text,
                            action: typeof extractedJson.action === 'string' ?
                                (extractedJson.action as any).toUpperCase() === 'STOP' ? 'STOP' : 'CONTINUE' :
                                'CONTINUE'
                        };
                    } else if (extractedJson.type === 'text' && extractedJson.text) {
                        response = {
                            type: "text",
                            text: String(extractedJson.text),
                            action: typeof extractedJson.action === 'string' ?
                                (extractedJson.action as any).toUpperCase() === 'STOP' ? 'STOP' : 'CONTINUE' :
                                'CONTINUE'
                        };
                    } else {
                        response = extractedJson as Content;
                    }

                    debugLLM.console("Successfully extracted JSON using custom extraction", "Debug");
                } else {
                    // Last resort: create a response from the raw text
                    elizaLogger.warn("Could not extract JSON, creating fallback response");
                    debugLLM.console("Could not extract JSON, creating fallback response", "Debug");

                    // Clean up the raw response to use as text
                    let cleanText = responseText;
                    // Remove markdown headers
                    cleanText = cleanText.replace(/##\s+[^\n]+/g, "");
                    // Remove code blocks
                    cleanText = cleanText.replace(/```[\s\S]*?```/g, "");
                    // Limit length
                    if (cleanText.length > 1000) {
                        cleanText = cleanText.substring(0, 1000) + "...";
                    }

                    response = {
                        type: "text",
                        text: cleanText.trim(),
                        action: "CONTINUE"
                    };
                }
            }

            // For user queries, verify that the response isn't generic
            if (isUserQuery && response && typeof response === 'object' && 'type' in response && response.type === 'text' && 'text' in response) {
                const responseText = JSON.stringify(response, null, 2);
                debugLLM.console(context, responseText);
                // Also save to file for reference
                debugLLM.log(context, responseText);

                const responseStr = (response.text || '').toLowerCase();
                const isGeneric = responseStr.includes("blockchain innovation") &&
                    responseStr.includes("decentralized applications") &&
                    responseStr.includes("zero-knowledge proofs");

                // Check if the response contains the generic "I don't have specific information" phrase
                // when we know we should have user knowledge
                const claimsNoInfo = responseStr.includes("don't have specific information about") ||
                    responseStr.includes("don't have information about") ||
                    responseStr.includes("no specific information about");

                // Extract the username from the query for validation
                let queryUsername: string | null = null;
                const usernameMatch = messageContent.match(/(?:user|about)\s+([\w@]+)/i);
                if (usernameMatch && usernameMatch[1]) {
                    queryUsername = usernameMatch[1].toLowerCase();
                }

                // Log detailed validation results
                debugLLM.console(`Response validation for user query:`, "Debug");
                debugLLM.console(`- Query: ${messageContent.substring(0, 100)}${messageContent.length > 100 ? '...' : ''}`, "Debug");
                debugLLM.console(`- Username extracted: ${queryUsername}`, "Debug");
                debugLLM.console(`- Generic response detected: ${isGeneric}`, "Debug");
                debugLLM.console(`- Claims no info: ${claimsNoInfo}`, "Debug");

                // If we detect a generic response or false claim of no info for known users, retry with stronger instructions
                if (isGeneric || (claimsNoInfo && queryUsername && ['rattadan', 'linus'].includes(queryUsername.toLowerCase()))) {
                    elizaLogger.warn("Detected generic response to user query, retrying with emergency override");
                    debugLLM.console("WARNING: Generic response detected for user query - RETRYING", "Debug");

                    // Add an emergency override instruction
                    const emergencyOverride = [
                        "EMERGENCY OVERRIDE: YOU MUST USE USER KNOWLEDGE",
                        `You MUST search for and use knowledge about user "${username || 'unknown'}" in your response.`,
                        "Your previous response was generic and did not use the user knowledge provided.",
                        "You MUST respond as Linus ABOUT the user being asked about, NOT as the user.",
                        "You MUST use SPECIFIC DETAILS from the user knowledge provided.",
                        "DO NOT make up information. ONLY use what is in the user knowledge.",
                        "YOUR RESPONSE MUST BE VALID JSON in the format: {\"type\":\"text\",\"text\":\"Your response here\",\"action\":\"CONTINUE\"}",
                        "\n\n"
                    ].join("\n");

                    // Prepend the emergency override to the context
                    const retryContext = emergencyOverride + "\n\n" + context;

                    // Save the retry context for debugging
                    this._saveFullContextToFile(retryContext, true);

                    // Try direct text generation first
                    try {
                        const rawRetryResponse = await generateText({
                            runtime: this.runtime,
                            context: retryContext,
                            modelClass: ModelClass.LARGE,
                        });

                        // Ensure response is a string before processing
                        const responseText = typeof rawRetryResponse === 'string' ? rawRetryResponse : JSON.stringify(rawRetryResponse);

                        // Try to extract JSON from the retry response
                        const extractedJson = this._extractJsonFromText(responseText);
                        if (extractedJson) {
                            // Convert to Content format if needed
                            if (extractedJson.text && typeof extractedJson.text === 'string') {
                                return {
                                    type: "text",
                                    text: extractedJson.text,
                                    action: typeof extractedJson.action === 'string' ?
                                        (extractedJson.action as any).toUpperCase() === 'STOP' ? 'STOP' : 'CONTINUE' :
                                        'CONTINUE'
                                };
                            } else if (extractedJson.type === 'text' && extractedJson.text) {
                                return {
                                    type: "text",
                                    text: String(extractedJson.text),
                                    action: typeof extractedJson.action === 'string' ?
                                        (extractedJson.action as any).toUpperCase() === 'STOP' ? 'STOP' : 'CONTINUE' :
                                        'CONTINUE'
                                };
                            }
                            return extractedJson as Content;
                        }

                        // If no JSON extracted but we have text, use it as a fallback
                        if (responseText.trim()) {
                            return {
                                type: "text",
                                text: responseText.trim().substring(0, 4000), // Ensure we don't exceed max length
                                action: "CONTINUE"
                            };
                        }
                    } catch (retryError) {
                        const errorMessage = retryError instanceof Error ? retryError.message : String(retryError);
                        elizaLogger.error(`Error in retry generation: ${errorMessage}`);
                        debugLLM.console(`Retry generation error: ${errorMessage}`, "Debug");
                    }

                    // If direct extraction failed, try the standard method
                    try {
                        const retryResponse = await generateMessageResponse({
                            runtime: this.runtime,
                            context: retryContext,
                            modelClass: ModelClass.LARGE,
                        });

                        if (retryResponse && typeof retryResponse === 'object' && 'type' in retryResponse) {
                            // Log that we used the retry response
                            debugLLM.console("Using retry response instead of original", "Debug");
                            return retryResponse;
                        }
                    } catch (finalError) {
                        const errorMessage = finalError instanceof Error ? finalError.message : String(finalError);
                        elizaLogger.error(`Final retry failed: ${errorMessage}`);
                        debugLLM.console(`Final retry failed: ${errorMessage}`, "Debug");
                        // Fall back to our original response
                    }
                }
            }

            return response;
        } catch (error) {
            elizaLogger.error(`Error generating response: ${error}`);
            debugLLM.console(`Error generating response: ${error}`, "Debug");

            // Return a fallback response
            return {
                type: "text",
                text: "I'm sorry, I encountered an error while processing your request.",
                action: "NONE"
            };
        }
    } // Main handler for incoming messages
    public async handleMessage(ctx: Context): Promise<void> {
        if (!ctx.message || !ctx.from) {
            return; // Exit if no message or sender info
        }

        // ... (rest of the code remains the same)
        this.lastChannelActivity[ctx.chat.id.toString()] = Date.now();

        // Check for pinned message and route to monitor function
        if (
            this.autoPostConfig.enabled &&
            ctx.message &&
            "pinned_message" in ctx.message
        ) {
            // We know this is a message update context now
            await this._monitorPinnedMessages(ctx);
            return;
        }

        if (
            this.runtime.character.clientConfig?.telegram
                ?.shouldIgnoreBotMessages &&
            ctx.from.is_bot
        ) {
            return;
        }
        if (
            this.runtime.character.clientConfig?.telegram
                ?.shouldIgnoreDirectMessages &&
            ctx.chat?.type === "private"
        ) {
            return;
        }

        const message = ctx.message;
        const chatId = ctx.chat?.id.toString();
        const messageText =
            "text" in message
                ? message.text
                : "caption" in message
                    ? message.caption
                    : "";

        // Add team handling at the start
        if (
            this.runtime.character.clientConfig?.telegram?.isPartOfTeam &&
            !this.runtime.character.clientConfig?.telegram
                ?.shouldRespondOnlyToMentions
        ) {
            const isDirectlyMentioned = this._isMessageForMe(message);
            const hasInterest = this._checkInterest(chatId);

            // Non-leader team member showing interest based on keywords
            if (
                !this._isTeamLeader() &&
                this._isRelevantToTeamMember(messageText, chatId)
            ) {
                this.interestChats[chatId] = {
                    currentHandler: this.bot.botInfo?.id.toString(),
                    lastMessageSent: Date.now(),
                    messages: [],
                };
            }

            const isTeamRequest = this._isTeamCoordinationRequest(messageText);
            const isLeader = this._isTeamLeader();

            // Check for continued interest
            if (hasInterest && !isDirectlyMentioned) {
                const lastSelfMemories =
                    await this.runtime.messageManager.getMemories({
                        roomId: stringToUuid(
                            chatId + "-" + this.runtime.agentId
                        ),
                        unique: false,
                        count: 5,
                    });

                const lastSelfSortedMemories = lastSelfMemories
                    ?.filter((m) => m.userId === this.runtime.agentId)
                    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));

                const isRelevant = this._isRelevantToTeamMember(
                    messageText,
                    chatId,
                    lastSelfSortedMemories?.[0]
                );

                if (!isRelevant) {
                    delete this.interestChats[chatId];
                    return;
                }
            }

            // Handle team coordination requests
            if (isTeamRequest) {
                if (isLeader) {
                    this.interestChats[chatId] = {
                        currentHandler: this.bot.botInfo?.id.toString(),
                        lastMessageSent: Date.now(),
                        messages: [],
                    };
                } else {
                    this.interestChats[chatId] = {
                        currentHandler: this.bot.botInfo?.id.toString(),
                        lastMessageSent: Date.now(),
                        messages: [],
                    };

                    if (!isDirectlyMentioned) {
                        this.interestChats[chatId].lastMessageSent = 0;
                    }
                }
            }

            // Check for other team member mentions using cached usernames
            const otherTeamMembers =
                this.runtime.character.clientConfig.telegram.teamAgentIds.filter(
                    (id) => id !== this.bot.botInfo?.id.toString()
                );

            const mentionedTeamMember = otherTeamMembers.find((id) => {
                const username = this._getTeamMemberUsername(id);
                return username && messageText?.includes(`@${username}`);
            });

            // If another team member is mentioned, clear our interest
            if (mentionedTeamMember) {
                if (
                    hasInterest ||
                    this.interestChats[chatId]?.currentHandler ===
                    this.bot.botInfo?.id.toString()
                ) {
                    delete this.interestChats[chatId];

                    // Only return if we're not the mentioned member
                    if (!isDirectlyMentioned) {
                        return;
                    }
                }
            }

            // Set/maintain interest only if we're mentioned or already have interest
            if (isDirectlyMentioned) {
                this.interestChats[chatId] = {
                    currentHandler: this.bot.botInfo?.id.toString(),
                    lastMessageSent: Date.now(),
                    messages: [],
                };
            } else if (!isTeamRequest && !hasInterest) {
                return;
            }

            // Update message tracking
            if (this.interestChats[chatId]) {
                const THREE_DAYS_MS = 3 * 24 * 60 * 60 * 1000;
                const now = Date.now();

                // Filter out messages older than 3 days
                this.interestChats[chatId].messages = this.interestChats[chatId].messages
                    .filter(msg => {
                        // Keep messages without timestamps or within the 3-day window
                        return !msg.timestamp || (now - msg.timestamp) <= THREE_DAYS_MS;
                    });

                // Add new message with current timestamp
                this.interestChats[chatId].messages.push({
                    userId: stringToUuid(ctx.from.id.toString()),
                    userName:
                        ctx.from.username ||
                        ctx.from.first_name ||
                        "Unknown User",
                    content: { text: messageText, source: "telegram" },
                    timestamp: now // Add current timestamp to the message
                });

                // Enforce max messages limit after filtering
                if (this.interestChats[chatId].messages.length > MESSAGE_CONSTANTS.MAX_MESSAGES) {
                    this.interestChats[chatId].messages = this.interestChats[chatId].messages
                        .slice(-MESSAGE_CONSTANTS.MAX_MESSAGES);
                }
            }
        }

        try {
            // Convert IDs to UUIDs
            const userId = stringToUuid(ctx.from.id.toString()) as UUID;

            // Get user name
            const userName =
                ctx.from.username || ctx.from.first_name || "Unknown User";

            // Get chat ID
            const chatId = stringToUuid(
                ctx.chat?.id.toString() + "-" + this.runtime.agentId
            ) as UUID;

            // Get agent ID
            const agentId = this.runtime.agentId;

            // Get room ID
            const roomId = chatId;

            // Ensure connection
            await this.runtime.ensureConnection(
                userId,
                roomId,
                userName,
                userName,
                "telegram"
            );

            // Get message ID
            const messageId = stringToUuid(
                roomId + "-" + message.message_id.toString()
            ) as UUID;

            // Handle images
            const imageInfo = await this.processImage(message);

            // Get text or caption
            let messageText = "";
            if ("text" in message) {
                messageText = message.text;
            } else if ("caption" in message && message.caption) {
                messageText = message.caption;
            }

            // Check for user search queries before normal processing
            if (messageText) {
                const searchResult = await this.handleUserSearch(
                    messageText,
                    ctx.from?.username || ctx.from?.first_name
                );
                if (searchResult) {
                    // Send search result directly and skip normal processing
                    await this.sendMessageInChunks(ctx, {
                        text: searchResult,
                        source: "telegram",
                    });
                    return;
                }
            }

            // Combine text and image description
            const fullText = imageInfo
                ? `${messageText} ${imageInfo.description}`
                : messageText;

            if (!fullText) {
                return; // Skip if no content
            }

            // Create content
            const content: Content = {
                text: fullText,
                source: "telegram",
                inReplyTo:
                    "reply_to_message" in message && message.reply_to_message
                        ? stringToUuid(
                            roomId +
                            "-" +
                            message.reply_to_message.message_id.toString()
                        )
                        : undefined,
            };

            // Generate embedding for user message using thought summary
            let messageEmbedding: number[];
            try {
                console.log(`[Embedding Debug] Processing incoming user message with text length: ${fullText.length} chars`);

                if (fullText && fullText.trim()) {
                    console.log(`[Embedding Debug] Starting thought summary generation for incoming user message...`);
                    const thoughtSummary = await this.generateThoughtSummary(fullText);
                    console.log(`[Thought Summary] Incoming user message: "${thoughtSummary}"`);

                    // Generate embedding from thought summary
                    console.log(`[Embedding Debug] Generating embedding from thought summary (${thoughtSummary.length} chars)...`);
                    const startTime = Date.now();
                    messageEmbedding = await embed(this.runtime, thoughtSummary);
                    const endTime = Date.now();

                    console.log(`[Embedding Debug] Generated incoming message embedding in ${endTime - startTime}ms with ${messageEmbedding.length} dimensions`);
                    console.log(`[Embedding Debug] First 5 dimensions: [${messageEmbedding.slice(0, 5).map(v => v.toFixed(6)).join(', ')}...]`);
                } else {
                    console.log(`[Embedding Debug] Incoming message has no text content, using zero vector`);
                    messageEmbedding = getEmbeddingZeroVector();
                }
            } catch (error) {
                console.log(`[Embedding Debug] Error generating embedding for incoming message: ${error.message}, using zero vector fallback`);
                elizaLogger.error(`Failed to generate embedding for incoming message: ${error.message}`);
                messageEmbedding = getEmbeddingZeroVector();
            }

            // Create memory for the message
            const memory: Memory = {
                id: messageId,
                agentId,
                userId,
                roomId,
                content,
                createdAt: message.date * 1000,
                embedding: messageEmbedding,
            };

            // Create memory
            await this.runtime.messageManager.createMemory(memory);

            // Passively collect durable facts about the user (fire and forget)
            const factUsername =
                ctx.from?.username || ctx.from?.first_name || "";
            if (factUsername) {
                this.extractAndStoreUserFacts(
                    userId,
                    factUsername,
                    fullText,
                    {
                        chatId: message.chat.id,
                        messageId: message.message_id,
                    },
                ).catch((error) =>
                    elizaLogger.warn(
                        `User fact extraction failed: ${error.message}`,
                    ),
                );
            }

            // Ensure both user and agent are participants in the room
            await this.runtime.ensureParticipantInRoom(userId, roomId);
            await this.runtime.ensureParticipantInRoom(this.runtime.agentId, roomId);

            // Update state with the new memory
            let state = await this.runtime.composeState(memory);
            state = await this.runtime.updateRecentMessageState(state);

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
                        error,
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
                                await this.bot.telegram.sendChatAction(
                                    message.chat.id,
                                    "typing",
                                );
                            } catch {}
                            await new Promise((resolve) =>
                                setTimeout(resolve, 3000),
                            );
                            const sent = await this.bot.telegram.sendMessage(
                                message.chat.id,
                                content.text,
                            );
                            if (content.action === "CYGNX_REWARD") {
                                setTimeout(() => {
                                    this.bot.telegram
                                        .deleteMessage(
                                            message.chat.id,
                                            sent.message_id,
                                        )
                                        .catch((error) =>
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

            // Decide whether to respond
            const shouldRespond = await this._shouldRespond(message, state);

            // Get user analysis context
            const currentUser = ctx.from?.username || ctx.from?.first_name || ctx.from?.id?.toString();
            const userContext = await this._getUserContext(ctx);

            // Retrieve RAG knowledge for this message, if available
            const messageTextForRag =
                ("text" in message && message.text) ||
                (("caption" in message && message.caption) ? message.caption : "");
            const { knowledge: ragKnowledge, ragResults } = await this._getKnowledgeForMessage(messageTextForRag, state, currentUser);

            if (shouldRespond) {
                // Send typing notification before generating response
                await sendTypingNotification(ctx);

                // Generate response
                const context = composeContext({
                    state: {
                        ...state,
                        userContext: userContext, // Add user context to state
                        knowledge: ragKnowledge || state.knowledge, // Populate Knowledge section for template
                        ragKnowledgeData: ragResults || state.ragKnowledgeData,
                    },
                    template:
                        this.runtime.character.templates
                            ?.telegramMessageHandlerTemplate ||
                        this.runtime.character?.templates?.messageHandlerTemplate ||
                        telegramMessageHandlerTemplate,
                    templatingEngine: "handlebars",
                });

                const responseContent = await this._generateResponse(
                    memory,
                    state,
                    context
                );

                if (!responseContent || !responseContent.text) return;



                const action = this.runtime.actions.find((a) => a.name === responseContent.action);
                const shouldSuppressInitialMessage = action?.suppressInitialMessage;

                let responseMessages = [];

                if (!shouldSuppressInitialMessage) {
                    // Send typing notification before sending the actual message
                    await sendTypingNotification(ctx);

                    // Execute callback to send messages and log memories
                    responseMessages = await this.sendMessageInChunks(
                        ctx,
                        responseContent
                    );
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
                    ];
                }

                // Update state after response
                state = await this.runtime.updateRecentMessageState(state);

                // Handle any resulting actions
                await this.runtime.processActions(
                    memory,
                    responseMessages,
                    state,
                    async (content: Content) => {
                        // Send typing notification before sending action response
                        await sendTypingNotification(ctx);

                        const sentMessages = await this.sendMessageInChunks(
                            ctx,
                            content
                        );
                        if (sentMessages) {
                            const memories: Memory[] = [];

                            // Create memories for each sent message
                            for (let i = 0; i < sentMessages.length; i++) {
                                const sentMessage = sentMessages[i];
                                const isLastMessage = i === sentMessages.length - 1;

                                const memory: Memory = {
                                    id: stringToUuid(
                                        roomId + "-" + sentMessage.message_id.toString()
                                    ),
                                    agentId,
                                    userId: agentId,
                                    roomId,
                                    content: {
                                        ...content,
                                        text: sentMessage.text,
                                    },
                                    createdAt: sentMessage.date * 1000,
                                };

                                // Generate embedding from thought summary instead of zero vector
                                console.log(`[Embedding Debug] About to generate embedding for Telegram message ${sentMessage.message_id}`);
                                try {
                                    console.log(`[Embedding Debug] Processing Telegram message ${sentMessage.message_id} with text length: ${sentMessage.text?.length || 0} chars`);

                                    if (sentMessage.text && sentMessage.text.trim()) {
                                        console.log(`[Embedding Debug] Starting thought summary generation for Telegram message...`);
                                        const thoughtSummary = await this.generateThoughtSummary(sentMessage.text);
                                        console.log(`[Thought Summary] Telegram message: "${thoughtSummary}"`);

                                        // Generate embedding from thought summary
                                        console.log(`[Embedding Debug] Generating embedding from thought summary (${thoughtSummary.length} chars)...`);
                                        const startTime = Date.now();
                                        const embedding = await embed(this.runtime, thoughtSummary);
                                        const endTime = Date.now();

                                        console.log(`[Embedding Debug] Generated Telegram embedding in ${endTime - startTime}ms with ${embedding.length} dimensions`);
                                        console.log(`[Embedding Debug] First 5 dimensions: [${embedding.slice(0, 5).map(v => v.toFixed(6)).join(', ')}...]`);
                                        memory.embedding = embedding;
                                    } else {
                                        console.log(`[Embedding Debug] Telegram message ${sentMessage.message_id} has no text content, using zero vector`);
                                        memory.embedding = getEmbeddingZeroVector();
                                    }
                                } catch (error) {
                                    const errorMessage =
                                        error instanceof Error
                                            ? error.stack || error.message
                                            : String(error);
                                    console.log(`[Embedding Debug] Error generating Telegram embedding: ${errorMessage}, using zero vector fallback`);
                                    elizaLogger.error(`Failed to generate embedding for Telegram message: ${errorMessage}`);
                                    memory.embedding = getEmbeddingZeroVector();
                                }

                                // Set action to CONTINUE for all messages except the last one
                                // For the last message, use the original action from the response content
                                memory.content.action = !isLastMessage
                                    ? "CONTINUE"
                                    : content.action;

                                await this.runtime.messageManager.createMemory(memory);
                                memories.push(memory);
                            }

                            if (content.action === "CYGNX_REWARD") {
                                const chatId = message.chat.id;
                                const messageIds = sentMessages.map(
                                    (sentMessage) => sentMessage.message_id,
                                );
                                setTimeout(() => {
                                    for (const sentMessageId of messageIds) {
                                        ctx.telegram
                                            .deleteMessage(chatId, sentMessageId)
                                            .catch((error) =>
                                                elizaLogger.warn(
                                                    `Failed to auto-delete CYGNX reward message: ${error.message}`,
                                                ),
                                            );
                                    }
                                }, 5 * 60 * 1000);
                            }

                            return memories;
                        }
                    }
                );
                await this.runtime.evaluate(memory, state, shouldRespond);
            }
        } catch (error) {
            const errorMessage =
                error instanceof Error ? error.stack || error.message : String(error);
            elizaLogger.error(`❌ Error handling message: ${errorMessage}`);
        }
    }

    /**
     * Calculate Levenshtein distance between two strings
     * @param str1 First string
     * @param str2 Second string
     * @returns Number of edits needed to transform str1 into str2
     */
    private calculateLevenshteinDistance(str1: string, str2: string): number {
        const matrix = Array(str2.length + 1).fill(null).map(() => Array(str1.length + 1).fill(null));

        for (let i = 0; i <= str1.length; i++) matrix[0][i] = i;
        for (let j = 0; j <= str2.length; j++) matrix[j][0] = j;

        for (let j = 1; j <= str2.length; j++) {
            for (let i = 1; i <= str1.length; i++) {
                const indicator = str1[i - 1] === str2[j - 1] ? 0 : 1;
                matrix[j][i] = Math.min(
                    matrix[j][i - 1] + 1,
                    matrix[j - 1][i] + 1,
                    matrix[j - 1][i - 1] + indicator
                );
            }
        }

        return matrix[str2.length][str1.length];
    }

    /**
     * Find best fuzzy match for username
     * @param username Clean username to match
     * @param files Available files in directory
     * @returns Best match with distance score
     */
    private findBestFuzzyMatch(username: string, files: string[]): { file: string; distance: number } | null {
        let bestMatch = null;
        let minDistance = Infinity;

        for (const file of files) {
            if (!file.endsWith('.md')) continue;

            const filename = file.replace('.md', '').toLowerCase();
            const cleanUsername = username.toLowerCase();

            // Calculate Levenshtein distance
            const distance = this.calculateLevenshteinDistance(cleanUsername, filename);

            // Consider relative distance (percentage of string length)
            const relativeDistance = distance / Math.max(cleanUsername.length, filename.length);

            // Accept if within 15% difference and absolute distance <= 1 (very strict)
            if (distance <= 1 && relativeDistance < 0.15 && distance < minDistance) {
                minDistance = distance;
                bestMatch = { file, distance };
            }
        }

        return bestMatch;
    }

    /**
     * Search for user by exact/partial match, with fuzzy fallback only if no matches found
     * @param query Username or partial name to search for
     * @returns Array of matching users with their analysis content
     */
    private async searchUsers(query: string): Promise<Array<{ username: string; content: string; matchType: string }>> {
        try {
            const cleanQuery = query.replace('@', '').replace(/[^a-zA-Z0-9_]/g, '').toLowerCase();
            const projectRoot = path.dirname(path.dirname(path.dirname(CURRENT_DIR)));
            const userAnalysisDir = path.join(projectRoot, 'characters', 'knowledge', 'linus', 'user_analyses_md');

            if (!fs.existsSync(userAnalysisDir)) return [];

            const files = fs.readdirSync(userAnalysisDir);
            const matches: Array<{ username: string; content: string; matchType: string }> = [];

            // First pass: only exact and partial matches
            for (const file of files) {
                if (!file.endsWith('.md')) continue;

                const filename = file.replace('.md', '').toLowerCase();

                // Exact match
                if (filename === cleanQuery) {
                    const content = fs.readFileSync(path.join(userAnalysisDir, file), 'utf-8');
                    matches.push({ username: filename, content, matchType: 'exact' });
                    continue;
                }

                // Partial match (only if query is at least 3 chars to avoid too many matches)
                if (cleanQuery.length >= 3 && (filename.includes(cleanQuery) || cleanQuery.includes(filename))) {
                    const content = fs.readFileSync(path.join(userAnalysisDir, file), 'utf-8');
                    matches.push({ username: filename, content, matchType: 'partial' });
                    continue;
                }
            }

            // If no exact/partial matches found, try fuzzy matching as fallback
            if (matches.length === 0) {
                elizaLogger.debug(`No exact/partial matches for "${query}", trying fuzzy matching`);

                for (const file of files) {
                    if (!file.endsWith('.md')) continue;

                    const filename = file.replace('.md', '').toLowerCase();

                    // More restrictive fuzzy matching (only for very close matches)
                    const distance = this.calculateLevenshteinDistance(cleanQuery, filename);
                    const relativeDistance = distance / Math.max(cleanQuery.length, filename.length);

                    // Only allow fuzzy matches with 1 edit or very close similarity
                    if (distance <= 1 && relativeDistance < 0.15) {
                        const content = fs.readFileSync(path.join(userAnalysisDir, file), 'utf-8');
                        matches.push({ username: filename, content, matchType: `fuzzy (${distance})` });
                    }
                }
            }

            return matches.slice(0, 5); // Limit to top 5 matches
        } catch (error) {
            elizaLogger.error("Error searching users:", error);
            return [];
        }
    }

    /**
     * Parse user analysis with fuzzy matching support
     * @param username The username to look up
     * @returns The user analysis content or empty string if not found
     */
    private async _parseUserAnalysis(username: string): Promise<string> {
        // Check cache first
        const cachedAnalysis = this.userAnalysisCache.get(username);
        if (cachedAnalysis !== undefined) {
            const expiry = this.cacheExpiry.get(username);
            if (expiry && Date.now() < expiry) {
                return cachedAnalysis;
            }
        }

        try {
            // Clean username for file lookup
            const cleanUsername = username.replace('@', '').replace(/[^a-zA-Z0-9_]/g, '');

            // Use absolute path from the project root to avoid cwd issues
            const projectRoot = path.dirname(path.dirname(path.dirname(CURRENT_DIR))); // Go up from packages/client-telegram/src/
            const userAnalysisDir = path.join(projectRoot, 'characters', 'knowledge', 'linus', 'user_analyses_md');

            // Enhanced file lookup with fuzzy matching
            let analysisPath: string | null = null;
            let matchType = '';

            if (fs.existsSync(userAnalysisDir)) {
                const files = fs.readdirSync(userAnalysisDir);

                // 1. Exact match (case-insensitive)
                let matchingFile = files.find(file =>
                    file.toLowerCase() === `${cleanUsername.toLowerCase()}.md`
                );

                if (matchingFile) {
                    analysisPath = path.join(userAnalysisDir, matchingFile);
                    matchType = 'exact';
                } else {
                    // 2. Partial match (only if username is at least 3 chars)
                    if (cleanUsername.length >= 3) {
                        matchingFile = files.find(file => {
                            const filename = file.replace('.md', '').toLowerCase();
                            return filename.includes(cleanUsername.toLowerCase()) ||
                                cleanUsername.toLowerCase().includes(filename);
                        });

                        if (matchingFile) {
                            analysisPath = path.join(userAnalysisDir, matchingFile);
                            matchType = 'partial';
                        } else {
                            // 3. Fuzzy match - only as fallback for very close matches
                            const fuzzyMatch = this.findBestFuzzyMatch(cleanUsername, files);
                            if (fuzzyMatch && fuzzyMatch.distance <= 1) { // Only allow 1 edit distance
                                analysisPath = path.join(userAnalysisDir, fuzzyMatch.file);
                                matchType = `fuzzy (distance: ${fuzzyMatch.distance})`;
                            }
                        }
                    }
                }

                if (analysisPath) {
                    elizaLogger.debug(`Found user analysis file: ${analysisPath} (${matchType})`);
                }
            }

            if (!analysisPath) {
                elizaLogger.debug(`No user analysis file found for ${username}`);

                // Cache empty string to prevent repeated lookups
                this.userAnalysisCache.set(username, "");
                this.cacheExpiry.set(username, Date.now() + this.CACHE_DURATION_MS);

                return "";
            }

            // Read file content
            const content = fs.readFileSync(analysisPath, 'utf-8');

            // Cache the content
            this.userAnalysisCache.set(username, content);
            this.cacheExpiry.set(username, Date.now() + this.CACHE_DURATION_MS);

            elizaLogger.debug(`Loaded user analysis for ${username} (${content.length} bytes, ${matchType})`);
            return content;
        } catch (error) {
            const errorMessage =
                error instanceof Error ? error.stack || error.message : String(error);
            elizaLogger.error(
                `Error reading user analysis for ${username}: ${errorMessage}`
            );

            // Cache empty string to prevent repeated attempts
            this.userAnalysisCache.set(username, "");
            this.cacheExpiry.set(username, Date.now() + (5 * 60 * 1000)); // Cache failure for 5 minutes

            // Return empty string as fallback instead of null
            return "";
        }
    }

    /**
     * Handle user search queries in messages
     * @param message User message to check for search queries
     * @returns Search results or null if no search query found
     */
    private async humorizeUserFacts(
        query: string,
        facts: string,
    ): Promise<string> {
        try {
            const styleNotes = [
                ...(this.runtime.character?.style?.all || []),
                ...(this.runtime.character?.style?.chat || []),
            ].slice(0, 6).join("; ");
            const response = await generateText({
                runtime: this.runtime,
                modelClass: ModelClass.SMALL,
                context: `You are Bud, a humorous community bot who loves beans, witty remarks, and playful banter.
${styleNotes ? `Your style: ${styleNotes}` : ""}

Rewrite the following factual user information as a short, funny Telegram answer in Bud's voice.

Rules:
- Keep EVERY fact accurate and include all of them (first seen, last active, rewards earned, address registration status).
- Do not invent any new facts, numbers, or dates.
- Keep it under 5 short lines plus the facts.
- Plain text only, no markdown formatting, no emojis unless sparing.

Facts about the user:
${facts}`,
            });
            const cleaned = (response || "").replace(/^[-"'`\s]+/, "").trim();
            return cleaned || facts;
        } catch (error) {
            elizaLogger.error("Failed to humorize user facts:", error);
            return facts;
        }
    }

    private searchRegistryProfiles(query: string): string | null {
        try {
            const registryPath =
                process.env.COMMUNITY_REGISTRY_PATH ||
                path.resolve(process.cwd(), "agent/data/community-registry.json");
            if (!fs.existsSync(registryPath)) {
                return null;
            }

            const registry = JSON.parse(fs.readFileSync(registryPath, "utf-8"));
            const cleanQuery = query.replace(/^@/, "").toLowerCase();
            if (!cleanQuery) {
                return null;
            }

            const rewardCounts: Record<string, number> = {};
            for (const reward of Object.values(registry.rewards || {}) as Array<{
                recipientUserId: string;
            }>) {
                rewardCounts[reward.recipientUserId] =
                    (rewardCounts[reward.recipientUserId] || 0) + 1;
            }

            type KnownUser = {
                userId: string;
                name: string;
                firstSeenAt?: number;
                lastSeenAt?: number;
                address?: string;
            };
            const knownUsers = new Map<string, KnownUser>();

            const addName = (
                userId: string,
                name: string | undefined,
                details: Partial<KnownUser>,
            ) => {
                if (!userId || !name) {
                    return;
                }
                const existing = knownUsers.get(userId) || {
                    userId,
                    name,
                };
                const cleanDetails = Object.fromEntries(
                    Object.entries(details).filter(
                        ([, value]) => value !== undefined,
                    ),
                );
                knownUsers.set(userId, {
                    ...existing,
                    ...cleanDetails,
                    name: existing.name || name,
                });
            };

            for (const [userId, profile] of Object.entries(
                registry.profiles || {},
            ) as Array<[string, { username?: string; displayName?: string; firstSeenAt?: number; lastSeenAt?: number }]>) {
                addName(userId, profile.username || profile.displayName, {
                    firstSeenAt: profile.firstSeenAt,
                    lastSeenAt: profile.lastSeenAt,
                });
            }

            for (const [userId, user] of Object.entries(
                registry.users || {},
            ) as Array<[string, { username?: string; displayName?: string; address?: string; registeredAt?: number }]>) {
                addName(userId, user.username || user.displayName, {
                    address: user.address,
                });
            }

            const findMatch = (): KnownUser | undefined => {
                const entries = [...knownUsers.values()];
                const exact = entries.find(
                    (candidate) => candidate.name.toLowerCase() === cleanQuery,
                );
                if (exact) {
                    return exact;
                }
                if (cleanQuery.length >= 3) {
                    return entries.find(
                        (candidate) =>
                            candidate.name.toLowerCase().includes(cleanQuery) ||
                            cleanQuery.includes(candidate.name.toLowerCase()),
                    );
                }
                return undefined;
            };

            const matchUser = findMatch();
            if (!matchUser) {
                return null;
            }

            const formatDay = (timestamp?: number): string =>
                timestamp
                    ? new Date(timestamp).toISOString().slice(0, 10)
                    : "unknown";
            const rewardCount = rewardCounts[matchUser.userId] || 0;
            const addressLine = matchUser.address
                ? `registered (${matchUser.address.slice(0, 10)}...${matchUser.address.slice(-6)})`
                : "not registered yet";

            return [
                `What I know about ${matchUser.name}:`,
                `- First seen: ${formatDay(matchUser.firstSeenAt)}`,
                `- Last active: ${formatDay(matchUser.lastSeenAt)}`,
                `- CYGNX rewards earned: ${rewardCount}`,
                `- Injective address: ${addressLine}`,
            ].join("\n");
        } catch (error) {
            elizaLogger.error("Error searching registry profiles:", error);
            return null;
        }
    }

    private async handleUserSearch(message: string, senderUsername?: string): Promise<string | null> {
        try {
            // Look for patterns like "tell me about @username", "who is username", "search for user"
            const searchPatterns = [
                /(?:tell me about|who is|what do you know about|search for|find)\s+@?([a-zA-Z0-9_]+)/i,
                /@([a-zA-Z0-9_]+)\s+(?:is|who|what)/i,
                /lookup\s+@?([a-zA-Z0-9_]+)/i
            ];

            for (const pattern of searchPatterns) {
                const match = message.match(pattern);
                if (match && match[1]) {
                    let query = match[1];
                    if (/^me$/i.test(query)) {
                        if (!senderUsername) {
                            return null;
                        }
                        query = senderUsername;
                    }
                    elizaLogger.debug(`User search query detected: ${query}`);

                    const registryResult = this.searchRegistryProfiles(query);
                    if (registryResult) {
                        return await this.humorizeUserFacts(
                            query,
                            registryResult,
                        );
                    }

                    const results = await this.searchUsers(query);

                    if (results.length === 0) {
                        // No reliable data - fall through to normal LLM processing
                        // instead of replying with a dead-end database message.
                        return null;
                    }

                    let response = `Found ${results.length} user(s) matching "${query}":\n\n`;

                    for (const result of results) {
                        const username = result.username;
                        const matchType = result.matchType;
                        const content = result.content;

                        // Extract key information from the analysis
                        const summary = this.extractUserSummary(content);

                        response += `**@${username}** (${matchType} match)\n${summary}\n\n`;
                    }

                    return response.trim();
                }
            }

            return null;
        } catch (error) {
            elizaLogger.error("Error handling user search:", error);
            return null;
        }
    }

    /**
     * Extract key summary from user analysis content
     * @param content Full user analysis content
     * @returns Formatted summary string
     */
    private extractUserSummary(content: string): string {
        try {
            // Extract key sections using simple text parsing
            const lines = content.split('\n');
            let summary = '';
            let inOverview = false;
            let inPersonality = false;

            for (let i = 0; i < lines.length && summary.length < 500; i++) {
                const line = lines[i].trim();

                if (line.startsWith('## Overview')) {
                    inOverview = true;
                    continue;
                } else if (line.startsWith('##') && inOverview) {
                    inOverview = false;
                } else if (line.startsWith('### Personality') || line.includes('Personality traits')) {
                    inPersonality = true;
                } else if (line.startsWith('###') && inPersonality) {
                    inPersonality = false;
                }

                if (inOverview || inPersonality) {
                    if (line && !line.startsWith('#') && !line.startsWith('-')) {
                        summary += line + ' ';
                    }
                }
            }

            return summary.length > 0 ? summary.trim() : 'Analysis available but summary could not be extracted.';
        } catch (error) {
            return 'User analysis available but summary extraction failed.';
        }
    }

    /**
     * Get user context for message generation
     * @param ctx Telegram context
     * @returns Formatted user context string
     */
    private getUserProfileDir(): string {
        return path.resolve(process.cwd(), "agent/data/user-profiles");
    }

    private async extractAndStoreUserFacts(
        userId: string,
        username: string,
        text: string,
        reactTarget?: { chatId: number | string; messageId: number },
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
            laugh: "\ud83e\udd23",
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
        if (reactionEmoji && reactTarget && !this.reactionsDisabled) {
            try {
                await (this.bot.telegram as any).setMessageReaction(
                    reactTarget.chatId,
                    reactTarget.messageId,
                    [{ type: "emoji", emoji: reactionEmoji }],
                );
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

    private async _getUserContext(ctx: Context): Promise<string> {
        try {
            const username = ctx.from?.username || ctx.from?.first_name || ctx.from?.id?.toString();
            if (!username) return "";

            const facts = this.getUserProfileFacts(username);
            if (facts.length) {
                const factLines = facts.map((fact) => `- ${fact}`).join("\n");
                const truncated =
                    factLines.length > 1500
                        ? `${factLines.slice(0, 1500)}\n[Facts truncated for brevity]`
                        : factLines;
                return `User: ${username}\nUser Analysis: things you know about ${username} from past conversations:\n${truncated}`;
            }

            let userAnalysis = "";
            try {
                userAnalysis = await this._parseUserAnalysis(username);
            } catch (error) {
                const errorMessage =
                    error instanceof Error ? error.stack || error.message : String(error);
                elizaLogger.warn(
                    `Falling back to empty user analysis for ${username}: ${errorMessage}`
                );
            }

            if (!userAnalysis) {
                return `User: ${username} (no analysis available yet)`;
            }

            // Pass a meaningful portion of the user analysis (first 1500 chars to stay within reasonable limits)
            const analysisPreview = userAnalysis.length > 1500
                ? userAnalysis.substring(0, 1500) + "\n\n[Analysis truncated for brevity]"
                : userAnalysis;

            return `User: ${username}\n\n${analysisPreview}`;
        } catch (error) {
            const errorMessage =
                error instanceof Error ? error.stack || error.message : String(error);
            elizaLogger.error(`Error getting user context: ${errorMessage}`);
            return "";
        }
    }
}
