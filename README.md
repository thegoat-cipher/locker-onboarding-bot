# Locker Onboarding Bot

DM onboarding flow: collects a Roblox username, a unique codename, a Cover Face ID, hair and glasses, then posts a formatted locker message to a Forum channel and renames the member.

## Setup

1. Install dependencies (Node 18.17+):
   ```
   npm install
   ```
2. Copy `.env.example` to `.env` and fill in `DISCORD_TOKEN` and `LOCKER_CHANNEL_ID`. Optional: `GUILD_ID` (instant slash command registration), `ONBOARDING_ROLE_ID` (require a role to onboard), `SESSION_COOLDOWN_SECONDS` (default 60), `DEFAULT_MAXHEALTH` (default 100).
3. In the Discord Developer Portal → your app → **Bot**:
   - Enable **Server Members Intent** (privileged) — the only privileged intent needed. `Message Content` is no longer used (the bot has no prefix commands; slash commands arrive over interactions).
4. Invite the bot with the `bot` + `applications.commands` scopes (`bot` includes `applications.commands` automatically; re-authorize with the link in the portal if you installed it before commands existed) and these permissions:
   - View Channels
   - Send Messages
   - Create Public Threads / Send Messages in Threads (the bot creates and updates forum posts)
   - Manage Nicknames (must be **above** the target member's highest role)
   - Manage Threads (only needed to update/unarchive an older locker post on redo)
5. Start:
   ```
   npm start
   ```
   On ready the bot registers its slash commands: in the guild set by `GUILD_ID` (instant) or globally (Discord can take up to 1 hour to show global commands).

## Commands

| Command | What it does |
|---|---|
| `/setup` | Ephemeral reply telling you to check your DMs, then starts (or redoes) the DM onboarding flow. Redoing updates the existing forum post instead of creating a duplicate. Requires `ONBOARDING_ROLE_ID` if configured. Enforces role/cooldown/active-session/DM checks and replies ephemerally with the reason if blocked. |
| `/cancel` | Aborts your in-progress DM setup immediately (also removes the dropdown menus). Works in the middle of any step, including while waiting for text or a select menu. |
| `/locker` | Ephemeral summary of your locker: codename, Roblox username, link to your forum post, last updated time. |

Notes:
- Slash commands are guild-only (`contexts: [GUILD]`) and ephemeral replies keep channels clean and avoid ping abuse.
- New members are DM'd automatically on join (skipped if `ONBOARDING_ROLE_ID` is set and they don't have the role yet).
- Typing `cancel` at any DM step (including the dropdown steps) also stops the flow. 2 minutes of inactivity per step times out the flow.
- Each step allows 5 attempts (invalid input or already-taken codename), then the session aborts and the user can retry after the cooldown (`SESSION_COOLDOWN_SECONDS`, default 60s).
- Only one bot instance can run at a time (`bot.lock`).
- Intents: `Guilds`, `GuildMembers`, `DirectMessages` only — least privilege, no message content.

## Files

- `index.js` — bot
- `codenames.json` — created on first successful onboarding; maps user ID → `{ userId, codename, robloxUser, faceId, hair, glasses, threadId, lockerSha256, updatedAt }`
- `audit.log` — append-only JSONL event log (onboarding started/blocked/completed/cancelled/timeout/aborted/failed, `/cancel` requests, command registration, command failures, bot ready/login) with content hash; rotates to `audit.log.1` at 5 MB
- `bot.lock` — single-instance PID lock (auto-removed on exit)
- `.env` — secrets (not committed, gitignored)
- `SECURITY.md` — blue-team security review, threat model, findings and operational checklist

## Security hardening (rev 3 — see `SECURITY.md` for the full review)

1. **Slash commands + least-privilege intents** — `!setup` (which required the privileged `MessageContent` + `GuildMessages` intents) is replaced by `/setup`, `/cancel`, `/locker`. The bot now only requests `Guilds`, `GuildMembers`, `DirectMessages`; it never receives guild message content. Registered per-guild when `GUILD_ID` is set (instant per Discord docs), globally otherwise.
2. **Role gate** — optional `ONBOARDING_ROLE_ID`; the gate blocks join-DM, `/setup`, and returns an ephemeral reason.
3. **Abuse limits** — max 5 attempts per step (codename loop is bounded), per-user cooldown after each session, global cap of 25 concurrent sessions. Stops DM spam / member-search gateway rate-limit exhaustion.
4. **Codenames** — NFKC normalization, ASCII-only policy, reserved staff/system token deny list (admin, mod, owner, staff, system, ethics, o5, everyone, ...). Blocks homoglyph/role impersonation.
5. **Audit log + tamper evidence** — `audit.log` JSONL, secret-free, records every terminal state; `lockerSha256` stored in DB and audit event so post content can be checked against what the bot posted.
6. **Single-instance lock** — `bot.lock` with stale-PID recovery; second instance refuses to start instead of clobbering `codenames.json`.
7. **Safer errors** — users see only numeric error codes + guidance; full error objects go to console logs; `uncaughtException` now exits (code 1) instead of continuing in an unknown state.
8. **Mentions** — `allowedMentions: { parse: [] }` on every DM, reply, and forum post; all slash replies are ephemeral.
9. **Clean shutdown** — SIGINT/SIGTERM logs out, releases `bot.lock`, exits; lock also released on exit.
10. **Config hygiene** — `.env` loaded relative to `__dirname`; `.gitignore` keeps `.env`, `codenames.json*`, `audit.log*`, `bot.lock`, `node_modules/` out of git; runtime files written with mode `0600`.
11. **Thread ID validation** — `threadId` from the JSON store is checked as a snowflake before the bot uses it for the update path.
12. **`.env.example` documents the optional security knobs**; `npm audit --omit=dev` → 0 vulnerabilities.

