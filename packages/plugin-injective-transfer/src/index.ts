import type { Plugin } from "@elizaos/core";
import { injectiveRegisterAddressAction } from "./actions/registerAddress.ts";
import { injectiveUnregisterAddressAction } from "./actions/unregisterAddress.ts";
import { cygnxRewardAction } from "./actions/cygnxReward.ts";
import { cygnxLeaderboardAction } from "./actions/cygnxLeaderboard.ts";

export const injectiveTransferPlugin: Plugin = {
    name: "injective-transfer",
    description:
        "CYGNX community rewards on Injective with sender-owned address registration",
    actions: [injectiveRegisterAddressAction, injectiveUnregisterAddressAction, cygnxRewardAction, cygnxLeaderboardAction],
};

export default injectiveTransferPlugin;

export { injectiveRegisterAddressAction } from "./actions/registerAddress.ts";
export { injectiveUnregisterAddressAction } from "./actions/unregisterAddress.ts";
export { cygnxRewardAction } from "./actions/cygnxReward.ts";
export { cygnxLeaderboardAction } from "./actions/cygnxLeaderboard.ts";
