import {
    Action,
    IAgentRuntime,
    Memory,
    State,
    HandlerCallback,
    elizaLogger,
} from "@elizaos/core";
import { loadRegistry, getRegistryPath } from "../utils/registry.ts";

function isLeaderboardRequest(text: string): boolean {
    return /\b(leaderboard|leader board|top earners|reward stats|rewards board)\b/i.test(
        text || "",
    );
}

export const cygnxLeaderboardAction: Action = {
    name: "CYGNX_LEADERBOARD",
    similes: ["LEADERBOARD", "TOP_EARNERS", "REWARD_LEADERBOARD"],
    description:
        "Shows the CYGNX reward leaderboard: which community members received how many rewards.",
    validate: async (runtime: IAgentRuntime, message: Memory) => {
        if (message.userId === runtime.agentId) return false;
        return isLeaderboardRequest(message.content?.text || "");
    },
    handler: async (
        runtime: IAgentRuntime,
        message: Memory,
        state?: State,
        _options?: { [key: string]: unknown },
        callback?: HandlerCallback,
    ) => {
        try {
            const registry = loadRegistry(getRegistryPath(runtime));
            const totals = new Map<
                string,
                { name: string; amount: number; count: number }
            >();

            for (const record of Object.values(registry.rewards || {})) {
                const r = record as {
                    recipientUserId?: string;
                    recipientName?: string;
                    amount?: string | number;
                    txHash?: string;
                };
                if (!r?.recipientUserId || !r.txHash) continue;
                const amount = parseFloat(String(r.amount)) || 0;
                const existing = totals.get(r.recipientUserId) || {
                    name: r.recipientName || "unknown",
                    amount: 0,
                    count: 0,
                };
                existing.amount += amount;
                existing.count += 1;
                if (r.recipientName) existing.name = r.recipientName;
                totals.set(r.recipientUserId, existing);
            }

            const ranked = [...totals.values()].sort(
                (a, b) => b.amount - a.amount || b.count - a.count,
            );

            let text: string;
            if (ranked.length === 0) {
                text = "No CYGNX rewards have been sent yet. Be helpful or kind and the beans will come!";
            } else {
                const medals = ["🥇", "🥈", "🥉"];
                const lines = ranked.slice(0, 10).map((entry, index) => {
                    const rank = medals[index] || `${index + 1}.`;
                    const amountText =
                        entry.amount % 1 === 0
                            ? String(entry.amount)
                            : entry.amount.toFixed(1);
                    return `${rank} ${entry.name} — ${amountText} CYGNX (${entry.count} reward${entry.count === 1 ? "" : "s"})`;
                });
                text = `🏆 CYGNX Reward Leaderboard 🏆\n\n${lines.join("\n")}`;
            }

            if (callback) {
                await callback({
                    text,
                    action: "CYGNX_LEADERBOARD",
                });
            }
            return true;
        } catch (error) {
            elizaLogger.error("CYGNX leaderboard error:", error);
            if (callback) {
                await callback({
                    text: "Couldn't load the leaderboard right now - the bean counter is jammed.",
                    action: "CYGNX_LEADERBOARD",
                });
            }
            return false;
        }
    },
    examples: [],
};
