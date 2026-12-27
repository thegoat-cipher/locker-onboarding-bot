# Blue-Team Security Review — Locker Onboarding Bot

**Scope:** `index.js` (the bot), its local data (`codenames.json`, `audit.log`, `bot.lock`), its `.env` secrets, and the Discord/Roblox permissions it operates under.
**Method:** Code review (trust boundaries, input handling, authorization, availability, integrity, secrets handling) + mocked integration tests exercising abuse cases.

## Assets

| Asset | Why it matters |
|---|---|
| `DISCORD_TOKEN` (`.env`) | Full bot control: send messages, edit locker posts, rename members |
| Locker forum posts | Privileged Roblox console commands (`perm*`, `team ethics`, `startergear`) |
| `codenames.json` | PII: Discord user IDs, Roblox usernames, face asset IDs, thread IDs |
| `audit.log` | Tamper-evidence trail for who got which locker content |
| Bot role permissions | Manage Nicknames, Create/Send Threads in a staff forum |

## Trust boundaries

- **Untrusted:** any guild member (DM replies, `/setup` & `/cancel` interactions, join events), any guild member who can see the locker channel, values read back from a tampered local JSON file.
- **Trusted:** `.env`, the host filesystem, Discord's API, the staff who paste locker commands into Roblox.
- **Notable gap:** the bot cannot verify that the **Roblox username belongs to the Discord member** who typed it (see H-1).

## Findings

### High

| ID | Finding | Status |
|---|---|---|
| H-1 | **Self-declared Roblox identity is an authorization artifact.** Any member can type someone else's Roblox username (or an alt) and the bot prints commands granting that Roblox account `team ethics`, permanent cosmetics, gear, max health. No proof of ownership. | **Open — process control.** The bot now logs Discord ID ↔ Roblox username + content hash to `audit.log`; staff must verify before pasting commands. Consider an approval step (post as "pending" until staff confirms). |
| H-2 | **No authorization gate on onboarding.** Every member (including unverified/raider accounts) could run `!setup` / auto-onboard on join, write a post into the locker forum and rename themselves. | **Fixed (configurable).** Set `ONBOARDING_ROLE_ID` to require a role for join-DM, `/setup`, and the command path. Leave empty to allow every member. |
| H-3 | **Secret handling / leak paths.** `.env` in plaintext, no `.gitignore` (a future `git init && git add .` would commit the token), no guidance on file ACLs or backup sync. | **Partially fixed.** `.gitignore` added (`.env`, runtime data, logs, locks). Token must still be protected on the host — see checklist. |

### Medium

| ID | Finding | Status |
|---|---|---|
| M-1 | **Availability / abuse: unbounded onboarding.** Unlimited codename retries and invalid inputs, no cooldown, no global cap. One member could hold sessions open, farm DM sends, and hit Discord's member-search gateway limit (`members.fetch({ query })` per attempt), slowing the bot for everyone. Join/leave re-triggered onboarding DMs. | **Fixed.** Max 5 attempts per step (then session aborts), per-user cooldown after every session (`SESSION_COOLDOWN_SECONDS`, default 60), global cap of 25 concurrent sessions, join/command both go through the same gate. |
| M-2 | **Data integrity: two instances corrupt the JSON store.** No single-instance guard; two copies = last-write-wins record loss. | **Fixed.** `bot.lock` (PID + start time) with stale-PID recovery; refuses to start if a live instance holds it; removed on exit/SIGINT/SIGTERM. |
| M-3 | **No audit trail or tamper evidence.** Setup events only went to the console. A staff account (or anyone with channel access) silently rewriting a locker post left no trace. | **Fixed.** Append-only `audit.log` (JSON Lines, 5 MB rotation, no secrets) records started/blocked/completed/cancelled/timeout/aborted/failed with `threadId`, `created`, and `lockerSha256`. The DB stores the same hash, so you can detect a post whose content no longer matches. |
| M-4 | **Codename impersonation.** Unicode letters allowed Cyrillic/Greek lookalikes of staff words ("Админ", "Аdmin"), and staff/system words were allowed outright. | **Fixed.** NFKC normalization, ASCII-only policy, reserved-token deny list (admin, mod, owner, staff, system, ethics, o5, everyone, discord, roblox, ...). |
| M-5 | **Over-broad intents.** `GuildMessages` + `MessageContent` (privileged) receive every message in every guild the bot is in, only to catch `!setup`. | **Fixed.** `!setup` replaced by `/setup`, `/cancel`, `/locker` slash commands. Intents are now `Guilds` + `GuildMembers` + `DirectMessages` only (verified bitfield 4099 — no `MessageContent`, no `GuildMessages`). Command definitions are guild-context only (`contexts: [GUILD]`) and every reply is ephemeral. `/cancel` aborts an in-flight DM session via a per-session cancel promise raced against the DM collectors. |
| M-6 | **Information disclosure in user-facing errors.** Raw Discord API error strings (`err.message`) were echoed into DMs. | **Fixed.** Users get only the numeric error code + guidance; full error objects go to console logs. |
| M-7 | **`uncaughtException` kept a possibly corrupt process alive.** | **Fixed.** Logs, then exits with code 1 so a process manager (Task Scheduler / NSSM / PM2 / systemd) restarts a clean instance. |
| M-8 | **PII at rest.** `codenames.json` holds Discord IDs + Roblox usernames in plaintext with default permissions, no retention policy. | **Partially fixed.** Writes use mode `0600` (POSIX only — Windows ignores it, use `icacls`). Retention is an operational decision. |

### Low / hardening done

