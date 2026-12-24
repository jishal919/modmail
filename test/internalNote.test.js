'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
    canRunModeratorCommand,
    mentionedUserIds,
    escalationTarget,
    classifyTranscriptSender
} = require('../moderatorAuth');

const OWNER = '111111111111111111';
const MOD = '222222222222222222';
const JEWEL = '1579711369534640251';
const ROLE = '333333333333333333';

test('Jewel may run note and escalate via allowlist; humans need Manage Threads', () => {
    const jewel = { id: JEWEL, bot: true };
    for (const command of ['note', 'escalate']) {
        assert.equal(canRunModeratorCommand({ author: jewel, hasManageThreads: false, moderatorBotIds: [JEWEL], command }), true);
        assert.equal(canRunModeratorCommand({ author: { id: MOD, bot: false }, hasManageThreads: false, moderatorBotIds: [JEWEL], command }), false);
        assert.equal(canRunModeratorCommand({ author: { id: MOD, bot: false }, hasManageThreads: true, moderatorBotIds: [JEWEL], command }), true);
        assert.equal(canRunModeratorCommand({ author: { id: '999999999999999999', bot: true }, hasManageThreads: true, moderatorBotIds: [JEWEL], command }), false);
    }
});

test('note pings honour user mentions except ticket owner and author', () => {
    const text = `<@${JEWEL}> check this, cc <@${MOD}> <@${OWNER}> <@&${ROLE}> @everyone`;
    assert.deepEqual(mentionedUserIds(text, { excludeIds: [OWNER, MOD] }), [JEWEL]);
    assert.deepEqual(mentionedUserIds('no pings here'), []);
});

test('escalate pings the configured owner, else the support role', () => {
    assert.deepEqual(
        escalationTarget({ escalationUserId: OWNER, supportRoleIds: [ROLE] }),
        { userIds: [OWNER], roleIds: [] }
    );
    assert.deepEqual(
        escalationTarget({ escalationUserId: '', supportRoleIds: [ROLE] }),
        { userIds: [], roleIds: [ROLE] }
    );
    assert.deepEqual(escalationTarget({}), { userIds: [], roleIds: [] });
});

test('transcript marks internal notes and escalations INTERNAL', () => {
    const ticket = { user_id: OWNER };
    const noteEmbed = {
        author: { id: '444444444444444444', bot: true, username: 'Terminal Modmail' },
        content: `<@${OWNER}>`,
        embeds: [{ title: '📝 Internal note — not sent to user', author: { name: 'Jewel' }, description: 'checking' }]
    };
    assert.deepEqual(classifyTranscriptSender(noteEmbed, ticket, [JEWEL]), { sender: 'INTERNAL', authorName: 'Jewel' });

    const rawCommand = {
        author: { id: JEWEL, bot: true, username: 'Jewel' },
        content: '!escalate need a real mod',
        embeds: []
    };
    assert.deepEqual(classifyTranscriptSender(rawCommand, ticket, [JEWEL]), { sender: 'INTERNAL', authorName: 'Jewel' });
});
