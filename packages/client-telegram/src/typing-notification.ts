import { Context } from "telegraf";
import { elizaLogger } from "@elizaos/core";

/**
 * Sends a typing notification to the Telegram chat
 * Shows the user that the bot is typing a response
 * @param ctx Telegram context
 * @returns Promise that resolves when the notification is sent
 */
export async function sendTypingNotification(ctx: Context): Promise<void> {
    try {
        await ctx.telegram.sendChatAction(ctx.chat.id, 'typing');
        elizaLogger.debug(`Sent typing notification to chat ${ctx.chat.id}`);
    } catch (error) {
        elizaLogger.error('Error sending typing notification:', error);
    }
}
