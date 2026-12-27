// Locker Onboarding Bot
// Copyright (C) 2026 Cipher
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// This program is free software: you can redistribute it and/or modify it under
// the terms of the GNU Affero General Public License as published by the Free
// Software Foundation, either version 3 of the License, or (at your option) any
// later version. See the LICENSE file for the full text.

require('dotenv').config({ quiet: true, path: require('path').join(__dirname, '.env') });
const {
  Client,
  GatewayIntentBits,
  Partials,
  ActionRowBuilder,
  StringSelectMenuBuilder,
  SlashCommandBuilder,
  ComponentType,
  MessageFlags,
  InteractionContextType,
  Events
} = require('discord.js');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

// ─────────────────────────────────────────────────────────────────────────────
// Config
// ─────────────────────────────────────────────────────────────────────────────
const QUESTION_TIMEOUT_MS = 120_000;
const MAX_ATTEMPTS_PER_STEP = 5;
const MAX_CONCURRENT_SESSIONS = 25;
const NO_MENTIONS = { parse: [] };
const EPHEMERAL = MessageFlags.Ephemeral;

const TOKEN = (process.env.DISCORD_TOKEN || '').trim();
const LOCKER_CHANNEL_ID = (process.env.LOCKER_CHANNEL_ID || '').trim();
const RAW_GUILD_ID = (process.env.GUILD_ID || '').trim();
const GUILD_ID = /^\d{15,21}$/.test(RAW_GUILD_ID) ? RAW_GUILD_ID : '';
const RAW_ONBOARDING_ROLE_ID = (process.env.ONBOARDING_ROLE_ID || '').trim();
const ONBOARDING_ROLE_ID = /^\d{15,21}$/.test(RAW_ONBOARDING_ROLE_ID) ? RAW_ONBOARDING_ROLE_ID : '';
const RAW_MAX_HEALTH = (process.env.DEFAULT_MAXHEALTH || '100').trim();
const DEFAULT_MAX_HEALTH = /^\d{1,4}$/.test(RAW_MAX_HEALTH) && Number(RAW_MAX_HEALTH) > 0 ? RAW_MAX_HEALTH : '100';
const RAW_COOLDOWN = (process.env.SESSION_COOLDOWN_SECONDS ?? '60').trim();
const SESSION_COOLDOWN_SECONDS = /^\d{1,4}$/.test(RAW_COOLDOWN) ? Number(RAW_COOLDOWN) : 60;
const SESSION_COOLDOWN_MS = SESSION_COOLDOWN_SECONDS * 1000;

function configFail(message) {
  console.error(`[config] ${message}`);
  process.exit(1);
}

if (!TOKEN) configFail('DISCORD_TOKEN is missing. Copy .env.example to .env and fill it in.');
if (!/^\d{15,21}$/.test(LOCKER_CHANNEL_ID)) {
  configFail('LOCKER_CHANNEL_ID is missing or not a valid channel ID (a numeric snowflake).');
}
if (RAW_GUILD_ID && !GUILD_ID) {
  console.warn('[config] GUILD_ID is set but is not a valid guild ID — ignoring it (commands will be registered globally).');
}
if (RAW_ONBOARDING_ROLE_ID && !ONBOARDING_ROLE_ID) {
  console.warn('[config] ONBOARDING_ROLE_ID is set but is not a valid role ID — ignoring it (onboarding open to every member).');
}
if (DEFAULT_MAX_HEALTH !== RAW_MAX_HEALTH) {
  console.warn(`[config] DEFAULT_MAXHEALTH="${RAW_MAX_HEALTH}" is not a positive integer; using 100 instead.`);
}
if (String(SESSION_COOLDOWN_SECONDS) !== RAW_COOLDOWN) {
  console.warn(`[config] SESSION_COOLDOWN_SECONDS="${RAW_COOLDOWN}" is not a whole number; using 60 instead.`);
}

// ─────────────────────────────────────────────────────────────────────────────
// Single-instance lock (two copies writing the same JSON file would corrupt it)
// ─────────────────────────────────────────────────────────────────────────────
const LOCK_FILE = path.join(__dirname, 'bot.lock');

function acquireLock() {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(LOCK_FILE, 'wx', 0o600);
      fs.writeSync(fd, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
      fs.closeSync(fd);
      return;
    } catch (err) {
      if (err.code !== 'EEXIST') configFail(`Could not create ${LOCK_FILE}: ${err.message}`);
      let stale = false;
      try {
        const info = JSON.parse(fs.readFileSync(LOCK_FILE, 'utf8'));
        if (!info || !Number.isInteger(info.pid)) stale = true;
        else {
          try {
            process.kill(info.pid, 0); // alive?
          } catch (probeErr) {
            if (probeErr.code === 'ESRCH') stale = true;
          }
        }
      } catch (parseErr) {
        stale = true; // unreadable lock from a crashed run
      }
      if (!stale) {
        configFail('Another instance of the bot appears to be running (bot.lock is held). Stop it before starting a second copy.');
      }
      try {
        fs.unlinkSync(LOCK_FILE);
      } catch (unlinkErr) {
        configFail(`Could not remove stale ${LOCK_FILE}: ${unlinkErr.message}`);
      }
    }
  }
  configFail('Could not acquire bot.lock.');
}

