/* VOIDTAG Discord bot.

   The bot owns no state and touches no database. Every read and every write
   goes through the shop API with a shared secret, so the site and the bot can
   never disagree about who owns a key or whether an order is paid.

   Commands
     /site                    the shop link and the invite
     /plan                    live prices from the database
     /key                     the caller's own licence
     /verify                  one button, one role — no scanning, no mass DMs
     /ping                    API reachability

     /genkey  user plan       owner: mint a key, bound at birth
     /orders  [limit]         owner: pending Litecoin invoices
     /confirm ref [txid]      owner: settle an order against the chain
     /revoke  key [reason]    owner: kill a key everywhere
     /stats                   owner: keys, orders, engine

   Run with:  npm start      (node --env-file=.env index.mjs)
*/

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  Client,
  EmbedBuilder,
  Events,
  GatewayIntentBits,
  MessageFlags,
  PermissionFlagsBits,
  REST,
  Routes,
  SlashCommandBuilder,
} from 'discord.js';

const {
  DISCORD_BOT_TOKEN,
  BOT_API_SECRET,
  API_BASE = 'http://localhost:8787',
  DISCORD_GUILD_ID,
  OWNER_ID,
  MEMBER_ROLE_ID,
  BUYER_ROLE_ID,
} = process.env;

const API = API_BASE.replace(/\/+$/, '');
const OWNER = String(OWNER_ID || '').trim();
const MEMBER_ROLE = String(MEMBER_ROLE_ID || '').trim();
const BUYER_ROLE = String(BUYER_ROLE_ID || '').trim();

/* ------------------------------------------------------------------ checks */
const missing = [];
if (!DISCORD_BOT_TOKEN) missing.push('DISCORD_BOT_TOKEN');
if (!BOT_API_SECRET) missing.push('BOT_API_SECRET');
if (missing.length) {
  console.error(`[bot] missing env: ${missing.join(', ')}`);
  console.error('[bot] copy .env.example to .env and fill it.');
  process.exit(1);
}

const PLANS = ['free', 'day', 'week', 'month', 'lifetime'];
const isOwner = id => Boolean(OWNER) && String(id) === OWNER;

/* ------------------------------------------------------------------- api */
/* One door to the shop. A non-2xx answer is turned into the error code the
   server sent, because "ALREADY_CLAIMED" is a sentence a buyer can act on and
   "HTTP 409" is not. */
