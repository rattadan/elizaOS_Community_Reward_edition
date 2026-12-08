import { getEmbeddingModelSettings, getEndpoint } from "./models.ts";
import { type IAgentRuntime, ModelProviderName } from "./types.ts";
import settings from "./settings.ts";
import elizaLogger from "./logger.ts";
import LocalEmbeddingModelManager from "./localembeddingManager.ts";

// Global request queue for Akash ChatAPI to prevent exceeding parallel request limits
class AkashRequestQueue {
  private queue: Array<() => Promise<any>> = [];
  private running = 0;
  private maxParallel = 2; // Keep one below the API limit of 3
  
  constructor() {
    elizaLogger.info("Initialized Akash ChatAPI request queue with max parallel requests: " + this.maxParallel);
  }
  
  async add<T>(fn: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      this.queue.push(async () => {
        try {
          this.running++;
          const result = await fn();
          resolve(result);
          return result;
        } catch (error) {
          reject(error);
          throw error;
        } finally {
          this.running--;
          this.processQueue();
        }
      });
      
      this.processQueue();
    });
  }
  
  private processQueue() {
    if (this.queue.length === 0) return;
    
    while (this.queue.length > 0 && this.running < this.maxParallel) {
      const task = this.queue.shift();
      if (task) {
        task().catch(err => {
          elizaLogger.error(`Error in Akash request queue task: ${err}`);
        });
      }
    }
  }
}

// Create a singleton instance
const akashRequestQueue = new AkashRequestQueue();

interface EmbeddingOptions {
    model: string;
    endpoint: string;
    apiKey?: string;
    length?: number;
    isOllama?: boolean;
    dimensions?: number;
    provider?: string;
}

export const EmbeddingProvider = {
    OpenAI: "OpenAI",
    Ollama: "Ollama",
    GaiaNet: "GaiaNet",
    Heurist: "Heurist",
    BGE: "BGE",
    AkashChatAPI: "AkashChatAPI",
} as const;

export type EmbeddingProviderType =
    (typeof EmbeddingProvider)[keyof typeof EmbeddingProvider];

export type EmbeddingConfig = {
    readonly dimensions: number;
    readonly model: string;
    readonly provider: EmbeddingProviderType;
};

export const getEmbeddingConfig = (): EmbeddingConfig => ({
    dimensions:
        settings.USE_OPENAI_EMBEDDING?.toLowerCase() === "true"
            ? getEmbeddingModelSettings(ModelProviderName.OPENAI).dimensions
            : settings.USE_OLLAMA_EMBEDDING?.toLowerCase() === "true"
              ? getEmbeddingModelSettings(ModelProviderName.OLLAMA)?.dimensions || 1536
              : settings.USE_AKASH_EMBEDDING?.toLowerCase() === "true"
                ? getEmbeddingModelSettings(ModelProviderName.AKASH_CHAT_API)?.dimensions || 1536
                : settings.USE_GAIANET_EMBEDDING?.toLowerCase() === "true"
                  ? getEmbeddingModelSettings(ModelProviderName.GAIANET)
                        .dimensions
                  : settings.USE_HEURIST_EMBEDDING?.toLowerCase() === "true"
                    ? getEmbeddingModelSettings(ModelProviderName.HEURIST)
                          .dimensions
                    : 384, // BGE
    model:
        settings.USE_OPENAI_EMBEDDING?.toLowerCase() === "true"
            ? getEmbeddingModelSettings(ModelProviderName.OPENAI).name
            : settings.USE_OLLAMA_EMBEDDING?.toLowerCase() === "true"
              ? getEmbeddingModelSettings(ModelProviderName.OLLAMA)?.name || settings.OLLAMA_EMBEDDING_MODEL || "mxbai-embed-large"
              : settings.USE_AKASH_EMBEDDING?.toLowerCase() === "true"
                ? getEmbeddingModelSettings(ModelProviderName.AKASH_CHAT_API).name || settings.AKASH_EMBEDDING_MODEL || "text-embedding-ada-002"
                : settings.USE_GAIANET_EMBEDDING?.toLowerCase() === "true"
                  ? getEmbeddingModelSettings(ModelProviderName.GAIANET).name
                  : settings.USE_HEURIST_EMBEDDING?.toLowerCase() === "true"
                    ? getEmbeddingModelSettings(ModelProviderName.HEURIST).name
                    : settings.BGE_MODEL_VARIANT || "BGE-small-en-v1.5",
    provider:
        settings.USE_OPENAI_EMBEDDING?.toLowerCase() === "true"
            ? EmbeddingProvider.OpenAI
            : settings.USE_OLLAMA_EMBEDDING?.toLowerCase() === "true"
              ? EmbeddingProvider.Ollama
              : settings.USE_AKASH_EMBEDDING?.toLowerCase() === "true"
                ? EmbeddingProvider.AkashChatAPI
                : settings.USE_GAIANET_EMBEDDING?.toLowerCase() === "true"
                  ? EmbeddingProvider.GaiaNet
                  : settings.USE_HEURIST_EMBEDDING?.toLowerCase() === "true"
                    ? EmbeddingProvider.Heurist
                    : EmbeddingProvider.BGE,
});

