import fs from 'fs';
import path from 'path';
import { elizaLogger } from "@elizaos/core";

/**
 * Debug utility to log LLM prompts and responses to a file
 */
export const debugLLM = {
  /**
   * Log prompt and response to a file
   * @param prompt The prompt sent to the LLM
   * @param response The response received from the LLM
   */
  log(prompt: string, response: string): void {
    if ((process.env.LLM_DEBUG_LOG || "").toLowerCase() !== "true") {
      return;
    }
    try {
      const logDir = path.join(process.cwd(), 'logs');
      
      // Create logs directory if it doesn't exist
      if (!fs.existsSync(logDir)) {
        fs.mkdirSync(logDir, { recursive: true });
      }
      
      const timestamp = new Date().toISOString().replace(/:/g, '-');
      const logFile = path.join(logDir, `llm-debug-${timestamp}.log`);
      
      const content = `
=== PROMPT ===
${prompt}

=== RESPONSE ===
${response}
`;
      
      fs.writeFileSync(logFile, content);
      elizaLogger.info(`LLM debug log written to: ${logFile}`);
    } catch (error) {
      elizaLogger.error('Error writing LLM debug log:', error);
    }
  },
  
  /**
   * Log prompt and response to console
   * @param prompt The prompt sent to the LLM
   * @param response The response received from the LLM
   */
  console(prompt: string, response: string): void {
    console.log('\n\n=== LLM DEBUG: PROMPT ===');
    console.log(prompt);
    console.log('\n=== LLM DEBUG: RESPONSE ===');
    console.log(response);
    console.log('\n');
  }
};