function releaseLock() {
  try {
    const info = JSON.parse(fs.readFileSync(LOCK_FILE, 'utf8'));
    if (info && info.pid === process.pid) fs.unlinkSync(LOCK_FILE);
  } catch (err) {
    /* already gone */
  }
}

acquireLock();
process.on('exit', releaseLock);

// ─────────────────────────────────────────────────────────────────────────────
// Audit log (append-only JSON lines, 5 MB rotation). Never write secrets here.
// ─────────────────────────────────────────────────────────────────────────────
const AUDIT_FILE = path.join(__dirname, 'audit.log');
const AUDIT_MAX_BYTES = 5 * 1024 * 1024;

function audit(event, fields = {}) {
  const line = JSON.stringify({ ts: new Date().toISOString(), event, ...fields });
  try {
    try {
      const st = fs.statSync(AUDIT_FILE);
      if (st.size > AUDIT_MAX_BYTES) fs.renameSync(AUDIT_FILE, `${AUDIT_FILE}.1`);
    } catch (rotateErr) {
      /* missing file or rotation failed — append anyway */
    }
    fs.appendFileSync(AUDIT_FILE, `${line}\n`, { encoding: 'utf8', mode: 0o600 });
  } catch (err) {
    console.error(`[audit] write failed: ${err.message}`);
  }
}

// Least privilege: no GuildMessages / MessageContent. Slash commands arrive over the
// interactions gateway event; DM answers are covered by DirectMessages.
const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.DirectMessages
  ],
  partials: [Partials.Channel]
});

// ─────────────────────────────────────────────────────────────────────────────
// Errors used for flow control inside onboarding
// ─────────────────────────────────────────────────────────────────────────────
class OnboardingTimeout extends Error {}
class OnboardingCancel extends Error {}
class OnboardingAbort extends Error {}
class OnboardingError extends Error {}

// ─────────────────────────────────────────────────────────────────────────────
// Codenames storage (atomic writes, tolerant of a missing/corrupt file)
// ─────────────────────────────────────────────────────────────────────────────
const DATA_FILE = path.join(__dirname, 'codenames.json');

function loadCodenames() {
  let raw;
  try {
    raw = fs.readFileSync(DATA_FILE, 'utf8');
  } catch (err) {
    if (err.code !== 'ENOENT') console.error(`[codenames] Could not read ${DATA_FILE}: ${err.message}`);
    return {};
  }
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('root value is not an object');
    }
    return parsed;
  } catch (err) {
    // Keep the broken file so nothing is silently destroyed, then start clean.
    const backup = `${DATA_FILE}.corrupt-${Date.now()}`;
    try {
      fs.copyFileSync(DATA_FILE, backup);
      console.error(`[codenames] ${DATA_FILE} is not valid JSON (${err.message}). Backed up to ${backup}; starting with an empty map.`);
    } catch (backupErr) {
      console.error(`[codenames] ${DATA_FILE} is not valid JSON (${err.message}) and backup failed: ${backupErr.message}`);
    }
    return {};
  }
}

