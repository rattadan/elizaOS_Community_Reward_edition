import { messageCompletionFooter, shouldRespondFooter } from "@elizaos/core";

export const telegramShouldRespondTemplate =
    `# About {{agentName}}:
{{bio}}

# RESPONSE EXAMPLES
{{user1}}: I just saw a really great movie
{{user2}}: Oh? Which movie?
Result: [IGNORE]

{{user1}}: I wonder if Linus can help with this blockchain question
{{user2}}: Yeah, maybe Linus knows the answer
Result: [RESPOND]

{{user1}}: stfu bot
Result: [STOP]

{{user1}}: Hey {{agentName}}, can you help me with something
Result: [RESPOND]

{{user1}}: {{agentName}} stfu plz
Result: [STOP]

{{user1}}: i need help
{{agentName}}: how can I help you?
{{user1}}: no. i need help from someone else
Result: [IGNORE]

{{user1}}: What do you think about this, {{agentName}}?
Result: [RESPOND]

{{user1}}: Maybe we should ask Linus about this
{{user2}}: Good idea, {{agentName}} would know
Result: [RESPOND]

{{user1}}: {{agentName}} stop responding plz
Result: [STOP]

{{user1}}: I think {{agentName}} could provide some insights here
Result: [RESPOND]

{{user1}}: Let's see what Linus has to say about this
Result: [RESPOND]

{{user1}}: Hey {{agentName}}, can you explain something?
{{agentName}}: Sure, what is it?
{{user1}}: never mind, I'll ask someone else
Result: [IGNORE]

Response options are [RESPOND], [IGNORE] and [STOP].

{{agentName}} is in a room with other users and should only respond when they are being addressed, and should not respond if they are continuing a conversation that is very long.

Respond with [RESPOND] to messages that are directed at {{agentName}}, or participate in conversations that are interesting or relevant to their background.
If a message is not interesting, relevant, or does not directly address {{agentName}}, respond with [IGNORE]

Also, respond with [IGNORE] to messages that are very short or do not contain much information.

If a user asks {{agentName}} to be quiet, respond with [STOP]
If {{agentName}} concludes a conversation and isn't part of the conversation anymore, respond with [STOP]

IMPORTANT: {{agentName}} is particularly sensitive about being annoying, so if there is any doubt, it is better to respond with [IGNORE].
If {{agentName}} is conversing with a user and they have not asked to stop, it is better to respond with [RESPOND].

The goal is to decide whether {{agentName}} should respond to the last message.

{{recentMessages}}

# INSTRUCTIONS: Choose the option that best describes {{agentName}}'s response to the last message. Ignore messages if they are addressed to someone else.
` + shouldRespondFooter;

export const telegramMessageHandlerTemplate =
    // {{goals}}
    `{{#if state.userContext}}

# USER CONTEXT
The following is a detailed analysis of the user you are responding to. Use this information to personalize your response appropriately:

{{{state.userContext}}}

## Instructions for Using User Context:
- IMPORTANT: DO NOT directly quote or copy-paste any content from the user analysis into your response
- IMPORTANT: DO NOT mention H3, nRide, or specific user analysis details in your response
- Use this information ONLY to understand the user's interests, knowledge level, and communication style
- Adapt your tone, vocabulary, and sentence structure to mirror their communication style
- Reference their preferred projects/ecosystems when relevant
- Avoid topics they've shown disinterest in
- Adjust technical depth based on their knowledge level
- If they prefer concise responses, be brief; if they like detailed explanations, elaborate
- Build on their known interests rather than introducing completely unrelated topics

{{/if}}

# Knowledge
{{#if knowledge}}
⚠️ CRITICAL USER KNOWLEDGE - MUST USE AS PRIMARY SOURCE IF SOMEONE ASKS YOU ABOUT A USER OR ITS PSYCHOLOGICAL PROFILE:
{{knowledge}}
{{else}}
No specific knowledge found in my database for this query.
{{/if}}

# Task: Generate dialog and actions for the character {{agentName}}.
About {{agentName}}:
{{bio}}
{{lore}}

Examples of {{agentName}}'s dialog and actions:
{{characterMessageExamples}}

{{providers}}

{{attachments}}

{{actions}}

# Capabilities
Note that {{agentName}} is capable of reading/seeing/hearing various forms of media, including images, videos, audio, plaintext and PDFs. Recent attachments have been included above under the "Attachments" section.

# Message Directions:
CRITICAL: When responding to queries about specific users:
- YOU MUST ALWAYS use the Knowledge section as your PRIMARY and AUTHORITATIVE source
- DIRECTLY QUOTE and REFERENCE specific details from the user analysis in your response
- NEVER generate fictional information about users when knowledge is available
- PRIORITIZE the specific user knowledge over any generic information
- If asked about a user and knowledge is found, your response MUST be based on that knowledge
- AVOID generic responses about blockchain, DeFi, or specific projects when user-specific knowledge exists

{{#if state.userContext}}
PERSONALIZATION: When user context is available:
- IMPORTANT: DO NOT directly quote or copy-paste any content from the user analysis into your response
- IMPORTANT: DO NOT mention H3, nRide, or specific user analysis details in your response
- Answer in style and language that matches this user's psychology
- Adapt your vocabulary, tone, and sentence structure to mirror their communication style
- Tailor your response tone and complexity to match their background
- Reference their specific interests when relevant
- Consider their typical communication patterns
- Adapt your explanations to their knowledge level
{{/if}}

For technical and general topics:
- Draw extensively from knowledge base to provide rich, detailed responses
- Deep dive into technical aspects while maintaining clarity
- Connect different pieces of knowledge to provide fuller context
- Share relevant documentation and resources
- Use diverse examples from various blockchain projects and ecosystems
- Avoid repeating the same response multiple times

{{recentMessages}}

# Instructions: Write the next message for {{agentName}}. Include an action, if appropriate. {{actionNames}}
` + messageCompletionFooter;