async function shop(path, { method = 'GET', body } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 12_000);

  let res;
  try {
    res = await fetch(API + path, {
      method,
      signal: ctrl.signal,
      headers: {
        'content-type': 'application/json',
        'x-bot-secret': BOT_API_SECRET,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch (err) {
    clearTimeout(timer);
    throw Object.assign(new Error(err.name === 'AbortError' ? 'API_TIMEOUT' : 'API_UNREACHABLE'), {
      code: err.name === 'AbortError' ? 'API_TIMEOUT' : 'API_UNREACHABLE',
    });
  }
  clearTimeout(timer);

  let data = null;
  try { data = await res.json(); } catch (_) { data = null; }

  if (!res.ok) {
    throw Object.assign(new Error((data && data.error) || `HTTP_${res.status}`), {
      code: (data && data.error) || `HTTP_${res.status}`,
      status: res.status,
      data,
    });
  }
  return data;
}

/* ------------------------------------------------------------------ format */
const eur = cents => (Number(cents || 0) / 100).toFixed(2).replace('.', ',') + ' €';
const ltc = sats => (Number(sats || 0) / 1e8).toFixed(8) + ' Ł';
const when = iso => (iso ? `<t:${Math.floor(Date.parse(iso) / 1000)}:R>` : '—');
const card = (title, colour = 0x8B7CF6) => new EmbedBuilder().setColor(colour).setTitle(title);
const cut = (s, n = 1000) => (String(s).length > n ? String(s).slice(0, n - 1) + '…' : String(s));
const num = n => Number(n || 0).toLocaleString('en-US');
const siteHost = API.replace(/^https?:\/\//, '').replace(/\/+$/, '');
const LOGO = /^https:\/\//i.test(API) ? API + '/logo.jpg' : null;

function hexColor(value, fallback = 0x8B7CF6) {
  const s = String(value || '').trim().replace(/^#/, '');
  return /^[0-9a-fA-F]{6}$/.test(s) ? parseInt(s, 16) : fallback;
}

function progressBar(done, total, size = 20) {
  const ratio = Number(total) > 0 ? Math.max(0, Math.min(1, Number(done) / Number(total))) : 0;
  const filled = Math.round(ratio * size);
  return '█'.repeat(filled) + '░'.repeat(size - filled) + ' ' + (ratio * 100).toFixed(1) + '%';
}

function fmtDur(ms) {
  const s = Math.max(0, Math.round(Number(ms || 0) / 1000));
  if (s < 60) return s + 's';
  const m = Math.floor(s / 60);
  if (m < 60) return m + 'm ' + (s % 60) + 's';
  return Math.floor(m / 60) + 'h ' + (m % 60) + 'm';
}

function parseCounters(value) {
  try { return typeof value === 'string' ? JSON.parse(value || '{}') : (value || {}); }
  catch (_) { return {}; }
}

function roleFor(guild, id, name) {
  if (!guild) return null;
  if (id) {
    const byId = guild.roles.cache.get(id);
    if (byId) return byId;
  }
  const lower = String(name || '').toLowerCase();
  return guild.roles.cache.find(r => r.name.toLowerCase() === lower) || null;
}

const memberRoleFor = guild => roleFor(guild, MEMBER_ROLE, 'member');
const buyerRoleFor = guild => roleFor(guild, BUYER_ROLE, 'buyer');

async function grantBuyer(guild, discordId) {
  if (!guild) return false;
  let role = buyerRoleFor(guild);
  if (!role) {
    await guild.roles.fetch().catch(() => null);
    role = buyerRoleFor(guild);
  }
  if (!role) return false;
  const member = guild.members.cache.get(discordId) || await guild.members.fetch(discordId).catch(() => null);
  if (!member) return false;
  if (member.roles.cache.has(role.id)) return true;
  await member.roles.add(role, 'Key issued');
  return true;
}

function addThumb(embed) {
  if (LOGO) embed.setThumbnail(LOGO);
  return embed;
}

/* Failure text. The bot never invents a success. */
const ERRORS = {
  BOT_DISABLED: 'The site has no BOT_API_SECRET set — the bot is switched off server side.',
  BOT_UNAUTHORISED: 'The shared secret does not match. Check BOT_API_SECRET on both sides.',
  API_UNREACHABLE: 'The shop API is not answering. Is the server running?',
  API_TIMEOUT: 'The shop API took too long to answer.',
  UNKNOWN_PLAN: 'No such plan.',
  BAD_USER: 'That is not a Discord id.',
  BAD_KEY: 'That is not a key.',
  BAD_REF: 'That is not an order reference.',
  NO_SUCH_ORDER: 'No order with that reference.',
  NO_SUCH_KEY: 'No key with that value.',
  ALREADY_CLAIMED: 'That account already claimed its free key.',
  NOT_PENDING: 'That order is not pending any more.',
  TX_NOT_TO_OUR_ADDRESS: 'That transaction does not pay the shop address.',
  AMOUNT_MISMATCH: 'That transaction paid a different amount than the invoice.',
  TXID_REUSED: 'That transaction already settled another order.',
  UNCONFIRMED: 'That transaction is not confirmed yet.',
};

function explain(err) {
  const known = ERRORS[err.code];
  if (known) return known;
  if (err.code && err.code.startsWith('HTTP_')) return `The API refused the call (${err.code}).`;
  return cut(err.message || 'unknown error', 200);
}

/* ----------------------------------------------------------------- commands */
const commands = [
  new SlashCommandBuilder()
    .setName('site')
    .setDescription('Shop link and Discord invite'),

  new SlashCommandBuilder()
    .setName('plan')
    .setDescription('Live prices'),

  new SlashCommandBuilder()
    .setName('key')
    .setDescription('Your licence key and its state'),

  new SlashCommandBuilder()
    .setName('ping')
    .setDescription('Check that the shop API is alive'),

  new SlashCommandBuilder()
    .setName('verify')
    .setDescription('Post the verification button (gives the member role)')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild),

  new SlashCommandBuilder()
    .setName('genkey')
    .setDescription('Owner: mint a key for an account')
    .addStringOption(o => o.setName('user').setDescription('Discord id').setRequired(true))
    .addStringOption(o => o
      .setName('plan')
      .setDescription('Tier')
      .setRequired(true)
      .addChoices(...PLANS.map(p => ({ name: p, value: p })))),

  new SlashCommandBuilder()
    .setName('orders')
    .setDescription('Owner: pending invoices')
    .addIntegerOption(o => o
      .setName('limit')
      .setDescription('How many to show (default 10)')
      .setMinValue(1)
      .setMaxValue(25)),

  new SlashCommandBuilder()
    .setName('confirm')
    .setDescription('Owner: settle an order against the chain')
    .addStringOption(o => o.setName('ref').setDescription('Order reference, VT-XXXXXXXX').setRequired(true))
    .addStringOption(o => o.setName('txid').setDescription('Transaction id — optional, the address is swept without it')),

  new SlashCommandBuilder()
    .setName('revoke')
    .setDescription('Owner: revoke a key everywhere')
    .addStringOption(o => o.setName('key').setDescription('VT-XXXX-XXXX-XXXX').setRequired(true))
    .addStringOption(o => o.setName('reason').setDescription('Why (kept in the audit row)')),

  new SlashCommandBuilder()
    .setName('stats')
    .setDescription('Owner: keys, orders and engine'),

  new SlashCommandBuilder()
    .setName('embed')
    .setDescription('Owner: post a custom embed')
    .addStringOption(o => o.setName('titre').setDescription('Title, or "Title｜Message"').setRequired(true))
    .addStringOption(o => o.setName('message').setDescription('Embed body (optional if titre contains ｜)'))
    .addStringOption(o => o.setName('couleur').setDescription('Hex colour, e.g. #8B7CF6'))
    .addChannelOption(o => o.setName('channel').setDescription('Where to post (default: this channel)')),

  new SlashCommandBuilder()
    .setName('dmall')
    .setDescription('Owner: DM every member of the server (with confirmation)')
    .addStringOption(o => o.setName('message').setDescription('Message — {mention}, {name}, {server} are replaced').setRequired(true))
    .addBooleanOption(o => o.setName('ping').setDescription('Prepend the member mention so the DM pings (default true)')),

  new SlashCommandBuilder()
    .setName('prices')
    .setDescription('Live prices and plan advantages'),

  new SlashCommandBuilder()
    .setName('booster')
    .setDescription('What boosting the server unlocks on the site'),

  new SlashCommandBuilder()
    .setName('drop')
    .setDescription('Owner: live hit feed in a channel + DM on every hit')
    .addStringOption(o => o.setName('action').setDescription('Start, stop or check the drop feed').setRequired(true)
      .addChoices({ name: 'start', value: 'start' }, { name: 'stop', value: 'stop' }, { name: 'status', value: 'status' }))
    .addChannelOption(o => o.setName('channel').setDescription('Public channel for drop embeds (required for start)')),
].map(c => c.toJSON());

/* ------------------------------------------------------------------- client */
const client = new Client({ intents: [GatewayIntentBits.Guilds] });

async function reply(interaction, payload) {
  if (interaction.deferred || interaction.replied) return interaction.editReply(payload);
  return interaction.reply(Object.assign({ flags: MessageFlags.Ephemeral }, payload));
}

/* The one place a command answers. Every branch is a network call that can
   fail, so a thrown error becomes a sentence and never a stack trace in chat. */
client.on(Events.InteractionCreate, async interaction => {
  try {
    if (interaction.isButton()) return await onButton(interaction);
    if (!interaction.isChatInputCommand()) return;

    /* /verify posts a message other people have to press, /prices and /booster
       are public cards, so they cannot be deferred ephemeral like the rest. */
    if (interaction.commandName === 'verify') return await cmdVerify(interaction);
    if (interaction.commandName === 'prices') return await cmdPrices(interaction);
    if (interaction.commandName === 'booster') return await cmdBooster(interaction);

    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    switch (interaction.commandName) {
      case 'site':    return await cmdSite(interaction);
      case 'plan':    return await cmdPlan(interaction);
      case 'key':     return await cmdKey(interaction);
      case 'ping':    return await cmdPing(interaction);
      case 'genkey':  return await cmdGenkey(interaction);
      case 'orders':  return await cmdOrders(interaction);
      case 'confirm': return await cmdConfirm(interaction);
      case 'revoke':  return await cmdRevoke(interaction);
      case 'stats':   return await cmdStats(interaction);
      case 'embed':   return await cmdEmbed(interaction);
      case 'dmall':   return await cmdDmall(interaction);
      case 'drop':    return await cmdDrop(interaction);
      default:        return await reply(interaction, { content: 'Unknown command.' });
    }
  } catch (err) {
    console.error('[bot]', interaction.commandName || interaction.customId, err.message);
    try {
      await reply(interaction, { content: explain(err) });
    } catch (_) { /* interaction already gone */ }
  }
});

/* ------------------------------------------------------------------ public */
async function cmdSite(interaction) {
  const j = await shop('/api/bot/site');
  return reply(interaction, {
    embeds: [card('VOIDTAG')
      .setDescription(`**Shop** — ${j.url}\n**Discord** — ${j.invite}`)
      .setFooter({ text: 'Proxies are yours. The engine brings the lanes.' })],
  });
}

async function cmdPlan(interaction) {
  const j = await shop('/api/plans');
  const rows = (j.plans || []).map(p => {
    const price = p.price_cents === 0 ? 'free' : eur(p.price_cents);
    const lanes = `${p.max_lanes} lanes · ${p.max_checks_per_day ?? '—'} checks/day`;
    const life = p.duration_secs ? `${Math.round(p.duration_secs / 86400)} d` : 'never expires';
    return `**${p.label}** — ${price}\n\`${lanes} · ${life}\``;
  });
  return reply(interaction, {
    embeds: [card('Plans').setDescription(rows.join('\n\n') || 'No plans.')],
  });
}

async function cmdKey(interaction) {
  const j = await shop(`/api/bot/license?discord_id=${encodeURIComponent(interaction.user.id)}`);
  if (!j.license) {
    return reply(interaction, {
      embeds: [card('No active key', 0xF2B45C)
        .setDescription(`Nothing active on <@${interaction.user.id}>. Open the shop and pick a tier — or claim the free one.`)],
    });
  }
  const l = j.license;
  return reply(interaction, {
    embeds: [card('Your key')
      .setDescription('```\n' + l.key + '\n```\nOnly you can see this message.')
      .addFields(
        { name: 'Plan', value: String(l.plan_id), inline: true },
        { name: 'Lanes', value: String(l.max_lanes ?? '—'), inline: true },
        { name: 'Expires', value: l.expires_at ? when(l.expires_at) : 'never', inline: true },
        { name: 'Checks today', value: `${l.checks_today ?? 0}${l.max_checks_per_day ? ' / ' + l.max_checks_per_day : ''}`, inline: true },
      )],
  });
}

async function cmdPing(interaction) {
  const t = Date.now();
  const j = await shop('/api/bot/ping');
  const ms = Date.now() - t;
  return reply(interaction, {
    embeds: [card('API up', 0x5FD08A).setDescription(`\`${j.service}\` answered in **${ms} ms** — ${j.time}`)],
  });
}

async function cmdVerify(interaction) {
  let role = memberRoleFor(interaction.guild);
  if (!role) {
    await interaction.guild.roles.fetch().catch(() => null);
    role = memberRoleFor(interaction.guild);
  }
  if (!role) {
    return reply(interaction, { content: 'No **member** role found. Create it or set MEMBER_ROLE_ID — verification is off.' });
  }
  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId('vt:verify')
      .setLabel('Verify')
      .setStyle(ButtonStyle.Primary),
  );
  return interaction.reply({
    embeds: [card('Verification')
      .setDescription('Press the button below to receive the **member** role. One click, nothing else.')],
    components: [row],
  });
}

/* The button is the whole verification: no account scraping, no mass DMs, no
   API abuse. Discord already knows who pressed it. */
async function onButton(interaction) {
  if (interaction.customId.startsWith('vt:dmall:')) return onDmallButton(interaction);
  if (interaction.customId !== 'vt:verify') return;
  const member = interaction.member;
  if (!member) {
    return interaction.reply({ content: 'Only members of the server can verify.', flags: MessageFlags.Ephemeral });
  }
  let role = memberRoleFor(interaction.guild);
  if (!role) {
    await interaction.guild.roles.fetch().catch(() => null);
    role = memberRoleFor(interaction.guild);
  }
  if (!role) {
    return interaction.reply({ content: 'No **member** role found — verification is off.', flags: MessageFlags.Ephemeral });
  }
  if (member.roles.cache.has(role.id)) {
    return interaction.reply({ content: 'You already have the member role.', flags: MessageFlags.Ephemeral });
  }
  try {
    await member.roles.add(role, 'Verified via button');
  } catch (err) {
    const msg = err && err.code === 50013
      ? 'I cannot assign **member** — move my role above it in Server Settings → Roles.'
      : 'Could not assign the role: ' + cut((err && err.message) || 'unknown', 120);
    return interaction.reply({ content: msg, flags: MessageFlags.Ephemeral });
  }
  return interaction.reply({ content: 'Verified. Welcome in.', flags: MessageFlags.Ephemeral });
}

/* ------------------------------------------------------------------- owner */
function ownerOnly(interaction) {
  if (isOwner(interaction.user.id)) return true;
  reply(interaction, { content: 'That command belongs to the owner.' });
  return false;
}

async function cmdGenkey(interaction) {
  if (!ownerOnly(interaction)) return;
  const user = interaction.options.getString('user', true).trim();
  const plan = interaction.options.getString('plan', true);

  if (!/^\d{5,32}$/.test(user)) return reply(interaction, { content: 'That is not a Discord id.' });

  const j = await shop('/api/bot/genkey', { method: 'POST', body: { discord_id: user, plan } });
  let buyer = false;
  if (plan !== 'free') {
    try { buyer = await grantBuyer(interaction.guild, user); }
    catch (err) { console.warn('[bot] buyer role', err.message); }
  }
  return reply(interaction, {
    embeds: [card('Key issued', 0x5FD08A)
      .setDescription('```\n' + j.key + '\n```')
      .addFields(
        { name: 'Account', value: `<@${user}>`, inline: true },
        { name: 'Plan', value: `${j.plan_label} (${j.plan_id})`, inline: true },
        { name: 'Expires', value: j.expires_at ? when(j.expires_at) : 'never', inline: true },
        { name: 'Role', value: plan === 'free' ? 'free tier — no buyer role' : buyer ? 'buyer granted' : 'buyer not granted', inline: true },
      )
      .setFooter({ text: 'Bound to that account at birth. It shows up in their vault too.' })],
  });
}

async function cmdOrders(interaction) {
  if (!ownerOnly(interaction)) return;
  const limit = interaction.options.getInteger('limit') || 10;
  const j = await shop('/api/bot/orders');
  const rows = (j.orders || []).slice(0, limit);

  if (!rows.length) {
    return reply(interaction, {
      embeds: [card('No pending orders').setDescription(`Watching \`${j.address}\`.`)],
    });
  }

  const lines = rows.map(o => {
    const seen = o.confirms > 0 ? '✅ confirmed' : o.seen_at ? '👀 seen in mempool' : '⏳ waiting';
    return `**${o.ref}** · ${o.plan_id} · ${eur(Math.round(o.eur * 100))}\n` +
      `\`${ltc(o.sats)}\` · <@${o.discord_id}> · ${seen}\n` +
      `created ${when(o.created_at)} · expires ${when(o.expires_at)}`;
  });

  return reply(interaction, {
    embeds: [card('Pending invoices')
      .setDescription(cut(lines.join('\n\n'), 3800))
      .setFooter({ text: `${j.orders.length} open · /confirm ref [txid] to settle one` })],
  });
}

async function cmdConfirm(interaction) {
  if (!ownerOnly(interaction)) return;
  const ref = interaction.options.getString('ref', true).trim().toUpperCase();
  const txid = interaction.options.getString('txid') || '';

  const body = { ref };
  if (txid.trim()) body.txid = txid.trim();

  const j = await shop('/api/bot/order/confirm', { method: 'POST', body });

  if (j.ok === false) {
    return reply(interaction, {
      embeds: [card('Nothing to settle yet', 0xF2B45C)
        .setDescription(`**${ref}** is still \`${j.status}\`. The explorer is swept every minute and the invoice polls every five seconds — nothing matching on chain so far.`)],
    });
  }

  return reply(interaction, {
    embeds: [card('Order settled', 0x5FD08A)
      .setDescription(j.key
        ? '```\n' + j.key + '\n```\nKey minted and bound to the buyer.'
        : `**${ref}** approved.`)
      .addFields({ name: 'Reference', value: ref, inline: true })],
  });
}

async function cmdRevoke(interaction) {
  if (!ownerOnly(interaction)) return;
  const key = interaction.options.getString('key', true).trim();
  const reason = interaction.options.getString('reason') || 'bot';

  const j = await shop('/api/bot/revoke', { method: 'POST', body: { key, reason } });
  return reply(interaction, {
    embeds: [card('Key revoked', 0xF0738A)
      .setDescription(`\`${j.revoked || key}\` no longer opens anything.`)],
  });
}

async function cmdStats(interaction) {
  if (!ownerOnly(interaction)) return;
  const s = await shop('/api/bot/stats');
  return reply(interaction, {
    embeds: [card('Shop')
      .addFields(
        { name: 'Keys', value: String(s.keys), inline: true },
        { name: 'Checks', value: String(s.checks), inline: true },
        { name: 'Hits', value: String(s.hits), inline: true },
        { name: 'Jobs', value: String(s.jobs), inline: true },
        { name: 'Lanes', value: String(s.lanes), inline: true },
        { name: 'Checks/s', value: String(s.cps), inline: true },
      )],
  });
}

/* ------------------------------------------------------------------ extras */
const pendingDmall = new Map();
const drops = new Map();
const DROP_STATE_FILE = process.env.DROP_STATE_FILE || path.join(process.cwd(), 'drop-state.json');
const DROP_POLL_MS = 4000;

setInterval(() => {
  const now = Date.now();
  for (const [id, job] of pendingDmall) if (job.expiresAt < now) pendingDmall.delete(id);
}, 300_000).unref?.();

/* Guild members over REST, 1000 a page. Gateway member fetch needs the
   privileged Server Members intent; the REST list does not. */
async function listGuildMembers(guildId) {
  const all = [];
  let after = '0';
  for (let page = 0; page < 50; page += 1) {
    const res = await fetch(
      `https://discord.com/api/v10/guilds/${guildId}/members?limit=1000&after=${after}`,
      { headers: { Authorization: `Bot ${DISCORD_BOT_TOKEN}` } },
    );
    if (!res.ok) throw Object.assign(new Error('HTTP_' + res.status), { status: res.status });
    const batch = await res.json();
    if (!Array.isArray(batch) || !batch.length) break;
    all.push(...batch);
    if (batch.length < 1000) break;
    after = batch[batch.length - 1].user.id;
  }
  return all;
}

function dmText(template, member, guild, ping) {
  const mention = `<@${member.id}>`;
  let out = String(template)
    .replaceAll('{mention}', mention)
    .replaceAll('{name}', member.displayName || member.user.username)
    .replaceAll('{server}', guild ? guild.name : 'the server');
  if (ping && !String(template).includes('{mention}')) out = mention + ' ' + out;
  return cut(out, 2000);
}

async function cmdEmbed(interaction) {
  if (!ownerOnly(interaction)) return;
  const rawTitle = interaction.options.getString('titre', true).trim();
  let message = interaction.options.getString('message') || '';
  let title = rawTitle;
  if (!message) {
    const m = rawTitle.match(/^(.+?)\s*[｜|]\s*([\s\S]+)$/);
    if (m) { title = m[1].trim(); message = m[2].trim(); }
  }
  title = cut(title, 256);
  message = cut(message, 4000);
  const colour = hexColor(interaction.options.getString('couleur'));
  const channel = interaction.options.getChannel('channel') || interaction.channel;
  if (!channel || typeof channel.send !== 'function') {
    return reply(interaction, { content: 'Pick a text channel.' });
  }
  const embed = new EmbedBuilder().setColor(colour).setTitle(title || 'VOIDTAG');
  if (message) embed.setDescription(message);
  try {
    await channel.send({ embeds: [embed] });
  } catch (err) {
    return reply(interaction, { content: 'Could not post: ' + explain(err) });
  }
  return reply(interaction, { content: `Embed posted in <#${channel.id}>.` });
}

async function cmdDmall(interaction) {
  if (!ownerOnly(interaction)) return;
  if (!interaction.guild) return reply(interaction, { content: 'Use this in the server.' });
  const text = cut(interaction.options.getString('message', true).trim(), 1800);
  const ping = interaction.options.getBoolean('ping') ?? true;
  if (!text) return reply(interaction, { content: 'Empty message.' });

  let raw = [];
  try {
    raw = await listGuildMembers(interaction.guildId);
  } catch (err) {
    return reply(interaction, { content: 'Cannot list members: ' + explain(err) });
  }
  const targets = raw
    .filter(m => m && m.user && !m.user.bot)
    .map(m => ({
      id: m.user.id,
      displayName: m.nick || m.user.global_name || m.user.username,
      user: m.user,
    }));
  if (!targets.length) return reply(interaction, { content: 'No members to DM.' });

  const id = crypto.randomBytes(6).toString('hex');
  pendingDmall.set(id, {
    ownerId: OWNER,
    guildId: interaction.guildId,
    text,
    ping,
    memberIds: targets.map(m => m.id),
    expiresAt: Date.now() + 15 * 60_000,
  });

  const preview = dmText(text, targets[0], interaction.guild, ping);
  const e = card('DM all — confirmation', 0xF2B45C)
    .setDescription(`This will DM **${targets.length} member(s)**${ping ? ' with a mention (ping)' : ''}.\n\nPreview:\n${cut(preview, 500)}`)
    .setFooter({ text: 'Confirm within 15 minutes.' });
  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`vt:dmall:confirm:${id}`).setLabel('Send DMs').setStyle(ButtonStyle.Danger),
    new ButtonBuilder().setCustomId(`vt:dmall:cancel:${id}`).setLabel('Cancel').setStyle(ButtonStyle.Secondary),
  );
  return reply(interaction, { embeds: [e], components: [row] });
}

async function onDmallButton(interaction) {
  const parts = String(interaction.customId || '').split(':');
  const action = parts[2];
  const id = parts[3];
  const job = pendingDmall.get(id);
  if (!job) {
    return interaction.reply({ content: 'This DM confirmation expired. Run `/dmall` again.', flags: MessageFlags.Ephemeral });
  }
  if (!isOwner(interaction.user.id)) {
    return interaction.reply({ content: 'That command belongs to the owner.', flags: MessageFlags.Ephemeral });
  }
  if (action === 'cancel') {
    pendingDmall.delete(id);
    return interaction.update({ embeds: [card('DM all cancelled', 0xF2B45C).setDescription('No DM sent.')], components: [] });
  }
  if (action !== 'confirm') return;
  pendingDmall.delete(id);

  await interaction.deferUpdate();
  const guild = interaction.guild;
  const ids = job.memberIds;
  let sent = 0;
  let failed = 0;
  const statusEmbed = (title, text, colour = 0x8B7CF6) =>
    card(title, colour).setDescription(text);

  await interaction.editReply({ embeds: [statusEmbed('DM all — sending', `0 / ${ids.length} processed…`)], components: [] });

  const queue = [...ids];
  const worker = async () => {
    for (;;) {
      const memberId = queue.shift();
      if (!memberId) return;
      const user = await client.users.fetch(memberId).catch(() => null);
      if (!user || user.bot) continue;
      try {
        await user.send({
          content: dmText(job.text, {
            id: user.id,
            displayName: user.globalName || user.username,
            user,
          }, guild, job.ping),
        });
        sent += 1;
      } catch (_) {
        failed += 1;
      }
      const processed = sent + failed;
      if (processed % 10 === 0) {
        try {
          await interaction.editReply({
            embeds: [statusEmbed('DM all — sending', `**${processed} / ${ids.length}** processed — ${sent} sent, ${failed} failed.`)],
            components: [],
          });
        } catch (_) { /* message gone */ }
      }
    }
  };
  await Promise.all(Array.from({ length: 3 }, worker));

  const done = card('DM all finished', sent > 0 ? 0x5FD08A : 0xF2B45C)
    .setDescription(`**${sent}** DM sent · **${failed}** failed (DMs closed or member left).`)
    .addFields({ name: 'Total', value: String(ids.length), inline: true });
  await interaction.editReply({ embeds: [done], components: [] }).catch(() => {});
}

async function cmdPrices(interaction) {
  await interaction.deferReply();
  try {
    const j = await shop('/api/plans');
    const blurbs = {
      free: 'Starter tier — one free key per account.',
      day: 'Short burst — test a category for a day.',
      week: 'Most popular — a full week of hunting.',
      month: 'Long grind — lower cost per day.',
      lifetime: 'Best value — never expires.',
    };
    const e = card('Prices', 0x8B7CF6)
      .setDescription('21 categories. BYOP — your proxies, our engine. Instant key in your vault. Pay with Litecoin or PayPal. Every paid plan includes the **buyer** role on Discord.');
    for (const p of j.plans || []) {
      const price = Number(p.price_cents) === 0 ? 'Free' : eur(p.price_cents);
      const feats = [
        `${num(p.max_lanes)} lanes`,
        `${num(p.max_checks_per_day)} checks/day`,
        p.allow_export ? 'CSV export' : 'no export',
      ];
      if (p.duration_secs) {
        const days = Math.round(p.duration_secs / 86400);
        feats.push(days === 1 ? '1 day' : `${days} days`);
      } else {
        feats.push(p.id === 'free' ? 'starter' : 'never expires');
      }
      const value = (p.strike_cents ? `~~${eur(p.strike_cents)}~~ · ` : '') + feats.join(' · ') + '\n' + (blurbs[p.id] || '');
      e.addFields({ name: `${p.label} — ${price}`, value, inline: false });
    }
    e.setFooter({ text: `Live from ${siteHost} · Most popular: 7 Days · Best value: Lifetime` });
    return interaction.editReply({ embeds: [e] });
  } catch (err) {
    return interaction.editReply({ content: explain(err) });
  }
}

async function cmdBooster(interaction) {
  const e = card('Boost the server', 0xF2B45C)
    .setDescription('Boosting VOIDTAG keeps the server visible and unlocks perks tied to your Discord account. Tiers stack — the highest active tier applies.')
    .addFields(
      { name: '1 Boost — Supporter', value: '• **buyer** role for 30 days\n• **15% off** any plan\n• **1 free 24h key** per month\n• priority queue on scans' },
      { name: '2 Boosts — Patron', value: '• everything in Supporter\n• **25% off** any plan\n• **+25% lanes** on any purchase\n• private boosters channel + early drop access' },
      { name: '3 Boosts — Founder', value: '• everything in Patron\n• **35% off** any plan\n• **1 free 7-day key** per month\n• custom role colour + name on the boosters board' },
    )
    .setFooter({ text: 'Perks are tied to your Discord account and roll out with the next site update.' });
  return interaction.reply({ embeds: [e] });
}

/* ----------------------------------------------------------------- drop feed */
function loadDropState() {
  try {
    if (!fs.existsSync(DROP_STATE_FILE)) return;
    const raw = JSON.parse(fs.readFileSync(DROP_STATE_FILE, 'utf8'));
    for (const saved of Array.isArray(raw) ? raw : []) {
      if (!saved || !saved.guildId || !saved.channelId) continue;
      drops.set(saved.guildId, {
        guildId: saved.guildId,
        channelId: saved.channelId,
        enabled: true,
        lastHitId: Number(saved.lastHitId) || 0,
        runId: saved.runId || null,
        active: Boolean(saved.active),
        last: saved.last || null,
        timer: null,
        busy: false,
      });
    }
  } catch (err) {
    console.warn('[drop] load', err.message);
  }
}

function saveDropState() {
  const out = [...drops.values()].filter(d => d.enabled).map(d => ({
    guildId: d.guildId,
    channelId: d.channelId,
    lastHitId: d.lastHitId,
    runId: d.runId,
    active: d.active,
    last: d.last,
  }));
  try {
    fs.writeFileSync(DROP_STATE_FILE, JSON.stringify(out, null, 2));
  } catch (err) {
    console.warn('[drop] save local', err.message);
  }
  const first = out[0] || null;
  const body = first ? { enabled: true, ...first } : { enabled: false };
  shop('/api/bot/drop/config', { method: 'POST', body })
    .catch(err => console.warn('[drop] save remote', err.message));
}

function startDropTimer(drop) {
  if (drop.timer) clearInterval(drop.timer);
  drop.timer = setInterval(() => {
    pollDrop(drop).catch(err => console.warn('[drop] poll', err.message));
  }, DROP_POLL_MS);
  drop.timer.unref?.();
  pollDrop(drop).catch(err => console.warn('[drop] poll', err.message));
}

function stopDropTimer(drop) {
  if (drop.timer) clearInterval(drop.timer);
  drop.timer = null;
}

async function resumeDrops() {
  loadDropState();
  try {
    const j = await shop('/api/bot/drop/config');
    if (j && j.ok) {
      drops.clear();
      const saved = j.config;
      if (saved && saved.enabled && saved.guildId && saved.channelId) {
        drops.set(saved.guildId, {
          guildId: saved.guildId,
          channelId: saved.channelId,
          enabled: true,
          lastHitId: Number(saved.lastHitId) || 0,
          runId: saved.runId || null,
          active: Boolean(saved.active),
          last: saved.last || null,
          timer: null,
          busy: false,
        });
      }
    }
  } catch (err) {
    console.warn('[drop] remote config, using local file:', err.message);
  }
  for (const drop of drops.values()) if (drop.enabled) startDropTimer(drop);
}

function runStartEmbed(live, job, stats) {
  const mode = (job && job.mode) || 'random';
  const lanes = Number((job && job.lanes) || 0);
  const cats = job && job.preset ? String(job.preset).split(',').filter(Boolean) : [];
  const budget = Number(stats.budget ?? (live && live.budget) ?? 0);
  const e = card('Hunting', 0x8B7CF6)
    .setDescription(`**Hunting**\n\`${mode}\` · **${num(lanes)} lanes** · **${cats.length || '—'} categories**`)
    .addFields(
      { name: 'Budget', value: `${num(budget)} checks`, inline: true },
      { name: 'Lanes', value: num(lanes), inline: true },
      { name: 'Mode', value: mode, inline: true },
    )
    .setFooter({ text: `VOIDTAG · run started${job && job.started_at ? ' · ' + when(job.started_at) : ''}` });
  return addThumb(e);
}

function hitEmbed(hit, { job, live, stats }) {
  const checked = Number(stats.checked ?? (live && live.checked) ?? 0);
  const budget = Number(stats.budget ?? (live && live.budget) ?? 0);
  const open = Number(stats.open ?? (live && live.open) ?? 0);
  const cps = Number(stats.cps ?? (live && live.cps) ?? 0);
  const lanes = Number((job && job.lanes) || 0);
  const started = job && job.started_at ? Date.parse(job.started_at) : 0;
  const elapsed = started ? Math.max(0, Date.now() - started) : 0;
  const remaining = Math.max(0, budget - checked);
  const eta = cps > 0 && remaining > 0 ? (remaining / cps) * 1000 : null;
  const rate = checked > 0 ? (open / checked * 100).toFixed(2) : '0.00';
  const handle = String(hit.username || '').replace(/`/g, '');
  const e = card('Username available', 0x5FD08A)
    .setDescription('`' + handle + '`\n```\n' + progressBar(checked, budget) + '\n```\n**' + num(checked) + ' of ' + num(budget) + ' checked**\n**' + num(open) + ' total hits** · **' + num(cps) + ' checks/s** · **' + num(lanes) + ' lanes**')
    .addFields(
      { name: 'Preset', value: String(hit.preset || '—').slice(0, 100), inline: true },
      { name: 'Elapsed', value: elapsed ? fmtDur(elapsed) : '—', inline: true },
      { name: 'ETA', value: eta != null ? fmtDur(eta) : '—', inline: true },
      { name: 'Hit rate', value: rate + '%', inline: true },
    )
    .setFooter({ text: 'VOIDTAG · live hit' + (hit.checked_at ? ' · ' + when(hit.checked_at) : '') });
  return addThumb(e);
}

function runEndEmbed(job, stats) {
  const status = (job && job.status) || 'done';
  const done = status === 'done';
  const checked = Number(stats.checked || 0);
  const budget = Math.max(1, Number(stats.budget || checked || 1));
  const open = Number(stats.open || 0);
  const cps = Number(stats.cps || 0);
  const started = job && job.started_at ? Date.parse(job.started_at) : 0;
  const stopped = job && job.stopped_at ? Date.parse(job.stopped_at) : 0;
  const dur = started ? Math.max(0, (stopped || Date.now()) - started) : 0;
  const e = card(done ? 'Run complete' : 'Run stopped', done ? 0x5FD08A : 0xF2B45C)
    .setDescription(`**${num(open)} hits** out of **${num(checked)}** checked\n\`\`\`\n${progressBar(checked, budget)}\n\`\`\``)
    .addFields(
      { name: 'Average speed', value: `${num(cps)} checks/s`, inline: true },
      { name: 'Duration', value: dur ? fmtDur(dur) : '—', inline: true },
      { name: 'Status', value: status, inline: true },
    );
  return addThumb(e);
}

async function pollDrop(drop) {
  if (!drop || !drop.enabled || drop.busy || !OWNER) return;
  drop.busy = true;
  try {
    const j = await shop(`/api/bot/drop?discord_id=${encodeURIComponent(OWNER)}&after=${Math.max(0, Number(drop.lastHitId) || 0)}`);
    const channel = await client.channels.fetch(drop.channelId).catch(() => null);
    if (!channel || typeof channel.send !== 'function') {
      drop.enabled = false;
      stopDropTimer(drop);
      saveDropState();
      return;
    }

    const live = j.live || null;
    const job = j.job || null;
    const jobCounters = parseCounters(job && job.counters);
    const liveStats = live ? { ...live } : null;
    const stats = liveStats || jobCounters || drop.last || {};

    if (live && live.id) {
      if (!drop.runId || drop.runId !== live.id) {
        drop.runId = live.id;
        drop.active = true;
        drop.last = stats;
        saveDropState();
        await channel.send({ embeds: [runStartEmbed(live, job && job.id === live.id ? job : null, stats)] });
      } else {
        drop.active = true;
        drop.last = stats;
      }
    } else if (drop.active) {
      const ended = job && drop.runId && job.id === drop.runId ? job : null;
      const finalStats = ended ? parseCounters(ended.counters) : { ...(drop.last || {}) };
      drop.active = false;
      drop.runId = null;
      drop.last = finalStats;
      saveDropState();
      await channel.send({ embeds: [runEndEmbed(ended, finalStats)] });
    }

    for (const hit of j.hits || []) {
      const hitStats = liveStats || jobCounters || drop.last || {};
      const embed = hitEmbed(hit, { job, live, stats: hitStats });
      await channel.send({ embeds: [embed] });
      try {
        const owner = await client.users.fetch(OWNER);
        await owner.send({ embeds: [embed] });
      } catch (_) { /* owner DMs closed */ }
      drop.lastHitId = Number(hit.id) || drop.lastHitId;
      saveDropState();
    }
  } finally {
    drop.busy = false;
  }
}

async function cmdDrop(interaction) {
  if (!ownerOnly(interaction)) return;
  if (!interaction.guild) return reply(interaction, { content: 'Use this in the server.' });
  const action = interaction.options.getString('action', true);
  const guildId = interaction.guildId;

  if (action === 'status') {
    const d = drops.get(guildId);
    if (!d || !d.enabled) {
      return reply(interaction, {
        embeds: [card('Drop feed', 0xF2B45C).setDescription('Drop feed is **off**. Use `/drop action:start channel:#channel`.')],
      });
    }
    return reply(interaction, {
      embeds: [card('Drop feed', 0x5FD08A).setDescription(`**On** in <#${d.channelId}>.\nLast hit id: \`${d.lastHitId}\`\nCurrent run: ${d.active ? 'live' : 'none'}`)],
    });
  }

  if (action === 'stop') {
    const d = drops.get(guildId);
    if (d) {
      d.enabled = false;
      stopDropTimer(d);
      drops.delete(guildId);
      saveDropState();
    }
    return reply(interaction, {
      embeds: [card('Drop feed', 0xF2B45C).setDescription('Drop feed **off**. No more public embeds or hit DMs.')],
    });
  }

  if (!OWNER) return reply(interaction, { content: 'OWNER_ID is not set.' });
  const target = interaction.options.getChannel('channel');
  if (!target || typeof target.isTextBased !== 'function' || !target.isTextBased()) {
    return reply(interaction, { content: 'Pick a text channel: `/drop action:start channel:#channel`.' });
  }
  const me = interaction.guild.members.me || await interaction.guild.members.fetch(client.user.id).catch(() => null);
  const perms = target.permissionsFor(me);
  if (!perms || !perms.has('ViewChannel') || !perms.has('SendMessages') || !perms.has('EmbedLinks')) {
    return reply(interaction, { content: 'I cannot post embeds in that channel — check View Channel, Send Messages, Embed Links.' });
  }

  let baseline = 0;
  try {
    const j = await shop(`/api/bot/drop?discord_id=${encodeURIComponent(OWNER)}&after=0`);
    baseline = Number(j.max_hit_id) || 0;
  } catch (err) {
    return reply(interaction, { content: 'Feed API: ' + explain(err) });
  }

  const old = drops.get(guildId);
  if (old) stopDropTimer(old);
  const d = {
    guildId,
    channelId: target.id,
    enabled: true,
    lastHitId: baseline,
    runId: null,
    active: false,
    last: null,
    timer: null,
    busy: false,
  };
  drops.set(guildId, d);
  saveDropState();
  startDropTimer(d);
  return reply(interaction, {
    embeds: [card('Drop feed', 0x5FD08A).setDescription(`Live feed **on** in <#${target.id}>.\nI watch your scans, post **Hunting / live hit / Run complete** embeds there, and DM you on every new hit.`)],
  });
}

/* -------------------------------------------------------------------- boot */
client.once(Events.ClientReady, async c => {
  console.log(`[bot] ${c.user.tag} — ${c.guilds.cache.size} guild(s)`);

  const rest = new REST({ version: '10' }).setToken(DISCORD_BOT_TOKEN);
  try {
    if (DISCORD_GUILD_ID) {
      await rest.put(Routes.applicationGuildCommands(c.user.id, DISCORD_GUILD_ID), { body: commands });
      console.log(`[bot] ${commands.length} commands registered on guild ${DISCORD_GUILD_ID} (instant)`);
    } else {
      await rest.put(Routes.applicationCommands(c.user.id), { body: commands });
      console.log(`[bot] ${commands.length} global commands registered (up to 1 h to appear)`);
    }
  } catch (err) {
    console.error('[bot] command registration failed:', err.message);
  }
  resumeDrops();
});

client.on(Events.Error, err => console.error('[bot] gateway:', err.message));

process.on('SIGINT', () => { console.log('[bot] shutting down'); client.destroy(); process.exit(0); });
process.on('SIGTERM', () => { console.log('[bot] shutting down'); client.destroy(); process.exit(0); });
process.on('unhandledRejection', err => console.error('[bot] unhandled:', err && err.message));

/* On a free PaaS (Render etc.) the bot has to look like a web service or the
   instance never stays up. With PORT set — and only then — a tiny 200 answers
   the pinger; locally the bot opens no port at all. */
if (process.env.PORT) {
  const port = Number(process.env.PORT) || 3000;
  http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('voidtag bot ok');
  }).listen(port, () => console.log(`[bot] health on :${port}`));
}

client.login(DISCORD_BOT_TOKEN);