function saveCodenames(data) {
  const tmp = `${DATA_FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, DATA_FILE); // rename is atomic on the same volume
}

// Re-reads the file right before writing so concurrent sessions never clobber each other.
function saveCodenamesEntry(userId, entry) {
  const db = loadCodenames();
  db[userId] = entry;
  saveCodenames(db);
}

// ─────────────────────────────────────────────────────────────────────────────
// Validation (also prevents command injection into the Roblox console commands)
// ─────────────────────────────────────────────────────────────────────────────
const RESERVED_NAME_TOKENS = new Set([
  'admin', 'administrator', 'moderator', 'mod', 'owner', 'founder', 'developer', 'dev', 'staff',
  'system', 'bot', 'official', 'support', 'security', 'director', 'overseer', 'o5', 'ethics',
  'committee', 'discord', 'roblox', 'everyone', 'here'
]);

function validateRobloxUser(raw) {
  const value = raw.trim();
  if (!/^[A-Za-z0-9_]{3,20}$/.test(value)) {
    return { ok: false, error: 'That is not a valid Roblox username. Use **3–20 characters**: letters, numbers, and `_` only.' };
  }
  return { ok: true, value };
}

function validateCodename(raw) {
  // NFKC folds fullwidth/homoglyph tricks; ASCII-only policy blocks Cyrillic/Greek lookalikes.
  const value = raw.normalize('NFKC').replace(/\s+/g, ' ').trim();
  if (value.length < 2 || value.length > 32) {
    return { ok: false, error: 'Codenames must be **2–32 characters** long (Discord nickname limit).' };
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9 _.\-]*$/.test(value)) {
    return { ok: false, error: 'Codenames can only contain Latin letters, numbers, spaces, `_`, `.` and `-`.' };
  }
  const tokens = value.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  if (tokens.some((t) => RESERVED_NAME_TOKENS.has(t))) {
    return { ok: false, error: 'That codename contains a reserved staff/system word. Please pick another one.' };
  }
  return { ok: true, value };
}

function validateFaceId(raw) {
  const value = raw.trim();
  if (!/^\d{1,20}$/.test(value)) {
    return { ok: false, error: 'The Cover Face ID must be a numeric asset ID (digits only).' };
  }
  return { ok: true, value };
}

function isCodenameTakenInDb(codename, userId) {
  const db = loadCodenames();
  const normalized = codename.toLowerCase();
  return Object.values(db).some(
    (entry) => entry && typeof entry.codename === 'string' && entry.codename.toLowerCase() === normalized && entry.userId !== userId
  );
}

async function isDisplayNameTaken(guild, codename, userId) {
  const normalized = codename.toLowerCase();
  const matches = (m) => m.id !== userId && !m.user.bot && m.displayName.toLowerCase() === normalized;

  if (guild.members.cache.some(matches)) return true;

  // Catch members who aren't in the cache yet without fetching the whole guild.
  try {
    const found = await guild.members.fetch({ query: codename, limit: 25 });
    return found.some(matches);
  } catch (err) {
    console.warn(`[lookup] Member search for "${codename}" failed: ${err.message}`);
    return false;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Hair & Glasses options
// ─────────────────────────────────────────────────────────────────────────────
const HAIR_OPTIONS = [
  { label: 'BLACK-1', value: '120587200583530', description: 'ID: 120587200583530' },
  { label: 'BLACK-2', value: '113764148666640', description: 'ID: 113764148666640' },
  { label: 'BROWN', value: '90166828235677', description: 'ID: 90166828235677' },
  { label: 'GREY', value: '128977425250405', description: 'ID: 128977425250405' },
  { label: 'Custom / Female Hair (DM for approval)', value: 'CUSTOM', description: 'Leaves a placeholder to add after approval' }
];

const GLASSES_OPTIONS = [
  { label: 'YATRUB- «PHANTOM»', value: '93879049313929', description: 'ID: 93879049313929' },
  { label: 'GZ MAGNUM - BLACK', value: '128537727383641', description: 'ID: 128537727383641' },
  { label: 'DESIGNER FRAME', value: '124221360261150', description: 'ID: 124221360261150' }
];

// ─────────────────────────────────────────────────────────────────────────────
// Sessions (abortable via /cancel)
// ─────────────────────────────────────────────────────────────────────────────
const sessions = new Map(); // userId -> session

function createSession(userId, guildId) {
  let rejectCancel;
  const cancelPromise = new Promise((_, reject) => {
    rejectCancel = reject;
  });
  cancelPromise.catch(() => {}); // a cancel between awaits must not become an unhandled rejection
  const session = {
    userId,
    guildId,
    cancelled: false,
    cancelPromise,
    cancel() {
      if (session.cancelled) return false;
      session.cancelled = true;
      rejectCancel(new OnboardingCancel());
      return true;
    }
  };
  return session;
}

// ─────────────────────────────────────────────────────────────────────────────
// DM helpers
// ─────────────────────────────────────────────────────────────────────────────
function dmSend(dmChannel, content) {
  return dmChannel.send({ content, allowedMentions: NO_MENTIONS });
}

function raceSession(session, promise) {
  return session ? Promise.race([promise, session.cancelPromise]) : promise;
}

async function askQuestion(dmChannel, userId, promptText, session, timeoutMs = QUESTION_TIMEOUT_MS) {
  await dmSend(dmChannel, promptText);
  const replyPromise = dmChannel
    .awaitMessages({
      filter: (m) => m.author.id === userId && m.content.trim().length > 0,
      max: 1,
      time: timeoutMs,
      errors: ['time']
    })
    .then(
      (collected) => collected.first().content.trim(),
      (err) => {
        // discord.js rejects with the empty Collection (not an Error) when `errors: ['time']` fires.
        if (err && typeof err.first === 'function') throw new OnboardingTimeout();
        throw err;
      }
    );
  replyPromise.catch(() => {}); // /cancel can win the race; swallow the later collector timeout
  return raceSession(session, replyPromise);
}

// Limited attempts: an attacker can't loop this forever to farm DM sends or member-search requests.
async function askValidated(dmChannel, userId, promptText, validator, { extraCheck, maxAttempts = MAX_ATTEMPTS_PER_STEP, session } = {}) {
  let lastError = '';
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const input = await askQuestion(dmChannel, userId, promptText, session);
    if (input.toLowerCase() === 'cancel') throw new OnboardingCancel();

    const result = validator(input);
    if (!result.ok) {
      lastError = result.error;
      if (attempt === maxAttempts) break;
      await dmSend(dmChannel, `❌ ${result.error}`);
      continue;
    }

    if (extraCheck) {
      const check = await extraCheck(result.value);
      if (check && check.ok === false) {
        lastError = check.error;
        if (attempt === maxAttempts) break;
        await dmSend(dmChannel, `❌ ${check.error}`);
        continue;
      }
    }

    return result.value;
  }

  if (lastError) await dmSend(dmChannel, `❌ ${lastError}`).catch(() => {});
  throw new OnboardingAbort('Too many invalid entries — setup stopped. Run `/setup` in the server to start over.');
}

async function askSelect(dmChannel, userId, { content, customId, placeholder, options, labelPrefix, session, timeoutMs = QUESTION_TIMEOUT_MS }) {
  const row = new ActionRowBuilder().addComponents(
    new StringSelectMenuBuilder().setCustomId(customId).setPlaceholder(placeholder).addOptions(options)
  );
  const menuMsg = await dmChannel.send({ content, components: [row], allowedMentions: NO_MENTIONS });

  const componentPromise = menuMsg.awaitMessageComponent({
    componentType: ComponentType.StringSelect,
    filter: (i) => i.user.id === userId && i.customId === customId,
    time: timeoutMs
  });
  const cancelPromise = dmChannel.awaitMessages({
    filter: (m) => m.author.id === userId && m.content.trim().toLowerCase() === 'cancel',
    max: 1,
    time: timeoutMs
  });

  // The losing collector rejects on timeout after the race is already decided; swallow that.
  componentPromise.catch(() => {});
  cancelPromise.catch(() => {});

  let outcome;
  try {
    const racers = [
      componentPromise.then((interaction) => ({ type: 'select', interaction })),
      cancelPromise.then((collected) => ({ type: 'cancel', message: collected.first() }))
    ];
    if (session) racers.push(session.cancelPromise);
    outcome = await Promise.race(racers);
  } catch (err) {
    if (err instanceof OnboardingCancel) {
      await menuMsg.edit({ components: [] }).catch(() => {});
      throw err;
    }
    const isComponentTimeout = err && err.code === 'InteractionCollectorError';
    const isMessageTimeout = err && typeof err.first === 'function';
    if (isComponentTimeout || isMessageTimeout) {
      await menuMsg.edit({ components: [] }).catch(() => {});
      throw new OnboardingTimeout();
    }
    throw err;
  }

  // The cancel collector resolves with an empty collection when IT times out.
  if (outcome.type === 'cancel' && !outcome.message) {
    await menuMsg.edit({ components: [] }).catch(() => {});
    throw new OnboardingTimeout();
  }

  if (outcome.type === 'cancel') {
    await menuMsg.edit({ components: [] }).catch(() => {});
    throw new OnboardingCancel();
  }

  const choice = outcome.interaction.values[0];
  const chosen = options.find((o) => o.value === choice);
  await outcome.interaction.update({
    content: `✅ ${labelPrefix}: **${chosen ? chosen.label : choice}**`,
    components: []
  });
  return choice;
}

// ─────────────────────────────────────────────────────────────────────────────
// Locker text + forum post
// ─────────────────────────────────────────────────────────────────────────────
function buildLockerText({ codename, robloxUser, faceId, extraHats, maxHp }) {
  const lockerText = `# LOCKER — ${codename} (${robloxUser})
# OPERATIONAL

Used for:
- Warranted operations by the ethics committee
- EC guarding requests
-----------------------------------------------------]
**__OPERATIONAL->__**