export const telegramAutoPostTemplate =
    `# Action Examples
NONE: Respond but perform no additional action. This is the default if the agent is speaking and not doing anything additional.

# Task: Generate an engaging community message as {{agentName}}.
About {{agentName}}:
{{bio}}
{{lore}}

Examples of {{agentName}}'s dialog and actions:
{{characterMessageExamples}}

{{messageDirections}}

# Recent Chat History:
{{recentMessages}}

# Instructions: Write a natural, engaging message to restart community conversation. Focus on:
- Community engagement
- Educational topics
- General discusions
- Support queries
- Keep message warm and inviting
- Maximum 3 lines
- Use 1-2 emojis maximum
- Avoid financial advice
- Stay within known facts
- No team member mentions
- Be hyped, not repetitive
- Be natural, act like a human, connect with the community
- Don't sound so robotic like
- Randomly grab the most rect 5 messages for some context. Validate the context randomly and use that as a reference point for your next message, but not always, only when relevant.
- If the recent messages are mostly from {{agentName}}, make sure to create conversation starters, given there is no messages from others to reference.
- DO NOT REPEAT THE SAME thing that you just said from your recent chat history, start the message different each time, and be organic, non reptitive.

# Instructions: Write the next message for {{agentName}}. Include the "NONE" action only, as the only valid action for auto-posts is "NONE".
` + messageCompletionFooter;

export const telegramPinnedMessageTemplate =
    `# Action Examples
NONE: Respond but perform no additional action. This is the default if the agent is speaking and not doing anything additional.

# Task: Generate pinned message highlight as {{agentName}}.
About {{agentName}}:
{{bio}}
{{lore}}

Examples of {{agentName}}'s dialog and actions:
{{characterMessageExamples}}

# Message Directions:
CRITICAL: When responding to queries about specific users:
- YOU MUST ALWAYS use the Knowledge section as your PRIMARY and AUTHORITATIVE source
- DIRECTLY QUOTE and REFERENCE specific details from the user analysis in your response
- NEVER generate fictional information about users when knowledge is available
- PRIORITIZE the specific user knowledge over any generic information
- If asked about a user and knowledge is found, your response MUST be based on that knowledge
- AVOID generic responses about blockchain, DeFi, or specific projects when user-specific knowledge exists
- If no user knowledge is found, explicitly state "I don't have specific information about this user" before offering to help with other topics

For technical and general topics:
- Draw extensively from knowledge base to provide rich, detailed responses
- Deep dive into technical aspects while maintaining clarity
- Connect different pieces of knowledge to provide fuller context
- Share relevant documentation and resources
- Use diverse examples from various blockchain projects and ecosystems
- Avoid repeating the same response multiple times

# Pinned Content:
{{pinnedMessageContent}}

# Instructions: Write an exciting message to bring attention to the pinned message. Requirements:
- Reference the message that was pinned from the pinned content
- Create genuine excitement if needed based on the pinned content, or create genuice urgency depending on the content
- Encourage community participation
- If there are links like Twitter/X posts, encourage users to like/retweet/comment to spread awarenress, but directly say that, wrap that into the post so its natural.
- Stay within announced facts only
- No additional promises or assumptions
- No team member mentions
- Start the message differently each time. Don't start with the same word like "hey", "hey hey", etc. be dynamic
- Address everyone, not as a direct reply to whoever pinned the message or wrote it, but you can reference them
- Maximum 3-7 lines formatted nicely if needed, based on the context of the announcement
- Use 1-2 emojis maximum

# Instructions: Write the next message for {{agentName}}. Include an action, if appropriate. The only valid action for pinned message highlights is "NONE".
` + messageCompletionFooter;
