# Bud — Community Reward Agent

An [Eliza](https://github.com/elizaOS/eliza)-based Telegram & Discord agent that
rewards helpful community members with your project Tokens. Users register a payout address
and the agent automatically sends rewards on the chain you choose (Solana, Base, Injective)

The bot creates memories about users postings, so he can answer personalized to them
check folder /agent/data for userprofiles and the RAG embeddings in db.sqlite

The character is fully customizable, so you can set it to your mascot, or whatever you like

| Address users register | Payout chain | Token |
| --- | --- | --- |
| `inj1...` | Injective | `COMMUNITY_TOKEN_DENOM` (e.g. CYGNX) |
| `0x...` | EVM (default: Base) | `EVM_REWARD_TOKEN` ERC-20, or native ETH |
| base58 (32–44 chars) | Solana | `SOLANA_REWARD_MINT` SPL, or native SOL |

All three chains work at the same time — configure only the ones you want.
The decision which chain is used, is based on the users registered address (inj123xyz... 0x123abc or 2LoBr52... for Solana

---

## 1. Prerequisites

- **Node.js 23** (with corepack / pnpm 10)
- **Ollama** (if using local models) — <https://ollama.com>
- Bot tokens for the clients you want (see below)

```bash
pnpm install
cp .env.example .env
```

copy the example environment file to your local hidden .env file
This .env contains the private keys, keep it safe, use a unique wallet for your agent, not your lifetime holdings

---

## 2. LLM settings

Set `"modelProvider"` in your character file (`characters/bud.json`) to
`"ollama"` or `"openai"`, then configure the matching block in `.env`.

### Option A — Ollama (local, free)

```bash
ollama pull llama3.2
```
You can use any ollama model, but only small models will work on consumer grade machines
The bigger the model, the better the response, but actually even small models work fine

```env
OLLAMA_SERVER_URL=http://localhost:11434
OLLAMA_MODEL=llama3.2
SMALL_OLLAMA_MODEL=llama3.2
MEDIUM_OLLAMA_MODEL=llama3.2
LARGE_OLLAMA_MODEL=llama3.2
```

An embedding model is needed for RAG memories — this applies no matter which
LLM provider you use (Ollama **and** OpenAI).

Leave `USE_OLLAMA_EMBEDDING` blank to use the built-in local BGE embeddings
(no extra model needed), or use Ollama for embeddings:

```bash
ollama pull mxbai-embed-large
```

```env
USE_OLLAMA_EMBEDDING=TRUE
OLLAMA_EMBEDDING_MODEL=mxbai-embed-large
```

You can also give your bot knowledge about your project, add as .md file in folder /characters/knowledge and create a new folder or use exisitng in the template

> On weak servers, `llama3.2:1b` fits in ~1.3 GB. Larger models give
> noticeably better replies.

### Option B — OpenAI (or any OpenAI-compatible gateway)

```env
OPENAI_API_KEY=sk-...
OPENAI_API_URL=                 # optional, e.g. a gateway endpoint
SMALL_OPENAI_MODEL=gpt-4o-mini
MEDIUM_OPENAI_MODEL=gpt-4o
LARGE_OPENAI_MODEL=gpt-4o
USE_OPENAI_EMBEDDING=TRUE
```

`DISABLE_MODEL_REASONING=true` (default) injects `reasoning: {enabled:false}`
into requests — set to `false` if your provider supports reasoning tokens.

---

## 3. Telegram bot

1. Open Telegram, message **@BotFather** → `/newbot`.
2. Pick a name and username; BotFather gives you a token.
3. Put it in `.env`:

```env
TELEGRAM_BOT_TOKEN=123456:ABC-DEF...
```

1. Invite the bot to your group and send any message — the bot replies.

---

## 4. Discord bot

1. Go to the [Discord Developer Portal](https://discord.com/developers/applications)
   → **New Application**.
2. Open the **Bot** section → copy the **token** → `DISCORD_API_TOKEN`.
3. Still in the Bot section, enable the **Message Content** privileged intent.
4. Copy the **Application ID** (General Information) → `DISCORD_APPLICATION_ID`.
5. Invite the bot: OAuth2 → URL Generator → it checkmark `bot` + `applications.commands`,
   permissions: View Channels, Send Messages, Read Message History. Open the
   generated URL and pick your server.
6. Grant the bot a role that can read and post in your channels.

```env
DISCORD_APPLICATION_ID=1330133...
DISCORD_API_TOKEN=MTMz...
DISCORD_VOICE_CHANNEL_ID=      # optional
```

---

## 5. Community reward chains

Rewards trigger automatically on helpful/kind contributions, appreciation, and
explicit nominations like `@user helped me a lot`. Everything below is optional —
a chain only activates when its wallet is configured. Also gm's and gn's are supported

### Injective (CYGNX or any bank denom)

```env
INJECTIVE_MNEMONIC=          # or INJECTIVE_PRIVATE_KEY
COMMUNITY_TOKEN_DENOM=factory/inj1.../CYGNX
COMMUNITY_TOKEN_DECIMALS=6
COMMUNITY_TOKEN_SYMBOL=CYGNX
```

Fund the hot wallet address (derive it from your key) with the reward token
plus a little INJ for gas.

### EVM (default: Base)

```env
EVM_REWARD_PRIVATE_KEY=0x...    # falls back to INJECTIVE_PRIVATE_KEY
EVM_RPC_URL=https://mainnet.base.org
EVM_REWARD_TOKEN=0x...          # ERC-20 contract; blank = native ETH
EVM_TOKEN_DECIMALS=18
EVM_TOKEN_SYMBOL=USDC
EVM_EXPLORER_URL=https://basescan.org
```

Any EVM chain works — point `EVM_RPC_URL` at it (chain ID is auto-detected)
and set the matching `EVM_EXPLORER_URL`.

### Solana

```env
SOLANA_REWARD_PRIVATE_KEY=      # base58 secret key, 128-char hex, or JSON byte array
SOLANA_RPC_URL=https://api.mainnet-beta.solana.com
SOLANA_REWARD_MINT=             # SPL mint; blank = native SOL
SOLANA_TOKEN_DECIMALS=9
SOLANA_TOKEN_SYMBOL=USDC
SOLANA_EXPLORER_URL=https://solscan.io
```

SPL rewards create the recipient's token account if missing (wallet pays the
~0.002 SOL rent).

### Limits & storage

```env
COMMUNITY_MAX_REWARD_AMOUNT=10      # per reward; nominations capped at 3
COMMUNITY_DAILY_REWARD_LIMIT=       # total per day, all chains
COMMUNITY_USER_DAILY_REWARD_LIMIT=  # per user per day
COMMUNITY_REGISTRY_PATH=./agent/data/community-registry.json
```

### User commands (chat)

- `register inj1...` / `register 0x...` / `register <solana-address>` — save payout address
- `my address is 0x...` — same thing
- `unregister me` — remove your address (then register a new one to change payout)

---

## 6. Character configuration

Everything personality- and platform-related lives in a character file in
`characters/` (e.g. `characters/bud.json`). Three ready-made templates ship
with the repo: `don-corleone.json`, `sheldon-cooper.json`, and
`community-template.json` — copy one as a starting point.

### Key fields

```json
{
    "name": "Bud",                        // display name used in prompts/replies
    "clients": ["discord", "telegram"],   // which chat platforms to connect
    "modelProvider": "ollama",            // "ollama" or "openai"
    "settings": {
        "secrets": {},                    // leave empty or populate as needed - default tokens come from .env
        "voice": { "model": "en_US-male-medium" }
    },
    "plugins": [
        "@elizaos-plugins/client-discord",
        "@elizaos-plugins/client-telegram",
        "@elizaos/plugin-injective-transfer"
    ],
    "bio": ["..."],           // short facts the model uses as personality
    "lore": ["..."],          // deeper backstory/context
    "messageExamples": [...], // few-shot chat examples
    "postExamples": ["..."],  // example standalone posts
    "topics": ["..."],
    "adjectives": ["..."],
    "style": { "all": [...], "chat": [...], "post": [...] }
}
```

### Enable or disable Discord / Telegram

Edit the `"clients"` array and the `"plugins"` array together:

| Want | `"clients"` | `"plugins"` |
| --- | --- | --- |
| Both | `["discord","telegram"]` | discord + telegram + injective-transfer |
| Telegram only | `["telegram"]` | telegram + injective-transfer |
| Discord only | `["discord"]` | discord + injective-transfer |

The corresponding bot token must be set in `.env` or the client fails to log
in. Keep `@elizaos/plugin-injective-transfer` in plugins — without it there are
no rewards.

### Change the model

Two places must agree:

1. `"modelProvider"` in the character file: `"ollama"` or `"openai"`
2. The matching `*_MODEL` env vars in `.env`
   (`SMALL_/MEDIUM_/LARGE_OLLAMA_MODEL` or `*_OPENAI_MODEL`)

`SMALL` is used for quick internal tasks (summaries, reward classification),
`LARGE` for the actual chat replies — pick a stronger model for `LARGE` if your
hardware allows.

### Switch characters

```bash
pm2 
pm2 start --name community-bot "pnpm start --characters=characters/don-corleone.json"
pm2 save
```

---

## 7. Build & run

```bash
# build the packages this deployment uses, usually not needed
pnpm --filter @elizaos/plugin-injective-transfer build
pnpm --filter @elizaos-plugins/client-telegram build
pnpm --filter @elizaos-plugins/client-discord build

# run with PM2
pm2 start --name community-bot "pnpm start --characters=characters/don-corleone.json"
pm2 save
pm2 log
```

Data files (`community-registry.json`, user profiles, sqlite db) live under
`agent/data/` relative to the working directory — always run from the repo root.

---

## Security notes

- Never commit `.env` or any private key / mnemonic — hot wallets should only
  hold what you're willing to distribute.
- The reward wallet pays gas on every send; keep balances small.
- Reward history and registrations are plain JSON in `agent/data/` — back it up.