\`run permmorph ${robloxUser} remove & permface ${robloxUser} 595900 & permshirt ${robloxUser} 130936546531131 124015463351798 & permhat ${robloxUser} iqnvg 255 255 255, 135829997299320,105977503501706,96386615312180,131029954373583,71913572724309,139478347743275,110027765682643,102900736655709,17430975241,89079953984743,123381048865861,15154896961,97336236033156,116945621627599 & permtntag ${robloxUser} & permcrtag ${robloxUser} 0 0 0 & permrtag ${robloxUser} <font face="RobotoMono" transparency="0.4"><br/><font color="#2E3234"><br/>SCP.FDN: ''<i>Law's_Left_Hand</i>''</font></font> & permmaxhealth ${robloxUser} ${maxHp} & startergear ${robloxUser} acr,smg9 & permcanrk ${robloxUser} true & team ${robloxUser} ethics\`
-----------------------------------------------------]
# COVER

Used for: 
- Self deployment
- Undercover ops [if requested by HC+]
-----------------------------------------------------]
**__IOTA-10->__**
\`permmorph ${robloxUser} remove & permface ${robloxUser} ${faceId} & permshirt ${robloxUser} 5650749375 5650753986 & permhat ${robloxUser} 77721930308657,77149751681844,17558966643,106040438601403,14640134963,${extraHats} & permtntag ${robloxUser} & permcrtag ${robloxUser} 110 110 110 & permrtag ${robloxUser} <font face="RobotoMono" transparency="0"> ι-10 <br/> 'Damn Feds' </font> & permmaxhealth ${robloxUser} ${maxHp} & startergear ${robloxUser} acr,smg9 & permchatbackgroundcolor ${robloxUser} 150 150 150 & permchattextcolor ${robloxUser} 0 0 0 & team ${robloxUser} ethics\``;

  if (lockerText.length > 2000) {
    // Inputs are validated/capped, so this should never happen — fail loud if it ever does.
    throw new OnboardingError('The generated locker text exceeds Discord\'s 2000 character message limit.');
  }
  return lockerText;
}

