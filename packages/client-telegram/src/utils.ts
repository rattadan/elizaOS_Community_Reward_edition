export function cosineSimilarity(
    text1: string,
    text2: string,
    text3?: string
): number {
    const preprocessText = (text: string) =>
        text
            .toLowerCase()
            .replace(/[^\w\s'_-]/g, " ")
            .replace(/\s+/g, " ")
            .trim();

    const getWords = (text: string) => {
        return text.split(" ").filter((word) => word.length > 1);
    };

    const words1 = getWords(preprocessText(text1));
    const words2 = getWords(preprocessText(text2));
    const words3 = text3 ? getWords(preprocessText(text3)) : [];

    const freq1: { [key: string]: number } = {};
    const freq2: { [key: string]: number } = {};
    const freq3: { [key: string]: number } = {};

    words1.forEach((word) => (freq1[word] = (freq1[word] || 0) + 1));
    words2.forEach((word) => (freq2[word] = (freq2[word] || 0) + 1));
    if (words3.length) {
        words3.forEach((word) => (freq3[word] = (freq3[word] || 0) + 1));
    }

    const uniqueWords = new Set([
        ...Object.keys(freq1),
        ...Object.keys(freq2),
        ...(words3.length ? Object.keys(freq3) : []),
    ]);

    let dotProduct = 0;
    let magnitude1 = 0;
    let magnitude2 = 0;
    let magnitude3 = 0;

    uniqueWords.forEach((word) => {
        const val1 = freq1[word] || 0;
        const val2 = freq2[word] || 0;
        const val3 = freq3[word] || 0;

        if (words3.length) {
            // For three-way, calculate pairwise similarities
            const sim12 = val1 * val2;
            const sim23 = val2 * val3;
            const sim13 = val1 * val3;

            // Take maximum similarity between any pair
            dotProduct += Math.max(sim12, sim23, sim13);
        } else {
            dotProduct += val1 * val2;
        }

        magnitude1 += val1 * val1;
        magnitude2 += val2 * val2;
        if (words3.length) {
            magnitude3 += val3 * val3;
        }
    });

    magnitude1 = Math.sqrt(magnitude1);
    magnitude2 = Math.sqrt(magnitude2);
    magnitude3 = words3.length ? Math.sqrt(magnitude3) : 1;

    if (
        magnitude1 === 0 ||
        magnitude2 === 0 ||
        (words3.length && magnitude3 === 0)
    )
        return 0;

    // For two texts, use original calculation
    if (!words3.length) {
        return dotProduct / (magnitude1 * magnitude2);
    }

    // For three texts, use max magnitude pair to maintain scale
    const maxMagnitude = Math.max(
        magnitude1 * magnitude2,
        magnitude2 * magnitude3,
        magnitude1 * magnitude3
    );

    return dotProduct / maxMagnitude;
}

export function escapeMarkdown(text: string): string {
    // Don't escape if it's a code block
    if (text.startsWith("```") && text.endsWith("```")) {
        return text;
    }

    // Split the text by code blocks
    const parts = text.split(/(```[\s\S]*?```)/g);

    return parts
        .map((part, index) => {
            // If it's a code block (odd indices in the split result will be code blocks)
            if (index % 2 === 1) {
                return part;
            }
            // For regular text, only escape characters that need escaping in Markdown
            return (
                part
                    // First preserve any intended inline code spans
                    .replace(/`.*?`/g, (match) => match)
                    // Then only escape the minimal set of special characters that need escaping in Markdown mode
                    .replace(/([*_`\\])/g, "\\$1")
            );
        })
        .join("");
}

/**
 * Splits a message into chunks that fit within Telegram's message length limit
 */
export function splitMessage(text: string, maxLength = 4096): string[] {
    const chunks: string[] = [];
    let currentChunk = "";

    const lines = text.split("\n");
    for (const line of lines) {
        if (currentChunk.length + line.length + 1 <= maxLength) {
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
 * Tests the username search functionality in the RAG knowledge system
 * This function can be called from the Telegram client to test if a username
 * can be found in the user_analyses_md folder
 * 
 * @param runtime The agent runtime instance
 * @param username The username to search for
 * @param showFullContent Whether to show the full content of the found file
 * @returns A formatted string with the search results or an object with summary and full content
 */
export async function testUsernameSearch(runtime: any, username: string, showFullContent: boolean = false): Promise<string | { summary: string, fullContent: string }> {
    try {
        if (!runtime.ragKnowledgeManager) {
            return "Error: RAG Knowledge Manager not available in runtime";
        }

        // Try direct username lookup first
        const directResult = await runtime.ragKnowledgeManager.findUserByUsername(username);
        
        // Then try through getKnowledge
        const knowledgeResults = await runtime.ragKnowledgeManager.getKnowledge({ 
            query: username,
            limit: 3
        });
        
        // Format the results
        let resultText = `🔍 Search results for username: "${username}"\n\n`;
        
        if (directResult) {
            const usernameDisplay = directResult.content.metadata?.username || 'Unknown';
            resultText += `✅ Direct lookup found user: ${usernameDisplay}\n`;
            resultText += `   Similarity score: ${directResult.similarity}\n`;
            resultText += `   Source: ${directResult.content.metadata?.source || 'Unknown'}\n\n`;
            
            // Add content preview or full content
            if (showFullContent) {
                // For full content, we'll return it separately to avoid message size limits
                resultText += `Full content follows in separate message(s):\n\n`;
                return {
                    summary: resultText,
                    fullContent: directResult.content.text
                } as any; // Return both summary and full content
            } else {
                const contentPreview = directResult.content.text.substring(0, 200) + "...";
                resultText += `Content preview:\n${contentPreview}\n\n`;
            }
        } else {
            resultText += `❌ Direct username lookup found no results\n\n`;
        }
        
        if (knowledgeResults.length > 0) {
            resultText += `✅ Knowledge search found ${knowledgeResults.length} results:\n`;
            knowledgeResults.forEach((result: any, i: number) => {
                const resultName = result.content.metadata?.username || 
                                   result.content.metadata?.source || 
                                   `Result ${i+1}`;
                resultText += `   ${i+1}. ${resultName} (score: ${result.similarity})\n`;
            });
        } else {
            resultText += `❌ Knowledge search found no results\n`;
        }
        
        return resultText;
    } catch (error) {
        return `Error testing username search: ${error}`; // Return string for errors
    }
}
