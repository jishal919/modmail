require('dotenv').config({ path: `${__dirname}/.env` });

const { Client, Intents, MessageActionRow, MessageSelectMenu, MessageEmbed, WebhookClient } = require('discord.js');
const sqlite3 = require('sqlite3').verbose();
const path = require('path');
const {
    parseModeratorBotIds,
    isModeratorBot,
    shouldProcessMessage,
    canRunModeratorCommand,
    nextAssignedModId,
    addResponderId,
    pingIdsForTicket,
    mentionedUserIds,
    containsPing,
    isBotAutoReply,
    escalationTarget
} = require('./moderatorAuth');

// Allowlisted moderator bots (e.g. Jewel) may reply and run ticket commands
// inside guild ticket threads only. Unset/empty means no bot moderator.
const MODERATOR_BOT_IDS = parseModeratorBotIds(process.env.MODERATOR_BOT_IDS);
// !escalate pings the existing SUPPORT_ROLE_ID role(s) inside the thread.

const THEME = '#16C9E8';
const THREAD_LOGS_CHANNEL_ID = (process.env.THREAD_LOGS_CHANNEL_ID || process.env.LOG_CHANNEL_ID || '1572640189489348699').trim();
const INITIAL_TICKET_ID = 54367;
const WARNING_DELAY = 5 * 60 * 1000;
const CLOSE_DELAY = 10 * 60 * 1000;
const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'modmail.db');

const client = new Client({
    intents: [Intents.FLAGS.GUILDS, Intents.FLAGS.GUILD_MEMBERS, Intents.FLAGS.GUILD_MESSAGES, Intents.FLAGS.DIRECT_MESSAGES],
    partials: ['CHANNEL', 'MESSAGE']
});
const db = new sqlite3.Database(DB_PATH);
const webhookParts = process.env.WELCOME_WEBHOOK_URL?.match(/\/webhooks\/(\d+)\/([^/]+)/);
const welcomeWebhook = webhookParts ? new WebhookClient({ id: webhookParts[1], token: webhookParts[2] }) : null;
const BAN_DURATION_MS = 10 * 24 * 60 * 60 * 1000;
const inactivityTimers = new Map();
const closingTickets = new Set();
const frozenThreads = new Set();

const products = {
    'terminal-lite-messenger': { label: 'Terminal Lite Messenger', channelId: '1272106705437589607' },
    'terminal-music-player': { label: 'Terminal Music Player', channelId: '1272838287354232852' },
    ipem: { label: 'IPEM', channelId: '1272106797242777650' },
    discord: { label: 'Discord', channelId: '1272107008371462204' },
    others: { label: 'Others', channelId: '1272107042588590092' }
};

function run(sql, values = []) {
    return new Promise((resolve, reject) => db.run(sql, values, function (error) {
        if (error) reject(error); else resolve(this);
    }));
}
function get(sql, values = []) {
    return new Promise((resolve, reject) => db.get(sql, values, (error, row) => error ? reject(error) : resolve(row)));
}
function all(sql, values = []) {
    return new Promise((resolve, reject) => db.all(sql, values, (error, rows) => error ? reject(error) : resolve(rows)));
}

