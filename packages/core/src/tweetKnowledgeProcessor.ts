import fs from 'fs';
import path from 'path';
import { elizaLogger } from './logger';

/**
 * Interface for a tweet knowledge category
 */
export interface TweetKnowledgeCategory {
  name: string;
  keywords: string[];
  path: string;
  isFolder: boolean;
}

/**
 * Interface for tweet knowledge processing configuration
 */
export interface TweetKnowledgeProcessingConfig {
  enabled: boolean;
  intervalHours: number;
  categories: TweetKnowledgeCategory[];
}

/**
 * Processes knowledge files or folders for tweet categorization
 */
export class TweetKnowledgeProcessor {
  private config: TweetKnowledgeProcessingConfig;
  private knowledgeCache: Map<string, { content: string; timestamp: number }> = new Map();
  private CACHE_TTL_MS = 30 * 60 * 1000; // 30 minutes

  constructor(config: TweetKnowledgeProcessingConfig) {
    this.config = config;
  }

  /**
   * Gets knowledge content for a specific category
   * @param categoryName The name of the category
   * @returns The knowledge content as a string
   */
  public async getKnowledgeForCategory(categoryName: string): Promise<string> {
    const category = this.config.categories.find(c => c.name === categoryName);
    if (!category) {
      throw new Error(`Category ${categoryName} not found`);
    }

    return this.getContentForPath(category.path, category.isFolder);
  }

  /**
   * Gets all knowledge content across all categories
   * @returns An object mapping category names to their content
   */
  public async getAllKnowledge(): Promise<Record<string, string>> {
    const result: Record<string, string> = {};
    
    for (const category of this.config.categories) {
      try {
        result[category.name] = await this.getContentForPath(category.path, category.isFolder);
      } catch (error) {
        elizaLogger.error(`Error getting knowledge for category ${category.name}:`, error);
      }
    }

    return result;
  }

  /**
   * Gets content for a file or folder path
   * @param pathStr The path to the file or folder
   * @param isFolder Whether the path is a folder
   * @returns The content as a string
   */
  private async getContentForPath(pathStr: string, isFolder: boolean): Promise<string> {
    // Check cache first
    const cacheKey = pathStr;
    const cached = this.knowledgeCache.get(cacheKey);
    const now = Date.now();

    if (cached && now - cached.timestamp < this.CACHE_TTL_MS) {
      return cached.content;
    }

    let content = '';

    try {
      if (isFolder) {
        content = await this.readFolderContent(pathStr);
      } else {
        content = await this.readFileContent(pathStr);
      }

      // Update cache
      this.knowledgeCache.set(cacheKey, {
        content,
        timestamp: now
      });

      return content;
    } catch (error) {
      elizaLogger.error(`Error reading content from ${pathStr}:`, error);
      throw error;
    }
  }

  /**
   * Reads content from a file
   * @param filePath The path to the file
   * @returns The file content as a string
   */
  private async readFileContent(filePath: string): Promise<string> {
    return fs.promises.readFile(filePath, 'utf-8');
  }

  /**
   * Reads content from all markdown files in a folder and its subfolders
   * @param folderPath The path to the folder
   * @returns The combined content of all markdown files
   */
  private async readFolderContent(folderPath: string): Promise<string> {
    const allContent: string[] = [];
    
    // Read all files in the folder recursively
    await this.readFolderRecursive(folderPath, allContent);
    
    return allContent.join('\n\n---\n\n');
  }

  /**
   * Recursively reads markdown files from a folder and its subfolders
   * @param folderPath The path to the folder
   * @param contentArray Array to store content in
   */
  private async readFolderRecursive(folderPath: string, contentArray: string[]): Promise<void> {
    const entries = await fs.promises.readdir(folderPath, { withFileTypes: true });
    
    for (const entry of entries) {
      const entryPath = path.join(folderPath, entry.name);
      
      if (entry.isDirectory()) {
        // Recursively process subdirectories
        await this.readFolderRecursive(entryPath, contentArray);
      } else if (entry.isFile() && entry.name.endsWith('.md')) {
        // Process markdown files
        try {
          const content = await this.readFileContent(entryPath);
          contentArray.push(`# From file: ${entry.name}\n\n${content}`);
        } catch (error) {
          elizaLogger.error(`Error reading file ${entryPath}:`, error);
        }
      }
    }
  }

  /**
   * Categorizes a tweet based on its content
   * @param tweetContent The content of the tweet
   * @returns The matching category names
   */
  public categorize(tweetContent: string): string[] {
    const matchingCategories: string[] = [];
    const lowercaseContent = tweetContent.toLowerCase();

    for (const category of this.config.categories) {
      // Check if any keyword matches
      if (category.keywords.some(keyword => lowercaseContent.includes(keyword.toLowerCase()))) {
        matchingCategories.push(category.name);
      }
    }

    return matchingCategories;
  }
}

/**
 * Creates a TweetKnowledgeProcessor from a character configuration
 * @param characterConfig The character configuration object
 * @returns A TweetKnowledgeProcessor instance or null if not configured
 */
export function createTweetKnowledgeProcessor(characterConfig: any): TweetKnowledgeProcessor | null {
  if (!characterConfig?.tweetKnowledgeProcessing?.enabled) {
    return null;
  }

  // Handle both old and new configuration formats
  const categories = characterConfig.tweetKnowledgeProcessing.categories.map((category: any) => {
    // Convert old format to new format if needed
    if (category.file && !category.path) {
      return {
        name: category.name,
        keywords: category.keywords,
        path: category.file,
        isFolder: false
      };
    }
    return category;
  });

  const config: TweetKnowledgeProcessingConfig = {
    enabled: characterConfig.tweetKnowledgeProcessing.enabled,
    intervalHours: characterConfig.tweetKnowledgeProcessing.intervalHours,
    categories
  };

  return new TweetKnowledgeProcessor(config);
}
