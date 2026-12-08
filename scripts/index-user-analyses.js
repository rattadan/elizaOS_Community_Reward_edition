#!/usr/bin/env node

/**
 * Script to manually index user analysis files into RAG knowledge database
 * Run: node scripts/index-user-analyses.js
 */

import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import fs from 'fs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

console.log('🔄 Starting user analysis indexing...');

const userAnalysesPath = join(__dirname, '../characters/knowledge/linus/user_analyses_md');

// Check if directory exists
if (!fs.existsSync(userAnalysesPath)) {
    console.error('❌ Directory not found:', userAnalysesPath);
    process.exit(1);
}

// Count files
const files = fs.readdirSync(userAnalysesPath).filter(f => f.endsWith('.md'));
console.log(`📁 Found ${files.length} user analysis files`);

console.log('\n⚠️  To index these files:');
console.log('1. Stop the agent: pm2 stop eliza-linus');
console.log('2. Clear existing knowledge: rm -rf data/db.sqlite (backup first!)');
console.log('3. Restart agent: pm2 start eliza-linus');
console.log('\nThe agent will automatically index all files in characters/knowledge/linus/ on startup.');
console.log('\n💡 Or use the runtime API to add files dynamically without restart.');