async function migrateDatabase() {
    await run(`CREATE TABLE IF NOT EXISTS threads (
        user_id TEXT PRIMARY KEY, thread_channel_id TEXT, status TEXT NOT NULL,
        initial_message TEXT, last_interaction_time INTEGER, category TEXT
    )`);
    const columns = await all('PRAGMA table_info(threads)');
    const names = new Set(columns.map(column => column.name));
    const additions = {
        ticket_id: 'TEXT', created_at: 'INTEGER', closed_at: 'INTEGER',
        closure_reason: 'TEXT', closed_by: 'TEXT', last_moderator_message_at: 'INTEGER',
        inactivity_warning_sent_at: 'INTEGER', assigned_mod_id: 'TEXT', responder_ids: 'TEXT',
        is_frozen: 'INTEGER', ban_expires_at: 'INTEGER'
    };
    for (const [name, type] of Object.entries(additions)) {
        if (!names.has(name)) await run(`ALTER TABLE threads ADD COLUMN ${name} ${type}`);
    }
    await run('CREATE TABLE IF NOT EXISTS bot_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
    await run(`CREATE TABLE IF NOT EXISTS forwarded_messages (
        thread_message_id TEXT PRIMARY KEY, dm_message_id TEXT NOT NULL,
        user_id TEXT NOT NULL, created_at INTEGER
    )`);
}

function parseIdList(raw) {
    return String(raw || '')
        .split(',')
        .map(id => id.trim())
        .filter(id => /^\d+$/.test(id));
}

function getSupportNotificationConfig() {
    const roleIds = parseIdList(process.env.SUPPORT_ROLE_ID);
    const mentions = roleIds.map(id => `<@&${id}>`).join(' ');
    return { roleIds, mentions };
}

function formatDateTime(timestamp) {
    const parts = new Intl.DateTimeFormat('en-GB', {
        day: '2-digit',
        month: 'long',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        hour12: true
    }).formatToParts(new Date(timestamp));
    const map = Object.fromEntries(parts.map(part => [part.type, part.value]));
    return `${map.day} ${map.month} ${map.year}, ${map.hour}:${map.minute} ${String(map.dayPeriod || '').toUpperCase()}`.trim();
}

function supportEmbed(title, description, color = THEME) {
    return new MessageEmbed().setTitle(title).setDescription(description).setColor(color).setTimestamp();
}
function userMessageEmbed(author, content) {
    return new MessageEmbed().setAuthor(author.username, author.displayAvatarURL({ dynamic: true }))
        .setDescription(content || '*No text content*').setColor(THEME).setTimestamp();
}
function ticketMenu() {
    return new MessageActionRow().addComponents(
        new MessageSelectMenu().setCustomId('select-product').setPlaceholder('Choose the product you need help with').addOptions([
            { label: 'Terminal Lite Messenger', description: 'Support for Terminal Lite Messenger', value: 'terminal-lite-messenger', emoji: '💬' },
            { label: 'Terminal Music Player', description: 'Support for Terminal Music Player', value: 'terminal-music-player', emoji: '🎵' },
            { label: 'IPEM', description: 'Intelligent Program Environment Maintainer', value: 'ipem', emoji: '🧠' },
            { label: 'Discord', description: 'Discord community support', value: 'discord', emoji: '💠' },
            { label: 'Others', description: 'Anything else related to Terminal', value: 'others', emoji: '🔧' }
        ])
    );
}

async function fetchThreadLogsChannel() {
    if (!THREAD_LOGS_CHANNEL_ID) return null;
    const channel = await client.channels.fetch(THREAD_LOGS_CHANNEL_ID).catch(() => null);
    if (!channel?.send) throw new Error('thread-logs channel is unavailable');
    return channel;
}

async function logTicketOpened({ ticketId, userId, threadId, categoryLabel, openedAt }) {
    try {
        const channel = await fetchThreadLogsChannel();
        if (!channel) return;
        const embed = new MessageEmbed()
            .setColor(THEME)
            .setTitle('🎫 Ticket Opened')
            .addFields(
                { name: 'Ticket ID', value: `\`${ticketId}\``, inline: true },
                { name: 'Opened By', value: `<@${userId}>`, inline: true },
                { name: 'Thread', value: `<#${threadId}>`, inline: true },
                { name: 'Category', value: categoryLabel, inline: true },
                { name: 'Opened At', value: formatDateTime(openedAt), inline: true }
            )
            .setTimestamp(openedAt);
        const { roleIds, mentions } = getSupportNotificationConfig();
        await channel.send({
            ...(mentions ? { content: `Notification: ${mentions}` } : {}),
            embeds: [embed],
            allowedMentions: mentions ? { roles: roleIds } : { parse: [] }
        });
    } catch (error) {
        console.error('[thread-logs] Ticket Opened log failed:', error.message);
    }
}

async function logTicketClosed({ ticketId, categoryLabel, createdByUserId, closedByMention, closedAt, reason, logsUrl }) {
    try {
        const channel = await fetchThreadLogsChannel();
        if (!channel) return;
        const embed = new MessageEmbed()
            .setColor(THEME)
            .setTitle('🔒 Ticket Closed')
            .addFields(
                { name: 'Ticket ID', value: `\`${ticketId}\``, inline: true },
                { name: 'Category', value: categoryLabel, inline: true },
                { name: 'Created By', value: `<@${createdByUserId}>`, inline: true },
                { name: 'Closed By', value: closedByMention, inline: true },
                { name: 'Closed At', value: formatDateTime(closedAt), inline: true },
                { name: 'Closing Reason', value: String(reason || 'No reason provided').slice(0, 1024), inline: false },
                ...(logsUrl ? [{ name: 'See Logs', value: `[View ticket logs](${logsUrl})`, inline: true }] : [])
            )
            .setTimestamp(closedAt);
        await channel.send({
            embeds: [embed],
            allowedMentions: { parse: [] }
        });
    } catch (error) {
        console.error('[thread-logs] Ticket Closed log failed:', error.message);
    }
}

async function logTicketBanned({ ticketId, categoryLabel, userId, bannedByMention, threadId, reason, banExpiresAt }) {
    try {
        const channel = await fetchThreadLogsChannel();
        if (!channel) return;
        const embed = new MessageEmbed()
            .setColor('#FF0000')
            .setTitle('⛔ User Banned')
            .addFields(
                { name: 'Ticket ID', value: `\`${ticketId}\``, inline: true },
                { name: 'Category', value: categoryLabel, inline: true },
                { name: 'Banned User', value: `<@${userId}>`, inline: true },
                { name: 'Banned By', value: bannedByMention, inline: true },
                { name: 'Thread', value: `<#${threadId}>`, inline: true },
                { name: 'Ban Expires', value: formatDateTime(banExpiresAt), inline: true },
                { name: 'Reason', value: String(reason || 'No reason provided').slice(0, 1024), inline: false }
            )
            .setTimestamp();
        await channel.send({ embeds: [embed], allowedMentions: { parse: [] } });
    } catch (error) {
        console.error('[thread-logs] User Banned log failed:', error.message);
    }
}

function clearInactivityTimer(ticketId) {
    const timers = inactivityTimers.get(ticketId);
    if (timers) {
        clearTimeout(timers.warning);
        clearTimeout(timers.close);
        inactivityTimers.delete(ticketId);
    }
}

async function deleteTicketThread(thread, auditReason) {
    if (!thread || typeof thread.isThread !== 'function' || !thread.isThread()) {
        throw new Error('Associated Discord thread is unavailable');
    }
    await thread.delete(auditReason);
}

async function closeTicket(ticket, reasonInput, options = {}) {
    if (!ticket?.user_id) return { closed: false, error: 'Invalid ticket record' };
    if (closingTickets.has(ticket.user_id)) return { closed: false, alreadyClosing: true };

    closingTickets.add(ticket.user_id);
    let current = null;
    try {
        clearInactivityTimer(ticket.ticket_id);
        current = await get('SELECT * FROM threads WHERE user_id = ?', [ticket.user_id]);
        if (!current || current.status !== 'open') {
            return { closed: false, alreadyClosed: true };
        }

        const thread = options.thread || (current.thread_channel_id
            ? await client.channels.fetch(current.thread_channel_id).catch(() => null)
            : null);
        if (!thread || typeof thread.isThread !== 'function' || !thread.isThread()) {
            throw new Error('Associated Discord thread could not be found');
        }

        const isInactivity = Boolean(options.isInactivity || reasonInput === 'inactivity');
        const reason = isInactivity
            ? 'Closed due to inactivity'
            : (String(reasonInput || '').trim() || 'No reason provided');
        const closedByUserId = options.closedByUserId || null;
        const closedByMention = closedByUserId
            ? `<@${closedByUserId}>`
            : (client.user?.id ? `<@${client.user.id}>` : 'System');
        const closedByDb = closedByUserId || 'System';
        const ticketId = current.ticket_id || thread.name || current.thread_channel_id;
        const categoryLabel = products[current.category]?.label || current.category || 'Others';
        const now = Date.now();

        const user = await client.users.fetch(current.user_id).catch(() => null);
        const { prepareTranscript, uploadTranscript } = require('./transcriptManager');
        const transcriptContent = await prepareTranscript(thread, { ...current, ticket_id: ticketId });

        await deleteTicketThread(thread, `Terminal support ticket closed: ${reason}`.slice(0, 512));

        const updateResult = await run(
            "UPDATE threads SET status = ?, closed_at = ?, closure_reason = ?, closed_by = ?, assigned_mod_id = NULL, responder_ids = NULL WHERE user_id = ? AND status = 'open'",
            ['closed', now, reason, closedByDb, current.user_id]
        );
        if (updateResult.changes !== 1) {
            return { closed: false, alreadyClosed: true };
        }

        const logsMessage = await uploadTranscript(
            thread,
            { ...current, ticket_id: ticketId },
            { reason, closedBy: closedByMention, closedAt: now, ticketOwner: user },
            transcriptContent
        ).catch(error => { console.error(`Transcript upload failed for ticket ${ticketId}:`, error); return null; });

        if (user) {
            const title = isInactivity ? 'Ticket Closed – Inactivity' : 'Support ticket closed';
            const description = isInactivity
                ? "This support ticket has been automatically closed because we didn't receive a response within the requested time.\n\nYou're always welcome to create a new support ticket if you need further assistance."
                : `Your ticket **#${ticketId}** has been closed.\n\nReason: ${reason}`;
            await user.send({ embeds: [supportEmbed(title, description, isInactivity ? '#5B6B7A' : THEME)] })
                .catch(error => console.error(`Could not DM user ${current.user_id} on ticket close:`, error.message));
        }

        await logTicketClosed({
            ticketId,
            categoryLabel,
            createdByUserId: current.user_id,
            closedByMention,
            closedAt: now,
            reason,
            logsUrl: logsMessage?.url || null
        });

        return { closed: true, ticketId, threadId: thread.id };
    } catch (error) {
        if (current?.status === 'open' && current.last_moderator_message_at) {
            scheduleInactivity(current);
        }
        console.error(`Failed to close ticket ${current?.ticket_id || ticket.user_id}:`, error);
        return { closed: false, error: error.message };
    } finally {
        closingTickets.delete(ticket.user_id);
    }
}

function scheduleInactivity(ticket, lastModeratorMessageAt = ticket.last_moderator_message_at) {
    clearInactivityTimer(ticket.ticket_id);
    if (!lastModeratorMessageAt || ticket.status !== 'open' || ticket.is_frozen || frozenThreads.has(ticket.user_id)) return;
    const elapsed = Date.now() - Number(lastModeratorMessageAt);
    const warningDelay = Math.max(0, WARNING_DELAY - elapsed);
    const closeDelay = Math.max(0, CLOSE_DELAY - elapsed);
    const warning = setTimeout(async () => {
        const current = await get('SELECT * FROM threads WHERE user_id = ?', [ticket.user_id]);
        if (!current || current.status !== 'open' || current.inactivity_warning_sent_at || Number(current.last_moderator_message_at) !== Number(lastModeratorMessageAt) || Date.now() - Number(lastModeratorMessageAt) >= CLOSE_DELAY) return;
        const user = await client.users.fetch(ticket.user_id).catch(() => null);
        if (user) await user.send({ embeds: [supportEmbed('Ticket Inactivity Warning', "We haven't received a response from you yet.\n\nPlease reply within the next **5 minutes**, or this support ticket will automatically close due to inactivity.", '#5B6B7A')] }).catch(() => null);
        await run('UPDATE threads SET inactivity_warning_sent_at = ? WHERE user_id = ?', [Date.now(), ticket.user_id]);
    }, warningDelay);
    const close = setTimeout(async () => {
        const current = await get('SELECT * FROM threads WHERE user_id = ?', [ticket.user_id]);
        if (!current || current.status !== 'open' || Number(current.last_moderator_message_at) !== Number(lastModeratorMessageAt)) return;
        await closeTicket(current, 'inactivity', { isInactivity: true }).catch(error => console.error('Auto-close failed:', error));
    }, closeDelay);
    inactivityTimers.set(ticket.ticket_id, { warning, close });
}

async function allocateTicket(userId, productKey, initialMessage) {
    await run('BEGIN IMMEDIATE TRANSACTION');
    try {
        const existing = await get('SELECT status FROM threads WHERE user_id = ?', [userId]);
        if (!existing || existing.status !== 'awaiting-product') {
            throw new Error('Ticket is not awaiting product selection');
        }
        const setting = await get("SELECT value FROM bot_settings WHERE key = 'last_ticket_id'");
        let candidate = setting ? Number(setting.value) + 15 + Math.floor(Math.random() * 41) : INITIAL_TICKET_ID;
        let attempts = 0;
        while (attempts++ < 4000) {
            const used = await get('SELECT user_id FROM threads WHERE ticket_id = ? AND status = ?', [String(candidate), 'open']);
            if (!used) break;
            candidate += 15 + Math.floor(Math.random() * 41);
        }
        if (attempts >= 4000) throw new Error('No ticket ID is available');
        const ticketId = String(candidate).padStart(5, '0');
        const now = Date.now();
        await run("INSERT OR REPLACE INTO bot_settings (key, value) VALUES ('last_ticket_id', ?)", [ticketId]);
        const updated = await run(`UPDATE threads SET ticket_id = ?, status = ?, category = ?, initial_message = ?, created_at = ?,
            thread_channel_id = NULL, closed_at = NULL, closure_reason = NULL, closed_by = NULL, last_moderator_message_at = NULL, inactivity_warning_sent_at = NULL, assigned_mod_id = NULL, responder_ids = NULL, is_frozen = 0, ban_expires_at = NULL, last_interaction_time = ?
            WHERE user_id = ? AND status = 'awaiting-product'`,
            [ticketId, 'creating', productKey, initialMessage, now, now, userId]);
        if (updated.changes !== 1) throw new Error('Ticket state changed concurrently');
        await run('COMMIT');
        return { ticketId, createdAt: now };
    } catch (error) {
        await run('ROLLBACK').catch(() => null);
        throw error;
    }
}

client.once('ready', async () => {
    console.log(`Logged in as ${client.user.tag}`);
    client.user.setActivity('Terminal support tickets', { type: 'WATCHING' });
    await migrateDatabase();
    const frozenRows = await all("SELECT user_id FROM threads WHERE status = 'open' AND is_frozen = 1");
    for (const row of frozenRows) frozenThreads.add(row.user_id);
    const openTickets = await all("SELECT * FROM threads WHERE status = 'open' AND last_moderator_message_at IS NOT NULL AND (is_frozen IS NULL OR is_frozen = 0)");
    for (const ticket of openTickets) scheduleInactivity(ticket);
});

client.on('guildMemberAdd', async member => {
    if (!welcomeWebhook) return;
    const embed = new MessageEmbed().setColor(THEME).setTitle('Welcome to Terminal')
        .setDescription(`╭─ **Welcome, ${member}!**\n│ Your username: \`${member.user.username}\`\n╰─ We are glad you are here. Explore the community and reach out whenever you need support.`)
        .setThumbnail(member.user.displayAvatarURL({ dynamic: true })).setFooter('Terminal Community').setTimestamp();
    await welcomeWebhook.send({ embeds: [embed] }).catch(error => console.error('Welcome webhook error:', error.message));
});

async function sendModmailHelp(message) {
    const helpEmbed = new MessageEmbed()
        .setTitle('Bot Command Guide')
        .setDescription('Here are the available commands for interacting with the support bot.')
        .setColor(THEME)
        .addFields(
            { name: '!modmailhelp', value: 'Displays this help message and the available commands.' },
            { name: '!ban [reason]', value: 'Bans the ticket user from the bot for 10 days. Run inside a ticket thread.' },
            { name: '!unban', value: 'Unbans the user and closes/deletes the ticket thread.' },
            { name: '!close [reason]', value: 'Closes and deletes the current ticket thread with an optional reason.' },
            { name: '!freeze', value: 'Pauses the automatic inactivity closure timer for this thread.' },
            { name: '!unfreeze', value: 'Resumes the automatic inactivity closure timer for this thread.' },
            { name: '!note [message]', value: 'Internal staff note. Stays in this thread, never sent to the user. Ping mods/Jewel inside the note to reach them.' },
            { name: '!escalate [reason]', value: 'Freeze this ticket and ping the support role inside the thread for help. Not sent to the user.' },
            { name: '!d (reply to a message)', value: 'Reply to a forwarded message with !d to delete it from the user\'s DM (edited to "This message was deleted.").' },
            { name: 'Pings stay internal', value: 'A thread message containing a user/role ping is not sent to the user; it stays in this thread only.' }
        )
        .setFooter(`Requested by ${message.author.tag}`, message.author.displayAvatarURL({ dynamic: true }))
        .setTimestamp();
    await message.channel.send({ embeds: [helpEmbed] }).catch(error => console.error('Failed to send !modmailhelp:', error.message));
}

client.on('messageCreate', async message => {
    const isModBot = isModeratorBot(message.author, MODERATOR_BOT_IDS);
    if (!shouldProcessMessage({
        author: message.author,
        inGuild: Boolean(message.guild),
        isThread: Boolean(message.channel?.isThread?.()),
        moderatorBotIds: MODERATOR_BOT_IDS
    })) return;
    if (!message.guild) {
        let ticket = await get('SELECT * FROM threads WHERE user_id = ?', [message.author.id]).catch(error => { console.error(error); return null; });
        if (ticket?.status === 'blocked') {
            if (ticket.ban_expires_at && Date.now() >= Number(ticket.ban_expires_at)) {
                await run("UPDATE threads SET status = 'closed', ban_expires_at = NULL WHERE user_id = ?", [message.author.id]);
                ticket = { ...ticket, status: 'closed', ban_expires_at: null };
            } else {
                return;
            }
        }
        if (ticket?.status === 'open') {
            const thread = await client.channels.fetch(ticket.thread_channel_id).catch(() => null);
            if (thread) {
                clearInactivityTimer(ticket.ticket_id);
                await run('UPDATE threads SET last_interaction_time = ?, last_moderator_message_at = NULL, inactivity_warning_sent_at = NULL WHERE user_id = ?', [Date.now(), ticket.user_id]);
                const pingIds = pingIdsForTicket(ticket);
                await thread.send({
                    ...(pingIds.length ? { content: pingIds.map(id => `<@${id}>`).join(' ') } : {}),
                    embeds: [userMessageEmbed(message.author, message.content)],
                    allowedMentions: pingIds.length ? { users: pingIds } : { parse: [] }
                });
                return;
            }
            await run('UPDATE threads SET status = ? WHERE user_id = ?', ['closed', ticket.user_id]);
        }
        const initialMessage = ticket?.status === 'awaiting-product' ? `${ticket.initial_message}\n${message.content}` : message.content;
        await run('INSERT OR REPLACE INTO threads (user_id, status, initial_message, last_interaction_time) VALUES (?, ?, ?, ?)', [message.author.id, 'awaiting-product', initialMessage, Date.now()]);
        await message.author.send({ embeds: [supportEmbed('Terminal Support', 'Thanks for contacting Terminal. Choose the product your request is about, then our team will create a private support ticket.')], components: [ticketMenu()] });
        return;
    }

    const trimmed = message.content.trim();
    if (!isModBot && /^!modmailhelp(?:\s|$)/i.test(trimmed)) {
        await sendModmailHelp(message);
        return;
    }

    if (!message.channel.isThread()) return;
    const ticket = await get('SELECT * FROM threads WHERE thread_channel_id = ?', [message.channel.id]).catch(() => null);
    if (!ticket) return;

    const canRunCommand = command => canRunModeratorCommand({
        author: message.author,
        hasManageThreads: Boolean(message.member?.permissions.has('MANAGE_THREADS')),
        moderatorBotIds: MODERATOR_BOT_IDS,
        command
    });

    if (isModBot && /^!modmailhelp(?:\s|$)/i.test(trimmed)) {
        await sendModmailHelp(message);
        return;
    }

    const banMatch = trimmed.match(/^!ban(?:\s+([\s\S]*))?$/i);
    if (banMatch && (ticket.status === 'open' || ticket.status === 'blocked')) {
        if (!canRunCommand('ban')) {
            return message.reply('You need the Manage Threads permission to ban a user.');
        }
        if (ticket.status === 'blocked') {
            return message.reply('This user is already banned.');
        }
        const reason = (banMatch[1] || '').trim() || 'No reason provided';
        const banExpiresAt = Date.now() + BAN_DURATION_MS;
        clearInactivityTimer(ticket.ticket_id);
        frozenThreads.delete(ticket.user_id);
        await run(
            "UPDATE threads SET status = 'blocked', is_frozen = 0, ban_expires_at = ?, closure_reason = ? WHERE user_id = ?",
            [banExpiresAt, reason, ticket.user_id]
        );
        const user = await client.users.fetch(ticket.user_id).catch(() => null);
        if (user) {
            const unblockDate = formatDateTime(banExpiresAt);
            const blockEmbed = new MessageEmbed()
                .setTitle('You have been Banned')
                .setDescription('You are banned from interacting with Modmail. The ban will last for **10 days**.')
                .addFields(
                    { name: 'Reason:', value: reason, inline: true },
                    { name: 'Ban Duration:', value: '10 days', inline: true },
                    { name: 'Unblock Date:', value: unblockDate, inline: true }
                )
                .setColor('#FF0000')
                .setFooter(`You will be unblocked on ${unblockDate}`);
            await user.send({ embeds: [blockEmbed] }).catch(error => console.error('Could not DM banned user:', error.message));
        }
        await logTicketBanned({
            ticketId: ticket.ticket_id || message.channel.name || ticket.thread_channel_id,
            categoryLabel: products[ticket.category]?.label || ticket.category || 'Others',
            userId: ticket.user_id,
            bannedByMention: `<@${message.author.id}>`,
            threadId: message.channel.id,
            reason,
            banExpiresAt
        });
        await message.channel.send('This user has been banned for 10 days.').catch(() => null);
        return;
    }

    if (/^!unban(?:\s|$)/i.test(trimmed)) {
        if (!canRunCommand('unban')) {
            return message.reply('You need the Manage Threads permission to unban a user.');
        }
        if (ticket.status !== 'blocked') {
            return message.reply('This user is not banned.');
        }
        if (closingTickets.has(ticket.user_id)) return;
        closingTickets.add(ticket.user_id);
        try {
            const now = Date.now();
            const ticketId = ticket.ticket_id || message.channel.name || ticket.thread_channel_id;
            const categoryLabel = products[ticket.category]?.label || ticket.category || 'Others';
            const closedByMention = `<@${message.author.id}>`;
            const user = await client.users.fetch(ticket.user_id).catch(() => null);
            const { prepareTranscript, uploadTranscript } = require('./transcriptManager');
            const transcriptContent = await prepareTranscript(message.channel, { ...ticket, ticket_id: ticketId });

            await deleteTicketThread(message.channel, 'Ban lifted, thread deleted');

            await run(
                "UPDATE threads SET status = 'closed', closed_at = ?, closure_reason = ?, closed_by = ?, assigned_mod_id = NULL, responder_ids = NULL, ban_expires_at = NULL WHERE user_id = ?",
                [now, 'Ban lifted', message.author.id, ticket.user_id]
            );
            const logsMessage = await uploadTranscript(
                message.channel,
                { ...ticket, ticket_id: ticketId },
                { reason: 'Ban lifted', closedBy: closedByMention, closedAt: now, ticketOwner: user },
                transcriptContent
            ).catch(error => { console.error(`Transcript upload failed for unban ticket ${ticketId}:`, error); return null; });

            if (user) {
                const unbanEmbed = new MessageEmbed()
                    .setTitle('Your Ban Has Been Lifted')
                    .setDescription('Your ban has been lifted by the moderation team. The previous thread has been deleted.')
                    .addFields({ name: 'What Next?', value: 'You can send a new message to create a new thread if you need further assistance.', inline: false })
                    .setColor('#00FF00')
                    .setFooter(`Your ban was lifted on ${formatDateTime(now)}`);
                await user.send({ embeds: [unbanEmbed] }).catch(error => console.error('Could not DM unbanned user:', error.message));
            }

            await logTicketClosed({
                ticketId,
                categoryLabel,
                createdByUserId: ticket.user_id,
                closedByMention,
                closedAt: now,
                reason: 'Ban lifted',
                logsUrl: logsMessage?.url || null
            });
        } catch (error) {
            console.error(`Failed to unban/close ticket ${ticket.ticket_id || ticket.user_id}:`, error);
            await message.reply(`Could not unban and close this ticket: ${error.message}`).catch(() => null);
        } finally {
            closingTickets.delete(ticket.user_id);
        }
        return;
    }

    const internalMatch = trimmed.match(/^!(note|escalate)(?:\s+([\s\S]*))?$/i);
    if (internalMatch && (ticket.status === 'open' || ticket.status === 'blocked')) {
        const command = internalMatch[1].toLowerCase();
        if (!canRunCommand(command)) {
            return message.reply('You need the Manage Threads permission to use internal notes.');
        }
        const text = (internalMatch[2] || '').trim();
        if (!text) {
            await message.channel.send(`Usage: !${command} <message> — internal only, never sent to the user.`).catch(() => null);
            return;
        }
        if (command === 'escalate' && ticket.status === 'open') {
            frozenThreads.add(ticket.user_id);
            clearInactivityTimer(ticket.ticket_id);
            await run('UPDATE threads SET is_frozen = 1 WHERE user_id = ?', [ticket.user_id]);
        }
        const notePingIds = mentionedUserIds(text, { excludeIds: [ticket.user_id, message.author.id] });
        const target = command === 'escalate'
            ? escalationTarget(getSupportNotificationConfig().roleIds)
            : { userIds: [], roleIds: [] };
        const pingUserIds = [...new Set([...target.userIds, ...notePingIds])];
        const pingContent = [
            ...pingUserIds.map(id => `<@${id}>`),
            ...target.roleIds.map(id => `<@&${id}>`)
        ].join(' ');
        const embed = new MessageEmbed()
            .setAuthor(message.author.username, message.author.displayAvatarURL({ dynamic: true }))
            .setTitle(command === 'escalate' ? '🚨 Escalation — mod needed' : '📝 Internal note — not sent to user')
            .setDescription(text.slice(0, 4096))
            .setColor(command === 'escalate' ? '#FF6B35' : '#5B6B7A')
            .setFooter(command === 'escalate'
                ? 'Ticket frozen. Internal only — the user does not see this.'
                : 'Internal only — the user does not see this.')
            .setTimestamp();
        await message.channel.send({
            ...(pingContent ? { content: pingContent } : {}),
            embeds: [embed],
            allowedMentions: (pingUserIds.length || target.roleIds.length)
                ? { users: pingUserIds, roles: target.roleIds }
                : { parse: [] }
        }).catch(error => console.error(`Internal ${command} failed for ticket ${ticket.ticket_id}:`, error.message));
        // Remove the raw command so the thread only shows the marked note.
        // If the bot lacks Manage Messages here, the original stays in the
        // thread — it is still never forwarded to the user.
        await message.delete().catch(() => null);
        return;
    }

    if (/^!d$/i.test(trimmed)) {
        if (!canRunCommand('d')) {
            return message.reply('You need the Manage Threads permission to delete a forwarded message.');
        }
        const targetId = message.reference?.messageId;
        if (!targetId) {
            return message.reply('Reply to the forwarded message with `!d` to delete it from the user\'s DM.');
        }
        const row = await get('SELECT * FROM forwarded_messages WHERE thread_message_id = ?', [targetId]).catch(() => null);
        if (!row) {
            return message.reply('That message was not forwarded to the user (or was sent before delete tracking), so there is nothing to delete.');
        }
        try {
            const dmUser = await client.users.fetch(row.user_id);
            const dmChannel = await dmUser.createDM();
            const dmMessage = await dmChannel.messages.fetch(row.dm_message_id);
            await dmMessage.edit({ content: '*This message was deleted.*', embeds: [] });
            await run('DELETE FROM forwarded_messages WHERE thread_message_id = ?', [targetId]);
            await message.reply({ content: '🗑️ Deleted from the user\'s DM.', allowedMentions: { parse: [] } }).catch(() => null);
        } catch (error) {
            console.error(`Delete forwarded message failed for ticket ${ticket.ticket_id}:`, error.message);
            await message.reply('Could not delete that message from the user\'s DM. It may already be gone.').catch(() => null);
        }
        return;
    }

    if (ticket.status !== 'open') return;

    if (/^!freeze(?:\s|$)/i.test(trimmed)) {
        if (!canRunCommand('freeze')) {
            return message.reply('You need the Manage Threads permission to freeze a ticket.');
        }
        if (frozenThreads.has(ticket.user_id) || ticket.is_frozen) {
            return message.reply('This thread is already frozen.');
        }
        frozenThreads.add(ticket.user_id);
        clearInactivityTimer(ticket.ticket_id);
        await run('UPDATE threads SET is_frozen = 1 WHERE user_id = ?', [ticket.user_id]);
        await message.channel.send('The auto-close timer has been frozen for this thread.').catch(() => null);
        return;
    }

    if (/^!unfreeze(?:\s|$)/i.test(trimmed)) {
        if (!canRunCommand('unfreeze')) {
            return message.reply('You need the Manage Threads permission to unfreeze a ticket.');
        }
        if (!frozenThreads.has(ticket.user_id) && !ticket.is_frozen) {
            return message.reply('This thread is not currently frozen.');
        }
        frozenThreads.delete(ticket.user_id);
        const unfrozenAt = Date.now();
        await run('UPDATE threads SET is_frozen = 0, last_moderator_message_at = ?, inactivity_warning_sent_at = NULL WHERE user_id = ?', [unfrozenAt, ticket.user_id]);
        scheduleInactivity({ ...ticket, is_frozen: 0, last_moderator_message_at: unfrozenAt });
        await message.channel.send('The auto-close timer has been unfrozen and is now running. The user will be warned in 5 minutes and the ticket will auto-close in 10 minutes if they do not reply.').catch(() => null);
        return;
    }

    const closeMatch = trimmed.match(/^!close(?:\s+([\s\S]*))?$/i);
    if (closeMatch) {
        if (!canRunCommand('close')) {
            return message.reply('You need the Manage Threads permission to close a support ticket.');
        }
        const reason = (closeMatch[1] || '').trim() || 'No reason provided';
        const result = await closeTicket(ticket, reason, {
            closedByUserId: message.author.id,
            thread: message.channel,
            isInactivity: false
        });
        if (!result.closed && result.error) {
            await message.reply(`Could not close this ticket: ${result.error}`).catch(() => null);
        }
        return;
    }

    if (message.content.startsWith('!')) return;
    if (isModBot && isBotAutoReply(message.content)) {
        await message.delete().catch(() => null);
        return;
    }
    if (containsPing(message.content)) {
        await message.reply({
            content: '🔒 **Not sent to the user** — this message contains a ping, so it stayed in this thread only. Remove the ping and resend if you want the user to see it, or use `!note` for staff-only messages.',
            allowedMentions: { parse: [] }
        }).catch(() => null);
        return;
    }
    const user = await client.users.fetch(ticket.user_id).catch(() => null);
    if (!user) return;
    const sentDm = await user.send({ embeds: [supportEmbed('Support Team', message.content || '*No text content*')] })
        .catch(error => { console.error(`Message synchronization error for ticket ${ticket.ticket_id}:`, error.message); return null; });
    if (sentDm) {
        await run('INSERT OR REPLACE INTO forwarded_messages (thread_message_id, dm_message_id, user_id, created_at) VALUES (?, ?, ?, ?)',
            [message.id, sentDm.id, ticket.user_id, Date.now()]).catch(() => null);
    }
    const now = Date.now();
    const assignedModId = nextAssignedModId(ticket, message.author, MODERATOR_BOT_IDS);
    const responderIds = addResponderId(ticket.responder_ids, message.author.id);
    await run(
        'UPDATE threads SET last_moderator_message_at = ?, inactivity_warning_sent_at = NULL, last_interaction_time = ?, assigned_mod_id = COALESCE(assigned_mod_id, ?), responder_ids = ? WHERE user_id = ?',
        [now, now, assignedModId, responderIds, ticket.user_id]
    );
    scheduleInactivity({ ...ticket, assigned_mod_id: assignedModId, last_moderator_message_at: now });
});

client.on('interactionCreate', async interaction => {
    if (!interaction.isSelectMenu() || interaction.customId !== 'select-product') return;
    const productKey = interaction.values[0];
    const product = products[productKey];
    if (!product) return interaction.reply({ content: 'That support product is unavailable. Please try again.', ephemeral: true });
    const ticket = await get('SELECT * FROM threads WHERE user_id = ?', [interaction.user.id]);
    if (ticket?.status === 'open' || ticket?.status === 'creating') return interaction.reply({ content: 'You already have an open support ticket.', ephemeral: true });
    if (ticket?.status !== 'awaiting-product') return interaction.reply({ content: 'Send a new DM to start a support ticket.', ephemeral: true });
    await interaction.deferUpdate();
    try {
        const allocation = await allocateTicket(interaction.user.id, productKey, ticket.initial_message);
        const parent = await client.channels.fetch(product.channelId);
        if (!parent?.threads) throw new Error('The configured product channel does not support threads');
        const thread = await parent.threads.create({ name: allocation.ticketId, autoArchiveDuration: 1440, reason: `Terminal support ticket #${allocation.ticketId}` });
        await run('UPDATE threads SET thread_channel_id = ?, status = ? WHERE user_id = ?', [thread.id, 'open', interaction.user.id]);
        // No ping inside the thread on creation; the support-role ping in
        // thread-logs (logTicketOpened) is the only creation notification.
        await thread.send({ embeds: [userMessageEmbed(interaction.user, ticket.initial_message).setTitle(`New ticket: #${allocation.ticketId} • ${product.label}`).setFooter('Use !modmailhelp to see how to use the Modmail bot')], allowedMentions: { parse: [] } });
        await interaction.editReply({ embeds: [
            supportEmbed('Support ticket created', `Your request for **${product.label}** is now open.\n\nTicket ID: \`${allocation.ticketId}\``),
            supportEmbed('Conversation instructions', 'Reply in this DM to continue the conversation. Our support team will respond here shortly.', '#5B6B7A')
        ], components: [] });
        await logTicketOpened({
            ticketId: allocation.ticketId,
            userId: interaction.user.id,
            threadId: thread.id,
            categoryLabel: product.label,
            openedAt: allocation.createdAt
        });
    } catch (error) {
        await run("UPDATE threads SET status = ?, closure_reason = ? WHERE user_id = ? AND status = 'creating'", ['closed', `Creation failed: ${error.message}`, interaction.user.id]).catch(() => null);
        await interaction.editReply({ content: 'The support ticket could not be created. Please send a new DM and try again.', embeds: [], components: [] });
        console.error(`Ticket creation error for ${interaction.user.id}:`, error.message);
    }
});

function shutdown(signal) {
    console.log(`Shutting down (${signal})`);
    client.destroy();
    process.exit(0);
}

if (require.main === module) {
    process.on('SIGINT', () => shutdown('SIGINT'));
    process.on('SIGTERM', () => shutdown('SIGTERM'));
    client.login(process.env.TOKEN);
}

module.exports = {
    client,
    db,
    run,
    get,
    all,
    migrateDatabase,
    allocateTicket,
    closeTicket,
    deleteTicketThread,
    logTicketOpened,
    logTicketClosed,
    getSupportNotificationConfig,
    formatDateTime
};
