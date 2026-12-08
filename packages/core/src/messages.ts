import type {
    IAgentRuntime,
    Actor,
    Content,
    Memory,
    UUID,
} from "./types.ts";

/**
 * Get details for a list of actors.
 */
export async function getActorDetails({
    runtime,
    roomId,
}: {
    runtime: IAgentRuntime;
    roomId: UUID;
}) {
    const participantIds =
        await runtime.databaseAdapter.getParticipantsForRoom(roomId);
    const actors = await Promise.all(
        participantIds.map(async (userId) => {
            const account =
                await runtime.databaseAdapter.getAccountById(userId);
            if (account) {
                return {
                    id: account.id,
                    name: account.name,
                    username: account.username,
                    details: account.details,
                };
            }
            return null;
        })
    );

    return actors.filter((actor): actor is Actor => actor !== null);
}

/**
 * Format actors into a string
 * @param actors - list of actors
 * @returns string
 */
export function formatActors({ actors }: { actors: Actor[] }) {
    const actorStrings = actors.map((actor: Actor) => {
        const header = `${actor.name}${actor.details?.tagline ? ": " + actor.details?.tagline : ""}${actor.details?.summary ? "\n" + actor.details?.summary : ""}`;
        return header;
    });
    const finalActorStrings = actorStrings.join("\n");
    return finalActorStrings;
}

/**
 * Format messages into a string
 * @param messages - list of messages
 * @param actors - list of actors
 * @returns string
 */
export const formatMessages = ({
    messages,
    actors,
}: {
    messages: Memory[];
    actors: Actor[];
}) => {
    const now = Date.now();
    const SIX_HOURS_AGO = now - (6 * 60 * 60 * 1000); // 6 hours ago
    
    console.log(`[Messages Debug] Processing ${messages.length} messages for conversation history`);
    console.log(`[Messages Debug] Current time: ${new Date(now).toISOString()}, cutoff: ${new Date(SIX_HOURS_AGO).toISOString()}`);
    
    const filteredMessages = messages
        .reverse()
        .filter((message: Memory) => message.userId)
        .filter((message: Memory) => {
            // Include messages from the last 6 hours to capture recent conversation
            const isRecent = message.createdAt && message.createdAt > SIX_HOURS_AGO;
            if (!isRecent && message.createdAt) {
                console.log(`[Messages Debug] Filtering out message from ${new Date(message.createdAt).toISOString()}`);
            }
            return isRecent;
        });
    
    console.log(`[Messages Debug] After filtering: ${filteredMessages.length} recent messages`);
    
    const messageStrings = filteredMessages
        .map((message: Memory) => {
            const messageContent = (message.content as Content).text;
            const messageAction = (message.content as Content).action;
            const formattedName =
                actors.find((actor: Actor) => actor.id === message.userId)
                    ?.name || "Unknown User";

            // Debug logging for actor mapping
            const isAgentMessage = formattedName === "Unknown User" && actors.some(actor => actor.id === message.userId);
            if (isAgentMessage) {
                console.log(`[Messages Debug] Found potential agent message: ${message.userId} -> ${formattedName}`);
            } else {
                console.log(`[Messages Debug] Found user message: ${message.userId} -> ${formattedName}`);
            }

            const attachments = (message.content as Content).attachments;

            const attachmentString =
                attachments && attachments.length > 0
                    ? ` (Attachments: ${attachments.map((media) => `[${media.id} - ${media.title} (${media.url})]`).join(", ")})`
                    : "";

            const timestamp = formatTimestamp(message.createdAt);

            const shortId = message.userId.slice(-5);

            const formattedMessage = `(${timestamp}) [${shortId}] ${formattedName}: ${messageContent}${attachmentString}${messageAction && messageAction !== "null" ? ` (${messageAction})` : ""}`;
            
            console.log(`[Messages Debug] Formatted: ${formattedMessage}`);
            return formattedMessage;
        })
        .join("\n");
    return messageStrings;
};

export const formatTimestamp = (messageDate: number) => {
    const now = new Date();
    const diff = now.getTime() - messageDate;

    const absDiff = Math.abs(diff);
    const seconds = Math.floor(absDiff / 1000);
    const minutes = Math.floor(seconds / 60);
    const hours = Math.floor(minutes / 60);
    const days = Math.floor(hours / 24);

    if (absDiff < 60000) {
        return "just now";
    } else if (minutes < 60) {
        return `${minutes} minute${minutes !== 1 ? "s" : ""} ago`;
    } else if (hours < 24) {
        return `${hours} hour${hours !== 1 ? "s" : ""} ago`;
    } else {
        return `${days} day${days !== 1 ? "s" : ""} ago`;
    }
};
