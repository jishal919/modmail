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