async function getRemoteEmbedding(
    input: string,
    options: EmbeddingOptions
): Promise<number[]> {
    // Normalize endpoint URL to ensure no double slashes
    let baseEndpoint = options.endpoint;
    if (baseEndpoint.endsWith("/")) {
        baseEndpoint = baseEndpoint.slice(0, -1); // Remove trailing slash
    }
    
    // Ensure endpoint ends with /v1 for OpenAI-compatible APIs (incl. Ollama)
    if (!baseEndpoint.endsWith("/v1")) {
        baseEndpoint = `${baseEndpoint}/v1`;
    }

    // Construct full URL with no double slashes
    const isAkashChatAPI = options.endpoint.includes("akash");
    const fullUrl = `${baseEndpoint}/embeddings`;
    
    // Sanitize input for Akash ChatAPI to prevent potential issues
    let sanitizedInput = input;
    if (isAkashChatAPI && sanitizedInput) {
        // Limit input length to 8000 chars to prevent potential issues
        const maxLength = 8000;
        if (sanitizedInput.length > maxLength) {
            elizaLogger.warn(`Truncating Akash embedding input from ${sanitizedInput.length} to ${maxLength} characters`);
            sanitizedInput = sanitizedInput.slice(0, maxLength);
        }
        
        // Remove any potentially problematic characters
        sanitizedInput = sanitizedInput.replace(/[\x00-\x09\x0B-\x0C\x0E-\x1F\x7F-\x9F]/g, '');
    }
    
    // Create request options
    const requestOptions = {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            ...(options.apiKey ? { Authorization: `Bearer ${options.apiKey}` } : {}),
        },
        body: JSON.stringify(
            isAkashChatAPI
                ? {
                      input: sanitizedInput,
                      model: options.model,
                      encoding_format: "float",
                  }
                : {
                      input: sanitizedInput,
                      model: options.model,
                      dimensions: options.dimensions || options.length || getEmbeddingConfig().dimensions,
                  }
        ),
    };
    
    // Define the actual request function
    const performRequest = async (): Promise<number[]> => {
        // Add a small delay for Akash requests to prevent rate limiting
        if (isAkashChatAPI) {
            await new Promise(resolve => setTimeout(resolve, 800)); // 800ms delay
        }
        
        // Implement retry logic with exponential backoff for rate limiting
        let retries = 0;
        const maxRetries = isAkashChatAPI ? 3 : 1; // More retries for Akash due to rate limiting
        const baseDelay = isAkashChatAPI ? 1000 : 1000; // Base delay in ms
        let responseObj: Response;
        
        while (true) {
            try {
                responseObj = await fetch(fullUrl, requestOptions);

                if (!responseObj.ok) {
                    const responseText = await responseObj.text();
                    const isRateLimited = responseObj.status === 429;
                    
                    // Log the error
                    elizaLogger.error(`Embedding API Error: ${JSON.stringify({
                        status: responseObj.status,
                        statusText: responseObj.statusText,
                        url: fullUrl,
                        model: options.model,
                        inputLength: sanitizedInput?.length,
                        responseText: responseText,
                        retry: retries < maxRetries && isRateLimited ? `Will retry (${retries + 1}/${maxRetries})` : 'No more retries'
                    })}`);
                    
                    // If we hit rate limiting and have retries left, wait and try again
                    if (isRateLimited && retries < maxRetries) {
                        retries++;
                        const delay = baseDelay * Math.pow(2, retries - 1); // Exponential backoff
                        elizaLogger.warn(`Rate limited by embedding API, retrying in ${delay}ms (attempt ${retries}/${maxRetries})`);
                        await new Promise(resolve => setTimeout(resolve, delay));
                        continue;
                    }
                    
                    throw new Error(
                        `Embedding API Error: ${responseObj.status} ${responseObj.statusText}`
                    );
                }
                
                // If we get here, the request was successful
                break;
            } catch (error) {
                // If it's a network error and we have retries left, try again
                if (error.name === 'TypeError' && retries < maxRetries) {
                    retries++;
                    const delay = baseDelay * Math.pow(2, retries - 1);
                    elizaLogger.warn(`Network error with embedding API, retrying in ${delay}ms (attempt ${retries}/${maxRetries})`);
                    await new Promise(resolve => setTimeout(resolve, delay));
                    continue;
                }
                throw error;
            }
        }
        
        // Parse the response based on provider
        if (isAkashChatAPI) {
            interface AkashEmbeddingResponse {
                data: Array<number[]>;
            }
            
            try {
                const data: AkashEmbeddingResponse = await responseObj.json();
                if (!data?.data?.[0] || !Array.isArray(data?.data?.[0])) {
                    elizaLogger.warn(`Akash embedding response missing data array: ${JSON.stringify(data)}`);
                    return getEmbeddingZeroVector();
                }
                return data.data[0];
            } catch (error) {
                elizaLogger.error(`Failed to parse Akash embedding response: ${error}`);
                return getEmbeddingZeroVector();
            }
        } else {
            interface EmbeddingResponse {
                data: Array<{ embedding: number[] }>;
            }

            const data: EmbeddingResponse = await responseObj.json();
            return data?.data?.[0]?.embedding || getEmbeddingZeroVector();
        }
    };
    
    try {
        // For Akash requests, use the queue to manage parallel requests
        if (isAkashChatAPI) {
            return await akashRequestQueue.add(performRequest);
        } else {
            // For non-Akash requests, proceed normally
            return await performRequest();
        }
    } catch (e) {
        elizaLogger.error(`Full error details: ${e}`);
        throw e;
    }
}