## Errors found in the original script and how they were fixed

1. **Command injection into the Roblox console commands.** `robloxUser` and `faceId` were inserted raw into commands chained with ` & ` (e.g. `team ${robloxUser} ethics`). A user could type `foo & team foo attackers` or break the chain with arbitrary text. Fixed with strict validation: Roblox username `^[A-Za-z0-9_]{3,20}$`, face ID `^\d{1,20}$`, `DEFAULT_MAXHEALTH` positive integer.
2. **Unvalidated codename.** Arbitrary-length or special-character codenames broke `member.setNickname` (>32 chars), the forum thread name (>100 chars) or the locker markdown, and could carry `@everyone` / newlines. Fixed: 2–32 chars, letters/numbers/space/`_`/`.`/`-`, whitespace collapsed.
3. **Race condition / lost records in `codenames.json`.** `db` was loaded once at step 2 and written back wholesale at the end. Two users onboarding at once → the second save overwrote the first user's record. Fixed: re-read before each uniqueness check and re-read right before every write (merge then save).
4. **Non-atomic write + crash on corrupt JSON.** `fs.writeFileSync` in place could corrupt the file on crash, and `JSON.parse` on a malformed file threw inside the event handler. Fixed: write to `.tmp` + rename, and parse errors back up the bad file to `codenames.json.corrupt-<ts>` and continue with an empty map.
5. **`members.fetch()` on every join and every `!setup`.** Expensive, rate-limit prone, and unguarded — if it threw, the onboarding never started and the rejection was unhandled. Fixed: fetch all members once at ready (try/catch per guild), keep cache live via the GuildMembers intent, and use a targeted `guild.members.fetch({ query })` inside the uniqueness check.
6. **Unhandled rejections could kill the process.** `client.login(...)` had no catch (missing/bad token or disallowed intents = crash/unhandled rejection), and `guildMemberAdd` / `messageCreate` handlers had no try/catch. Fixed: `client.login` wrapped with specific hints (invalid token vs. privileged intents), every handler wrapped, plus `client.on('error')` / `unhandledRejection` / `uncaughtException` logging.
7. **Misleading error handling after side effects.** The forum post was created *after* the codename was saved and the nickname changed; if the channel fetch/thread create failed (bad `LOCKER_CHANNEL_ID`, deleted channel, not a Forum channel, missing permissions, message > 2000 chars with long inputs), the catch told the user "timed out or make sure your DMs are open" and logged a stack trace. Fixed: env validated at startup, locker channel validated at ready, post created *before* anything is saved (so a failed post leaves no partial state), and distinct user-facing messages for timeout / cancel / config error. Post length is capped by validation (worst case 1942 < 2000).
8. **Timeouts were indistinguishable from real errors.** `awaitMessages({ errors: ['time'] })` rejects with an empty Collection (not an Error), and `awaitMessageComponent` rejects with `InteractionCollectorError`; both produced console stack spam and the wrong DM. Fixed: converted to `OnboardingTimeout` / `OnboardingCancel` / `OnboardingError` and handled separately.
9. **Bots were onboarded.** `guildMemberAdd` didn't skip `member.user.bot`. Fixed.
10. **`!setup` friction.** `'!setup '` (trailing space) failed the equality check; running it during an active session replied "Check your DMs" while silently doing nothing; closed DMs got no feedback. Fixed: `trim()`, active-session notice, and a clear reply when DMs are closed.
11. **Deprecated `ready` event.** discord.js 14.22+ renamed it to `clientReady` (in 14.29 `Events.Ready` is gone, `client.once('ready')` logs a deprecation warning and is removed in v15). Fixed: `Events.ClientReady`.
12. **Duplicate forum posts on redo.** Re-running `!setup` always created another post and stored no `threadId`. Fixed: `threadId` is stored and an existing post is updated (unarchive/unlock, rename if needed, edit starter message), falling back to a new post only if the old one is gone. Extra fields (`faceId`, `hair`, `glasses`, `updatedAt`) are now stored too.
13. **Dropdown steps ignored `cancel`.** The welcome message promised "Type `cancel` at any time" but the select menus only listened for interactions. Fixed: `askSelect` races the component collector against a cancel-message collector.
14. **Nickname failure was hidden.** The final DM always claimed the nickname changed even when `setNickname` failed (role hierarchy). Fixed: the DM reports it explicitly.
15. **Malformed DB entries could crash the uniqueness check.** `entry.codename.toLowerCase()` threw if an entry lacked `codename`. Fixed with a type guard.

## License

**GNU Affero General Public License v3.0 or later** (`AGPL-3.0-or-later`) — see [`LICENSE`](LICENSE) for the full text.

```
Locker Onboarding Bot
Copyright (C) 2026 Cipher

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU Affero General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.

This program is distributed in the hope that it will be useful,
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
GNU Affero General Public License for more details.

You should have received a copy of the GNU Affero General Public License
along with this program.  If not, see <https://www.gnu.org/licenses/>.
```

AGPL-3.0 is the strongest common copyleft: if you run a modified version as a network service (including as a Discord bot), you must offer the corresponding source code to the users of that service (section 13).
