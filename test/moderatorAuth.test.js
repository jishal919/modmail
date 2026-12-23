'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
    parseModeratorBotIds,
    isModeratorBot,
    shouldProcessMessage,
    canRunModeratorCommand,
    nextAssignedModId,
    classifyTranscriptSender
} = require('../moderatorAuth');

const JEWEL_ID = '1579711369534640251';
const jewel = { id: JEWEL_ID, bot: true, username: 'Jewel' };
const otherBot = { id: '999999999999999999', bot: true, username: 'OtherBot' };
const modmailBot = { id: '888888888888888888', bot: true, username: 'Terminal Support' };
const humanMod = { id: '111111111111111111', bot: false, username: 'HumanMod' };
const ticketUser = { id: '222222222222222222', bot: false, username: 'TicketUser' };
const allowlist = parseModeratorBotIds(JEWEL_ID);

test('allowlist parsing: comma-separated, trims, drops non-numeric, empty means none', () => {
    assert.deepEqual(parseModeratorBotIds(` ${JEWEL_ID} , 123 ,abc,, `), [JEWEL_ID, '123']);
    assert.deepEqual(parseModeratorBotIds(''), []);
    assert.deepEqual(parseModeratorBotIds(undefined), []);
    assert.equal(isModeratorBot(jewel, []), false);
    assert.equal(isModeratorBot(jewel, allowlist), true);
    assert.equal(isModeratorBot(humanMod, [humanMod.id]), false);
});

test('non-allowlisted bot is ignored everywhere', () => {
    for (const ctx of [
        { inGuild: false, isThread: false },
        { inGuild: true, isThread: false },
        { inGuild: true, isThread: true }
    ]) {
        assert.equal(shouldProcessMessage({ author: otherBot, ...ctx, moderatorBotIds: allowlist }), false);
    }
});

test('Jewel DM and non-thread guild messages are ignored; thread messages processed', () => {
    assert.equal(shouldProcessMessage({ author: jewel, inGuild: false, isThread: false, moderatorBotIds: allowlist }), false);
    assert.equal(shouldProcessMessage({ author: jewel, inGuild: true, isThread: false, moderatorBotIds: allowlist }), false);
    assert.equal(shouldProcessMessage({ author: jewel, inGuild: true, isThread: true, moderatorBotIds: allowlist }), true);
});

test('empty allowlist means Jewel is just another ignored bot', () => {
    assert.equal(shouldProcessMessage({ author: jewel, inGuild: true, isThread: true, moderatorBotIds: [] }), false);
    assert.equal(canRunModeratorCommand({ author: jewel, hasManageThreads: false, moderatorBotIds: [], command: 'ban' }), false);
});

test('humans keep the existing flow in DMs, guild channels, and threads', () => {
    for (const ctx of [
        { inGuild: false, isThread: false },
        { inGuild: true, isThread: false },
        { inGuild: true, isThread: true }
    ]) {
        assert.equal(shouldProcessMessage({ author: humanMod, ...ctx, moderatorBotIds: allowlist }), true);
    }
});

test('Jewel may run freeze, unfreeze, close, ban, unban, and help without Manage Threads', () => {
    for (const command of ['freeze', 'unfreeze', 'close', 'ban', 'unban', 'modmailhelp']) {
        assert.equal(
            canRunModeratorCommand({ author: jewel, hasManageThreads: false, moderatorBotIds: allowlist, command }),
            true,
            command
        );
    }
});

test('allowlist does not authorize commands outside the moderator set', () => {
    assert.equal(canRunModeratorCommand({ author: jewel, hasManageThreads: true, moderatorBotIds: allowlist, command: 'purge' }), false);
    assert.equal(canRunModeratorCommand({ author: otherBot, hasManageThreads: true, moderatorBotIds: allowlist, command: 'ban' }), false);
});

test('human permission behavior unchanged: Manage Threads required', () => {
    for (const command of ['freeze', 'unfreeze', 'close', 'ban', 'unban']) {
        assert.equal(canRunModeratorCommand({ author: humanMod, hasManageThreads: true, moderatorBotIds: allowlist, command }), true, command);
        assert.equal(canRunModeratorCommand({ author: humanMod, hasManageThreads: false, moderatorBotIds: allowlist, command }), false, command);
    }
});

test('Jewel first reply never sets the assigned moderator', () => {
    assert.equal(nextAssignedModId({ assigned_mod_id: null }, jewel, allowlist), null);
    assert.equal(nextAssignedModId({ assigned_mod_id: humanMod.id }, jewel, allowlist), humanMod.id);
    assert.equal(nextAssignedModId({ assigned_mod_id: null }, humanMod, allowlist), humanMod.id);
    assert.equal(nextAssignedModId({ assigned_mod_id: humanMod.id }, { id: '333', bot: false }, allowlist), humanMod.id);
});

test('transcript: Jewel is MOD named Jewel, ticket-user embed is User, other bot is Bot', () => {
    const ticket = { user_id: ticketUser.id };
    assert.deepEqual(
        classifyTranscriptSender({ author: jewel, embeds: [] }, ticket, allowlist),
        { sender: 'MOD', authorName: 'Jewel' }
    );
    // Even if Jewel's message carries an embed author, it stays MOD.
    assert.deepEqual(
        classifyTranscriptSender({ author: jewel, embeds: [{ author: { name: 'Someone' } }] }, ticket, allowlist),
        { sender: 'MOD', authorName: 'Jewel' }
    );
    // Modmail relaying the ticket user as an embed stays User.
    assert.deepEqual(
        classifyTranscriptSender({ author: modmailBot, embeds: [{ author: { name: 'TicketUser' } }] }, ticket, allowlist),
        { sender: 'User', authorName: 'TicketUser' }
    );
    assert.deepEqual(
        classifyTranscriptSender({ author: otherBot, embeds: [] }, ticket, allowlist),
        { sender: 'Bot', authorName: 'OtherBot' }
    );
    assert.deepEqual(
        classifyTranscriptSender({ author: humanMod, embeds: [] }, ticket, allowlist),
        { sender: 'MOD', authorName: 'HumanMod' }
    );
    assert.deepEqual(
        classifyTranscriptSender({ author: ticketUser, embeds: [] }, ticket, allowlist),
        { sender: 'User', authorName: 'TicketUser' }
    );
});
