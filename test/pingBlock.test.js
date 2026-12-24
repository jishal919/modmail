const test = require('node:test');
const assert = require('node:assert/strict');
const { containsPing } = require('../moderatorAuth');

test('user and role pings are detected', () => {
    assert.equal(containsPing('hi <@123456>'), true);
    assert.equal(containsPing('hi <@!123456>'), true);
    assert.equal(containsPing('<@&123456> help'), true);
    assert.equal(containsPing('<@123456>'), true);
});

test('@everyone and @here are detected', () => {
    assert.equal(containsPing('@everyone look'), true);
    assert.equal(containsPing('@here look'), true);
});

test('plain messages pass through', () => {
    assert.equal(containsPing('hello, how can we help?'), false);
    assert.equal(containsPing('email me at a@b.com'), false);
    assert.equal(containsPing(''), false);
    assert.equal(containsPing(null), false);
});

const { MODERATOR_COMMANDS, classifyTranscriptSender } = require('../moderatorAuth');
test('!d is an allowlisted moderator command and internal in transcripts', () => {
    assert.ok(MODERATOR_COMMANDS.includes('d'));
    const r = classifyTranscriptSender({ content: '!d', author: { id: '1', username: 'mod', bot: false }, embeds: [] }, { user_id: '2' }, []);
    assert.equal(r.sender, 'INTERNAL');
});

const { isBotAutoReply } = require('../moderatorAuth');
test('Jewel mention auto-reply detected, normal replies pass', () => {
    assert.equal(isBotAutoReply('Hey! Mention me with a question, or use `/ask <your question>`.'), true);
    assert.equal(isBotAutoReply('Hey! How can I help with your ticket?'), false);
});