export function getEmbeddingType(runtime: IAgentRuntime): "local" | "remote" {
    const isNode =
        typeof process !== "undefined" &&
        process.versions != null &&
        process.versions.node != null;

    // Use local embedding if:
    // - Running in Node.js
    // - Not using OpenAI provider
    // - Not forcing OpenAI embeddings
    const isLocal =
        isNode &&
        runtime.character.modelProvider !== ModelProviderName.OPENAI &&
        runtime.character.modelProvider !== ModelProviderName.GAIANET &&
        runtime.character.modelProvider !== ModelProviderName.HEURIST &&
        !settings.USE_OPENAI_EMBEDDING;

    return isLocal ? "local" : "remote";
}

export function getEmbeddingZeroVector(): number[] {
    let embeddingDimension = 384; // Default BGE dimension

    if (settings.USE_OPENAI_EMBEDDING?.toLowerCase() === "true") {
        const openaiSettings = getEmbeddingModelSettings(ModelProviderName.OPENAI);
        if (openaiSettings?.dimensions) {
            embeddingDimension = openaiSettings.dimensions;
        }
    } else if (settings.USE_OLLAMA_EMBEDDING?.toLowerCase() === "true") {
        const ollamaSettings = getEmbeddingModelSettings(ModelProviderName.OLLAMA);
        if (ollamaSettings?.dimensions) {
            embeddingDimension = ollamaSettings.dimensions;
        }
    } else if (settings.USE_GAIANET_EMBEDDING?.toLowerCase() === "true") {
        const gaianetSettings = getEmbeddingModelSettings(ModelProviderName.GAIANET);
        if (gaianetSettings?.dimensions) {
            embeddingDimension = gaianetSettings.dimensions;
        }
    } else if (settings.USE_HEURIST_EMBEDDING?.toLowerCase() === "true") {
        const heuristSettings = getEmbeddingModelSettings(ModelProviderName.HEURIST);
        if (heuristSettings?.dimensions) {
            embeddingDimension = heuristSettings.dimensions;
        }
    }

    // Ensure we always have a valid dimension count
    if (!embeddingDimension || embeddingDimension <= 0) {
        embeddingDimension = 384; // Default to BGE dimension
    }

    return Array(embeddingDimension).fill(0);
}

/**
 * Gets embeddings from a remote API endpoint.  Falls back to local BGE/384
 *
 * @param {string} input - The text to generate embeddings for
 * @param {EmbeddingOptions} options - Configuration options including:
 *   - model: The model name to use
 *   - endpoint: Base API endpoint URL
 *   - apiKey: Optional API key for authentication
 *   - isOllama: Whether this is an Ollama endpoint
 *   - dimensions: Desired embedding dimensions
 * @param {IAgentRuntime} runtime - The agent runtime context
 * @returns {Promise<number[]>} Array of embedding values
 * @throws {Error} If the API request fails
 */