| ID | Finding | Status |
|---|---|---|
| L-1 | Mention/markdown injection through dynamic strings (guild name, codename). | **Fixed.** Validation + `allowedMentions: { parse: [] }` on every DM, reply, and forum post. |
| L-2 | `existingThreadId` from the JSON store was trusted without validation — a tampered file could point the bot's update path at any thread in the forum. | **Fixed.** Snowflake regex check before use. |
| L-3 | Command injection into Roblox console commands via `robloxUser` / `faceId` / `DEFAULT_MAXHEALTH`. | **Fixed** (from previous pass). Strict per-field validators. |
| L-4 | Generated message could exceed Discord's 2000-char limit with long inputs. | **Fixed.** Input caps + hard length check (worst case 1942) + fail-loud guard. |
| L-5 | Dependency risk. | **Verified.** Only `discord.js` + `dotenv`; `package-lock.json` present; `npm audit --omit=dev` → 0 vulnerabilities. Use `npm ci` for deploys and re-run `npm audit` periodically. |
| L-6 | Lock file is advisory, not a security boundary (PID can be forged by a local attacker who already has write access to the folder). | Accepted. |

## Verified good properties (tested)

- No `eval`, no `exec`/`spawn`, no dynamic `require`, no outbound HTTP besides discord.js → Discord API.
- Least-privilege intents: no `MessageContent`, no `GuildMessages`; slash command replies are ephemeral (`flags: 64`) and `allowedMentions` is empty everywhere.
- Token never printed or written to `audit.log` (verified by test).
- All user-controlled strings are validated before being interpolated into the locker text, thread name, nickname, or DM text.
- Content hash stored in DB and audit log matches the posted locker text (verified by test).
- Lock file is created at startup and removed on exit; live-PID lock blocks a second instance; stale-PID lock is cleaned and startup proceeds (verified with two-process test).
- Graceful shutdown on SIGINT/SIGTERM: logs out, releases lock, exits.

## Operational checklist (things the code can't fix)

**Discord Developer Portal**
- [ ] **Public Bot: OFF**; install it only in your server.
- [ ] Keep the developer team to yourself; enable 2FA on the Discord account.
- [ ] **Reset the token** if it was ever pasted into a chat, screenshot, or shared file. Store it only in `.env` with restricted ACL.
- [ ] Privileged intents: keep only *Server Members*. Turn **Message Content OFF** — the bot no longer uses it.
- [ ] Make sure the app is authorized with the `applications.commands` scope (included automatically with `bot`; re-authorize if commands don't appear).
- [ ] Optional: set `GUILD_ID` in `.env` so commands register in your server instantly instead of the global 1-hour propagation.

**Discord server**
- [ ] Locker forum channel: deny `@everyone` View Channel; allow only the bot + HC+/EC roles. Anyone who can edit posts in that channel can rewrite someone's locker commands.
- [ ] Give the bot only the permissions it needs: View Channels, Send Messages, Create Public Threads, Send Messages in Threads, Manage Nicknames (role above onboarded members), Manage Threads.
- [ ] Set `ONBOARDING_ROLE_ID` to your verified-member role so unverified/raid accounts can't create lockers.
- [ ] Enable the server Audit Log and check it for edits to locker posts.

**Host (Windows)**
- [ ] Restrict the folder ACL so the token and PII aren't readable by other Windows accounts:
  ```
  icacls "C:\Users\Avi\Documents\discord bot\.env" /inheritance:r /grant:r "%USERNAME%":F
  icacls "C:\Users\Avi\Documents\discord bot\codenames.json" /inheritance:r /grant:r "%USERNAME%":F
  ```
- [ ] Confirm the folder is not synced to OneDrive/Dropbox/backups (OneDrive is installed on this machine; `Documents` is not currently redirected, but a future backup setting or file copy would leak the token). If you move it, move `.env` out of synced folders.
- [ ] Disk encryption (BitLocker) on since the token sits at rest.
- [ ] Run the bot under a dedicated low-privilege Windows account or as a Task Scheduler task with "run whether user is logged on or not"; don't run it from an admin shell.

**Monitoring & process**
- [ ] Watch `audit.log` for: repeated `onboarding.blocked` (role/cooldown), bursts of `onboarding.aborted`/`timeout` (probe/abuse), any `onboarding.failed` (post creation problems), and `bot.login_failed`.
- [ ] Before pasting a locker's commands into the Roblox console, **verify the Discord member actually owns that Roblox username** (H-1) — the script grants `team ethics` and permanent perms to whatever username is in the post.
- [ ] Periodically compare each locker post's content to the `lockerSha256` in the DB/audit log; a mismatch means someone edited the post after creation.
- [ ] Rotate `DISCORD_TOKEN` on a schedule and immediately after any staff change.
- [ ] Back up `codenames.json` alongside `audit.log` in an access-controlled location; deletion of a record frees the codename and orphans its forum post.

## Suggested follow-ups (not implemented)

1. Drop `GuildMembers` too (currently needed for `guildMemberAdd` auto-DM and display-name uniqueness): gate the role check on `interaction.member.roles` (already supplied in the interaction payload) and rely on role-based gating instead of display-name search.
2. Approval workflow: post lockers as "pending review" and require staff confirmation before the post becomes the source of truth for Roblox commands.
3. Move storage from JSON to SQLite (`node:sqlite`) with a `UNIQUE(codename COLLATE NOCASE)` constraint, WAL mode, and a simple migration from `codenames.json`.
4. Retention job: handle `guildMemberRemove` — archive/redact PII, mark the record inactive.
