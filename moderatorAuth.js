'use strict';

// Least-privilege authorization for an allowlisted moderator bot (e.g. Jewel).
// Identity on the MODERATOR_BOT_IDS allowlist is the authorization for ticket
// thread commands; the bot gets no access outside guild ticket threads, and
// an unset/empty allowlist means no bot moderator at all.

const MODERATOR_COMMANDS = ['modmailhelp', 'freeze', 'unfreeze', 'close', 'ban', 'unban', 'note', 'escalate', 'd'];

function parseModeratorBotIds(raw) {
    return String(raw || '')
        .split(',')
        .map(id => id.trim())
        .filter(id => /^\d+$/.test(id));
}

function isModeratorBot(author, moderatorBotIds) {
    if (!author?.bot || !author.id) return false;
    return (moderatorBotIds || []).includes(String(author.id));
}

// Gate for the message handler. Humans keep the existing flow everywhere.
// Bots are ignored, except an allowlisted moderator bot in a guild thread
// channel (ticket lookup in the handler must still pass before any reply
// or command runs).
function shouldProcessMessage({ author, inGuild, isThread, moderatorBotIds }) {
    if (!author?.bot) return true;
    if (!isModeratorBot(author, moderatorBotIds)) return false;
    return Boolean(inGuild && isThread);
}

function isAllowedModeratorCommand(command) {
    return MODERATOR_COMMANDS.includes(String(command || '').toLowerCase());
}

// Command authorization inside a ticket thread. Humans still need the
// Manage Threads permission, unchanged. An allowlisted moderator bot is
// authorized by allowlist identity alone, for the listed commands only.
function canRunModeratorCommand({ author, hasManageThreads, moderatorBotIds, command }) {
    if (command !== undefined && !isAllowedModeratorCommand(command)) return false;
    if (isModeratorBot(author, moderatorBotIds)) return true;
    if (author?.bot) return false;
    return Boolean(hasManageThreads);
}

// A moderator bot's first reply must never become the assigned moderator:
// keep the existing human assignee, or null when nobody is assigned yet.
function nextAssignedModId(ticket, author, moderatorBotIds) {
    if (ticket?.assigned_mod_id) return ticket.assigned_mod_id;
    if (isModeratorBot(author, moderatorBotIds)) return null;
    return author?.id || null;
}

// Transcript classification. An allowlisted moderator bot is MOD under its
// own name; Modmail's embeds relaying the ticket user stay User; any other
// bot stays Bot.
function classifyTranscriptSender(message, ticket, moderatorBotIds) {
    const embeddedAuthor = message.embeds?.[0]?.author?.name;
    const embedTitle = message.embeds?.[0]?.title || '';
    if (/^(?:📝 Internal note|🚨 Escalation)/.test(embedTitle) || /^!(?:note|escalate|d)(?:\s|$)/i.test(message.content || '')) {
        return { sender: 'INTERNAL', authorName: embeddedAuthor || message.author.username };
    }
    if (isModeratorBot(message.author, moderatorBotIds)) {
        return { sender: 'MOD', authorName: message.author.username };
    }
    const sender = message.author.id === ticket?.user_id || (message.author.bot && embeddedAuthor)
        ? 'User'
        : (message.author.bot ? 'Bot' : 'MOD');
    const authorName = sender === 'User' && embeddedAuthor ? embeddedAuthor : message.author.username;
    return { sender, authorName };
}

// Responder pings: everyone who has replied in the ticket thread (human mod
// or allowlisted moderator bot such as Jewel) is pinged inside the thread
// when the ticket owner sends a new message. Nobody is pinged before the
// first reply; ticket creation only pings the support role in thread-logs.
function parseResponderIds(raw) {
    return [...new Set(String(raw || '')
        .split(',')
        .map(id => id.trim())
        .filter(id => /^\d+$/.test(id)))];
}

function addResponderId(raw, authorId) {
    const ids = parseResponderIds(raw);
    const id = String(authorId || '').trim();
    if (/^\d+$/.test(id) && !ids.includes(id)) ids.push(id);
    return ids.join(',');
}

// Ping targets for a new ticket-owner message: all recorded responders,
// plus the legacy assigned mod for tickets created before responder tracking.
// The ticket owner is never pinged in their own thread.
function pingIdsForTicket(ticket) {
    const ids = parseResponderIds(ticket?.responder_ids);
    const assigned = String(ticket?.assigned_mod_id || '').trim();
    if (/^\d+$/.test(assigned) && !ids.includes(assigned)) ids.push(assigned);
    return ids.filter(id => id !== String(ticket?.user_id || ''));
}

// Internal notes (!note / !escalate) stay in the ticket thread and are never
// forwarded to the ticket creator. User pings written in a note are honoured,
// except the ticket owner (never pinged into their own thread) and the note
// author. Role/@everyone pings are never honoured from note text.
function mentionedUserIds(text, { excludeIds = [] } = {}) {
    const exclude = new Set(excludeIds.map(id => String(id)));
    const ids = [];
    for (const match of String(text || '').matchAll(/<@(\d+)>/g)) {
        if (!exclude.has(match[1]) && !ids.includes(match[1])) ids.push(match[1]);
    }
    return ids;
}

// A thread message containing any ping (user, role, @everyone/@here) is
// staff-side only: it is never forwarded to the ticket owner.
function containsPing(content) {
    return /<@[!&]?\d+>|@everyone\b|@here\b/.test(String(content || ''));
}

// Jewel's Wispbyte bot auto-replies to a bare mention; that canned reply
// must never reach the ticket owner.
function isBotAutoReply(content) {
    return /^Hey! Mention me with a question, or use `\/ask/.test(String(content || '').trim());
}

// Who !escalate pings: the existing SUPPORT_ROLE_ID role(s).
function escalationTarget(supportRoleIds) {
    return { userIds: [], roleIds: parseResponderIds((supportRoleIds || []).join(',')) };
}

module.exports = {
    MODERATOR_COMMANDS,
    parseModeratorBotIds,
    isModeratorBot,
    shouldProcessMessage,
    isAllowedModeratorCommand,
    canRunModeratorCommand,
    nextAssignedModId,
    classifyTranscriptSender,
    parseResponderIds,
    addResponderId,
    pingIdsForTicket,
    mentionedUserIds,
    containsPing,
    isBotAutoReply,
    escalationTarget
};