async function upsertLockerPost(discordClient, { lockerText, threadName, existingThreadId }) {
  let channel;
  try {
    channel = await discordClient.channels.fetch(LOCKER_CHANNEL_ID);
  } catch (err) {
    console.error(`[locker] Fetching channel ${LOCKER_CHANNEL_ID} failed:`, err);
    throw new OnboardingError(`I couldn't reach the locker forum channel (error ${err.code || 'unknown'}). An admin needs to check \`LOCKER_CHANNEL_ID\` and my channel permissions.`);
  }
  if (!channel) {
    throw new OnboardingError('The locker forum channel no longer exists. An admin needs to update `LOCKER_CHANNEL_ID`.');
  }
  if (!channel.isThreadOnly()) {
    throw new OnboardingError('The configured locker channel is not a Forum (or Media) channel. An admin needs to check `LOCKER_CHANNEL_ID`.');
  }

  // Re-onboarding: update the existing post instead of spawning a duplicate.
  // Only trust a well-formed snowflake from the JSON store.
  const canUpdateExisting = typeof existingThreadId === 'string' && /^\d{15,21}$/.test(existingThreadId);
  if (canUpdateExisting) {
    try {
      const thread = await channel.threads.fetch(existingThreadId);
      if (thread) {
        if (thread.locked) await thread.setLocked(false, 'Locker onboarding update');
        if (thread.archived) await thread.setArchived(false, 'Locker onboarding update');
        if (thread.name !== threadName) await thread.setName(threadName, 'Locker onboarding update');
        const starter = await thread.fetchStarterMessage();
        if (starter) {
          await starter.edit({ content: lockerText, allowedMentions: NO_MENTIONS });
          return { thread, created: false };
        }
      }
    } catch (err) {
      // 10003 = Unknown Channel/Message: the old post is gone, so create a fresh one.
      if (err.code !== 10003 && err.code !== 10008) {
        console.warn(`[locker] Could not update existing thread ${existingThreadId} (${err.code || ''} ${err.message}); creating a new post.`);
      }
    }
  }

  try {
    const thread = await channel.threads.create({
      name: threadName,
      message: { content: lockerText, allowedMentions: NO_MENTIONS }
    });
    return { thread, created: true };
  } catch (err) {
    console.error(`[locker] Creating forum post "${threadName}" failed:`, err);
    if (err.code === 50013 || err.code === 50001) {
      throw new OnboardingError('I don\'t have permission to create posts in the locker forum (need **View Channel**, **Create Posts**, **Send Messages in Threads**). An admin needs to fix my channel permissions.');
    }
    throw new OnboardingError(`Discord rejected the locker post (error ${err.code || 'unknown'}). An admin should check the locker channel settings.`);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Rate limits, cooldowns, role gate
// ─────────────────────────────────────────────────────────────────────────────
const cooldowns = new Map(); // userId -> epoch ms when the next session is allowed

function getCooldownRemaining(userId) {
  const until = cooldowns.get(userId);
  if (!until) return 0;
  const remaining = until - Date.now();
  if (remaining <= 0) {
    cooldowns.delete(userId);
    return 0;
  }
  return remaining;
}

function setCooldown(userId) {
  if (SESSION_COOLDOWN_MS <= 0) return;
  cooldowns.set(userId, Date.now() + SESSION_COOLDOWN_MS);
  if (cooldowns.size > 500) {
    const now = Date.now();
    for (const [id, until] of cooldowns) if (until <= now) cooldowns.delete(id);
  }
}

function onboardingBlockReason(member) {
  if (sessions.has(member.id)) return { reason: 'active' };
  if (ONBOARDING_ROLE_ID) {
    const roles = member.roles && member.roles.cache;
    if (!roles || !roles.has(ONBOARDING_ROLE_ID)) return { reason: 'no_role' };
  }
  const remaining = getCooldownRemaining(member.id);
  if (remaining > 0) return { reason: 'cooldown', retryInMs: remaining };
  if (sessions.size >= MAX_CONCURRENT_SESSIONS) return { reason: 'busy' };
  return null;
}

function blockedReasonText(blocked) {
  switch (blocked.reason) {
    case 'active':
      return 'You already have a setup in progress — check your DMs (or use `/cancel` to stop it).';
    case 'no_role':
      return "You don't have the role required to run setup. Ask an admin if you think this is a mistake.";
    case 'cooldown':
      return `Please wait ${Math.ceil(blocked.retryInMs / 1000)}s before running \`/setup\` again.`;
    case 'busy':
      return 'The bot is handling too many setups right now — try again in a minute.';
    default:
      return 'Setup is unavailable right now.';
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Onboarding flow
// ─────────────────────────────────────────────────────────────────────────────
async function startOnboarding(member, trigger = 'unknown') {
  const userId = member.id;

  const blocked = onboardingBlockReason(member);
  if (blocked) {
    if (blocked.reason !== 'active') {
      audit('onboarding.blocked', { userId, guildId: member.guild.id, trigger, reason: blocked.reason });
    }
    return { started: false, ...blocked };
  }

  const session = createSession(userId, member.guild.id);
  sessions.set(userId, session);
  audit('onboarding.started', { userId, guildId: member.guild.id, trigger });

  let dm;
  try {
    dm = await member.createDM();
  } catch (err) {
    if (sessions.get(userId) === session) sessions.delete(userId);
    audit('onboarding.failed', { userId, guildId: member.guild.id, trigger, reason: 'create_dm_failed' });
    if (err && err.code === 50007) return { started: false, reason: 'closed' };
    console.error(`[onboarding] createDM failed for ${userId}:`, err);
    return { started: false, reason: 'error' };
  }

  try {
    await dmSend(dm, `Welcome to **${member.guild.name}**! Let's get your **Codename** and **Locker** set up.\n*(Type \`cancel\` at any time, or use \`/cancel\` in the server.)*`);

    // 1. Roblox username
    const robloxUser = await askValidated(dm, userId, '**1/5:** What is your **Roblox username**?', validateRobloxUser, { session });

    // 2. Codename + uniqueness (DB is re-read every attempt; server names checked live)
    const codename = await askValidated(
      dm,
      userId,
      '**2/5:** What would you like your **Codename** to be?',
      validateCodename,
      {
        session,
        extraCheck: async (candidate) => {
          const takenInDb = isCodenameTakenInDb(candidate, userId);
          const takenInServer = takenInDb ? false : await isDisplayNameTaken(member.guild, candidate, userId);
          if (takenInDb || takenInServer) {
            return { ok: false, error: `The codename **"${candidate}"** is already in use. Please enter a different one.` };
          }
          return { ok: true };
        }
      }
    );

    // 3. Cover Face ID
    const faceId = await askValidated(
      dm,
      userId,
      '**3/5:** Enter your **Cover Face ID** (your own face — *not* the ones with eyes where the mouth should be):',
      validateFaceId,
      { session }
    );

    // 4. Hair dropdown
    const hairChoice = await askSelect(dm, userId, {
      content: '**4/5:** Select your **Hair** for your Cover outfit:',
      customId: 'select_hair',
      placeholder: 'Choose your Hair',
      options: HAIR_OPTIONS,
      labelPrefix: 'Hair selected',
      session
    });

    // 5. Glasses dropdown
    const glassesChoice = await askSelect(dm, userId, {
      content: '**5/5:** Select your **Glasses** for your Cover outfit:',
      customId: 'select_glasses',
      placeholder: 'Choose your Glasses',
      options: GLASSES_OPTIONS,
      labelPrefix: 'Glasses selected',
      session
    });

    // Build and publish the locker first — if Discord rejects it, nothing is saved yet.
    const extraHats = [hairChoice === 'CUSTOM' ? '[CUSTOM_HAIR_ID]' : hairChoice, glassesChoice].join(',');
    const lockerText = buildLockerText({
      codename,
      robloxUser,
      faceId,
      extraHats,
      maxHp: DEFAULT_MAX_HEALTH
    });
    const lockerSha256 = crypto.createHash('sha256').update(lockerText, 'utf8').digest('hex');
    const threadName = `${codename} (${robloxUser})`;

    const previous = loadCodenames()[userId];
    const { thread, created } = await upsertLockerPost(client, {
      lockerText,
      threadName,
      existingThreadId: previous && previous.threadId
    });

    // Persist only after the post exists (fresh read + atomic write inside saveCodenamesEntry).
    saveCodenamesEntry(userId, {
      userId,
      codename,
      robloxUser,
      faceId,
      hair: hairChoice,
      glasses: glassesChoice,
      threadId: thread.id,
      lockerSha256,
      updatedAt: new Date().toISOString()
    });

    let nicknameOk = true;
    try {
      await member.setNickname(codename, 'Locker onboarding');
    } catch (err) {
      nicknameOk = false;
      console.warn(`[onboarding] Could not set nickname for ${userId}: ${err.message}`);
    }

    audit('onboarding.completed', {
      userId,
      guildId: member.guild.id,
      trigger,
      codename,
      robloxUser,
      threadId: thread.id,
      created,
      lockerSha256,
      nicknameOk
    });

    const lines = [
      created
        ? `✅ **All set!** Your locker post has been created: <#${thread.id}>.`
        : `✅ **All set!** Your locker post has been updated: <#${thread.id}>.`,
      nicknameOk
        ? `Your server nickname has been changed to **${codename}**.`
        : '⚠️ Your codename is saved, but I could not change your server nickname (I need **Manage Nicknames** and a role higher than yours).'
    ];
    if (hairChoice === 'CUSTOM') {
      lines.push('⚠️ *Since you chose a custom/female hair, please DM an admin for approval and swap out `[CUSTOM_HAIR_ID]`.*');
    }
    await dmSend(dm, lines.join('\n'));

    return { started: true, reason: 'completed' };
  } catch (err) {
    if (err instanceof OnboardingCancel) {
      audit('onboarding.cancelled', { userId, guildId: member.guild.id, trigger });
      await dmSend(dm, 'Setup cancelled. Run `/setup` in the server whenever you want to try again.').catch(() => {});
      return { started: true, reason: 'cancelled' };
    }
    if (err instanceof OnboardingTimeout) {
      audit('onboarding.timeout', { userId, guildId: member.guild.id, trigger });
      await dmSend(dm, '⏱️ Setup timed out after 2 minutes of inactivity. Run `/setup` in the server to try again.').catch(() => {});
      return { started: true, reason: 'timeout' };
    }
    if (err instanceof OnboardingAbort) {
      audit('onboarding.aborted', { userId, guildId: member.guild.id, trigger });
      await dmSend(dm, `⛔ ${err.message}`).catch(() => {});
      return { started: true, reason: 'aborted' };
    }
    if (err instanceof OnboardingError) {
      console.error(`[onboarding] ${userId} blocked: ${err.message}`);
      audit('onboarding.failed', { userId, guildId: member.guild.id, trigger, reason: err.message });
      await dmSend(dm, `⚠️ ${err.message}\nRun \`/setup\` in the server to try again once it's fixed.`).catch(() => {});
      return { started: true, reason: 'error' };
    }
    console.error(`[onboarding] ${userId} crashed:`, err);
    audit('onboarding.crashed', { userId, guildId: member.guild.id, trigger, error: String((err && err.message) || err) });
    await dmSend(dm, 'Something went wrong while setting up your locker. Run `/setup` in the server to try again, or contact an admin if it keeps failing.').catch(() => {});
    return { started: true, reason: 'error' };
  } finally {
    if (sessions.get(userId) === session) sessions.delete(userId);
    setCooldown(userId);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Slash commands
// ─────────────────────────────────────────────────────────────────────────────
const COMMANDS = [
  new SlashCommandBuilder()
    .setName('setup')
    .setDescription('Start or redo your locker setup (in DMs)')
    .setContexts(InteractionContextType.Guild),
  new SlashCommandBuilder()
    .setName('cancel')
    .setDescription('Cancel your in-progress locker setup')
    .setContexts(InteractionContextType.Guild),
  new SlashCommandBuilder()
    .setName('locker')
    .setDescription('Show your codename, Roblox username and locker post')
    .setContexts(InteractionContextType.Guild)
].map((c) => c.toJSON());

// Guild commands appear instantly; global commands can take up to an hour (Discord docs).
async function registerCommands(c) {
  try {
    if (GUILD_ID) {
      const guild = c.guilds.cache.get(GUILD_ID) || (await c.guilds.fetch(GUILD_ID).catch(() => null));
      if (guild) {
        await guild.commands.set(COMMANDS);
        console.log(`[commands] Registered ${COMMANDS.length} guild command(s) in "${guild.name}" (available immediately).`);
        audit('commands.registered', { scope: 'guild', guildId: GUILD_ID, count: COMMANDS.length });
        return;
      }
      console.warn(`[commands] GUILD_ID ${GUILD_ID} is not accessible to the bot — falling back to global command registration.`);
    }
    await c.application.commands.set(COMMANDS);
    console.log(`[commands] Registered ${COMMANDS.length} global command(s) (Discord can take up to 1 hour to show them).`);
    audit('commands.registered', { scope: 'global', count: COMMANDS.length });
  } catch (err) {
    console.error('[commands] Registration failed:', err);
    audit('commands.failed', { reason: String((err && err.message) || err) });
  }
}

function ephemeral(content) {
  return { content, flags: EPHEMERAL, allowedMentions: NO_MENTIONS };
}

async function resolveMember(interaction) {
  if (!interaction.guild) return null;
  if (interaction.member && interaction.member.roles && interaction.member.roles.cache) return interaction.member;
  try {
    return await interaction.guild.members.fetch(interaction.user.id);
  } catch (err) {
    return null;
  }
}

async function handleSetupCommand(interaction) {
  await interaction.deferReply({ flags: EPHEMERAL });

  if (!interaction.guild) {
    await interaction.editReply(ephemeral('Use `/setup` inside the server.'));
    return;
  }

  const member = await resolveMember(interaction);
  if (!member) {
    await interaction.editReply(ephemeral('I could not find your server membership. Try again in a moment.'));
    return;
  }

  const blocked = onboardingBlockReason(member);
  if (blocked) {
    if (blocked.reason !== 'active') {
      audit('onboarding.blocked', { userId: member.id, guildId: member.guild.id, trigger: 'command', reason: blocked.reason });
    }
    await interaction.editReply(ephemeral(blockedReasonText(blocked)));
    return;
  }

  // Check that DMs are open before promising anything.
  try {
    await member.createDM();
  } catch (err) {
    if (err && err.code === 50007) {
      await interaction.editReply(ephemeral("I can't DM you — enable **Direct Messages** from server members in your privacy settings, then run `/setup` again."));
      return;
    }
    throw err;
  }

  await interaction.editReply(ephemeral('Check your DMs to begin your locker setup!'));
  // Do not hold the interaction open for the whole DM conversation.
  setImmediate(() => {
    startOnboarding(member, 'command').catch((err) => console.error(`[onboarding] ${member.id} unhandled:`, err));
  });
}

async function handleCancelCommand(interaction) {
  const session = sessions.get(interaction.user.id);
  if (!session) {
    await interaction.reply(ephemeral("You don't have a setup in progress."));
    return;
  }
  session.cancel();
  audit('onboarding.cancel_requested', { userId: interaction.user.id, guildId: interaction.guildId });
  await interaction.reply(ephemeral('Cancelling your setup — check your DMs.'));
}

async function handleLockerCommand(interaction) {
  const entry = loadCodenames()[interaction.user.id];
  if (!entry || typeof entry.codename !== 'string' || !entry.codename) {
    await interaction.reply(ephemeral("You don't have a locker yet — run `/setup` to create one."));
    return;
  }

  const lines = [
    `**Codename:** ${entry.codename}`,
    `**Roblox username:** ${typeof entry.robloxUser === 'string' ? entry.robloxUser : 'unknown'}`
  ];
  if (typeof entry.threadId === 'string' && /^\d{15,21}$/.test(entry.threadId)) {
    lines.push(`**Locker post:** <#${entry.threadId}>`);
  }
  const updated = Date.parse(entry.updatedAt || '');
  if (Number.isFinite(updated)) {
    lines.push(`**Last updated:** <t:${Math.floor(updated / 1000)}:R>`);
  }
  lines.push('To change anything, run `/setup` again.');

  await interaction.reply(ephemeral(lines.join('\n')));
}

client.on(Events.InteractionCreate, async (interaction) => {
  if (!interaction.isChatInputCommand()) return;
  try {
    switch (interaction.commandName) {
      case 'setup':
        await handleSetupCommand(interaction);
        break;
      case 'cancel':
        await handleCancelCommand(interaction);
        break;
      case 'locker':
        await handleLockerCommand(interaction);
        break;
      default:
        break;
    }
  } catch (err) {
    console.error(`[interaction] /${interaction.commandName} failed:`, err);
    audit('command.failed', { userId: interaction.user.id, guildId: interaction.guildId, command: interaction.commandName, error: String((err && err.message) || err) });
    const payload = ephemeral('Something went wrong handling that command. Try again in a moment.');
    if (interaction.deferred || interaction.replied) await interaction.followUp(payload).catch(() => {});
    else await interaction.reply(payload).catch(() => {});
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// Events
// ─────────────────────────────────────────────────────────────────────────────
client.once(Events.ClientReady, async (c) => {
  console.log(`Logged in as ${c.user.tag} (${c.user.id})`);
  audit('bot.ready', { botId: c.user.id, guilds: c.guilds.cache.size });
  if (ONBOARDING_ROLE_ID) console.log(`[config] Onboarding requires role ${ONBOARDING_ROLE_ID}.`);

  // Validate the locker channel up front so users don't hit the error at the last step.
  try {
    const channel = await c.channels.fetch(LOCKER_CHANNEL_ID);
    if (!channel) {
      console.error(`[config] Locker channel ${LOCKER_CHANNEL_ID} was not found — check LOCKER_CHANNEL_ID.`);
    } else if (!channel.isThreadOnly()) {
      console.error(`[config] Channel #${channel.name} is not a Forum/Media channel — lockers cannot be posted there.`);
    } else {
      console.log(`[config] Locker forum: #${channel.name}`);
    }
  } catch (err) {
    console.error(`[config] Could not fetch locker channel ${LOCKER_CHANNEL_ID}: ${err.message}`);
  }

  // Populate the member cache once for display-name uniqueness checks.
  // (Without GuildMembers intent this fails — the intent is required and enabled in the portal.)
  for (const guild of c.guilds.cache.values()) {
    try {
      await guild.members.fetch();
      console.log(`[cache] Loaded ${guild.members.cache.size} members for "${guild.name}".`);
    } catch (err) {
      console.warn(`[cache] Could not load members for "${guild.name}": ${err.message}`);
    }
  }

  await registerCommands(c);
});

client.on(Events.GuildMemberAdd, async (member) => {
  if (member.user.bot) return;
  try {
    const result = await startOnboarding(member, 'join');
    if (!result.started && result.reason === 'closed') {
      console.warn(`[onboarding] ${member.user.tag} (${member.id}) has DMs closed — skipped. They can run /setup after opening DMs.`);
    }
  } catch (err) {
    console.error(`[guildMemberAdd] ${member.id}:`, err);
  }
});

client.on(Events.Error, (err) => console.error('[client] error:', err));
client.on(Events.Warn, (msg) => console.warn('[client] warn:', msg));
client.on(Events.ShardError, (err) => console.error('[shard] error:', err));

process.on('unhandledRejection', (reason) => console.error('[unhandledRejection]', reason));
process.on('uncaughtException', (err) => {
  // State is unknown after this — exit and let the process manager restart a clean instance.
  console.error('[uncaughtException] Fatal, exiting:', err);
  process.exit(1);
});

const shutdown = (signal) => {
  console.log(`[shutdown] ${signal} received — disconnecting.`);
  Promise.resolve()
    .then(() => client.destroy())
    .catch(() => {})
    .finally(() => process.exit(0));
};
process.once('SIGINT', () => shutdown('SIGINT'));
process.once('SIGTERM', () => shutdown('SIGTERM'));

// ─────────────────────────────────────────────────────────────────────────────
// Login
// ─────────────────────────────────────────────────────────────────────────────
(async () => {
  try {
    await client.login(TOKEN);
  } catch (err) {
    console.error(`[login] Failed: ${err.message}`);
    audit('bot.login_failed', { reason: String((err && err.message) || err) });
    if (/disallowed intents/i.test(err.message)) {
      console.error('[login] Enable "Server Members Intent" in the Developer Portal: your app -> Bot -> Privileged Gateway Intents.');
    } else if (err.code === 'TokenInvalid') {
      console.error('[login] DISCORD_TOKEN is invalid — regenerate it in the Developer Portal: your app -> Bot -> Reset Token.');
    } else {
      console.error('[login] Check DISCORD_TOKEN and your network connection.');
    }
    process.exit(1);
  }
})();