export async function embed(runtime: IAgentRuntime, input: string) {
    elizaLogger.debug(`Embedding request: ${JSON.stringify({
        modelProvider: runtime.character.modelProvider,
        useOpenAI: process.env.USE_OPENAI_EMBEDDING,
        input: input?.slice(0, 50) + "...",
        inputType: typeof input,
        inputLength: input?.length,
        isString: typeof input === "string",
        isEmpty: !input,
    })}`);

    // Validate input
    if (!input || typeof input !== "string" || input.trim().length === 0) {
        elizaLogger.warn(`Invalid embedding input: ${JSON.stringify({
            input,
            type: typeof input,
            length: input?.length,
        })}`);
        return getEmbeddingZeroVector(); // Return zero vector instead of empty array
    }

    // Check cache first
    const cachedEmbedding = await retrieveCachedEmbedding(runtime, input);
    if (cachedEmbedding) return cachedEmbedding;

    const config = getEmbeddingConfig();
    const isNode = typeof process !== "undefined" && process.versions?.node;

    // Determine which embedding path to use
    if (config.provider === EmbeddingProvider.OpenAI) {
        return await getRemoteEmbedding(input, {
            model: config.model,
            endpoint: settings.OPENAI_API_URL?.replace('/v1', '/api') || settings.OLLAMA_API_ENDPOINT || "https://api.openai.com/v1",
            apiKey: settings.OPENAI_API_KEY,
            dimensions: config.dimensions,
        });
    }

    if (config.provider === EmbeddingProvider.Ollama) {
        return await getRemoteEmbedding(input, {
            model: config.model,
            endpoint: settings.OLLAMA_API_ENDPOINT || settings.OLLAMA_SERVER_URL || "https://cloud.ollama.com",
            apiKey: settings.OLLAMA_API_KEY,
            isOllama: true,
            dimensions: config.dimensions,
        });
    }

    if (config.provider === EmbeddingProvider.AkashChatAPI) {
        try {
            return await getRemoteEmbedding(input, {
                model: config.model,
                endpoint:
                    runtime.character.modelEndpointOverride ||
                    getEndpoint(ModelProviderName.AKASH_CHAT_API) || 
                    settings.AKASH_CHATAPI_URL || 
                    "https://chatapi.akash.network/api/v1",
                apiKey: settings.AKASH_CHATAPI_API_KEY || runtime.token,
                dimensions: config.dimensions,
            });
        } catch (error) {
            elizaLogger.error(`Akash ChatAPI embedding failed: ${error}`);
            
            // Try fallback to local embedding if available
            if (isNode) {
                elizaLogger.warn("Falling back to local embedding after Akash failure");
                try {
                    return await getLocalEmbedding(input);
                } catch (localError) {
                    elizaLogger.error(`Local embedding fallback also failed: ${localError}`);
                }
            }
            
            // Last resort: return zero vector
            elizaLogger.warn("All embedding methods failed, returning zero vector");
            return getEmbeddingZeroVector();
        }
    }

    if (config.provider == EmbeddingProvider.GaiaNet) {
        return await getRemoteEmbedding(input, {
            model: config.model,
            endpoint:
                runtime.character.modelEndpointOverride ||
                getEndpoint(ModelProviderName.GAIANET) ||
                settings.SMALL_GAIANET_SERVER_URL ||
                settings.MEDIUM_GAIANET_SERVER_URL ||
                settings.LARGE_GAIANET_SERVER_URL,
            apiKey: settings.GAIANET_API_KEY || runtime.token,
            dimensions: config.dimensions,
        });
    }

    if (config.provider === EmbeddingProvider.Heurist) {
        return await getRemoteEmbedding(input, {
            model: config.model,
            endpoint: getEndpoint(ModelProviderName.HEURIST),
            apiKey: runtime.token,
            dimensions: config.dimensions,
        });
    }

    // BGE - try local first if in Node
    if (isNode) {
        try {
            return await getLocalEmbedding(input);
        } catch (error) {
            elizaLogger.warn(
                `Local embedding failed, falling back to remote: ${error}`
            );
        }
    }

    // Fallback to remote override
    return await getRemoteEmbedding(input, {
        model: config.model,
        endpoint:
            runtime.character.modelEndpointOverride ||
            getEndpoint(runtime.character.modelProvider),
        apiKey: runtime.token,
        dimensions: config.dimensions,
    });

    async function getLocalEmbedding(input: string): Promise<number[]> {
        elizaLogger.debug("DEBUG - Inside getLocalEmbedding function");

        try {
            const embeddingManager = LocalEmbeddingModelManager.getInstance();
            return await embeddingManager.generateEmbedding(input);
        } catch (error) {
            elizaLogger.error(`Local embedding failed: ${error}`);
            throw error;
        }
    }

    async function retrieveCachedEmbedding(
        runtime: IAgentRuntime,
        input: string
    ) {
        if (!input) {
            elizaLogger.log("No input to retrieve cached embedding for");
            return null;
        }

        const similaritySearchResult =
            await runtime.messageManager.getCachedEmbeddings(input);
        if (similaritySearchResult.length > 0) {
            return similaritySearchResult[0].embedding;
        }
        return null;
    }
}
