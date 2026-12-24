'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { parseResponderIds, addResponderId, pingIdsForTicket } = require('../moderatorAuth');

const OWNER = '111111111111111111';
const MOD = '222222222222222222';
const JEWEL = '1579711369534640251';

test('no responders yet means no ping inside the thread', () => {
    assert.deepEqual(pingIdsForTicket({ user_id: OWNER, responder_ids: null, assigned_mod_id: null }), []);
    assert.deepEqual(pingIdsForTicket({ user_id: OWNER }), []);
});

test('human responder is pinged on the next owner message', () => {
    const responderIds = addResponderId(null, MOD);
    assert.deepEqual(pingIdsForTicket({ user_id: OWNER, responder_ids: responderIds }), [MOD]);
});

test('Jewel responder is pinged even though she is never the assigned mod', () => {
    const responderIds = addResponderId(null, JEWEL);
    assert.deepEqual(
        pingIdsForTicket({ user_id: OWNER, responder_ids: responderIds, assigned_mod_id: null }),
        [JEWEL]
    );
});

test('every responder is pinged, once each, in reply order', () => {
    let responderIds = addResponderId(null, JEWEL);
    responderIds = addResponderId(responderIds, MOD);
    responderIds = addResponderId(responderIds, JEWEL);
    assert.deepEqual(pingIdsForTicket({ user_id: OWNER, responder_ids: responderIds }), [JEWEL, MOD]);
});

test('legacy assigned mod is still pinged for pre-tracking tickets', () => {
    assert.deepEqual(
        pingIdsForTicket({ user_id: OWNER, responder_ids: null, assigned_mod_id: MOD }),
        [MOD]
    );
});

test('ticket owner is never pinged and junk ids are dropped', () => {
    assert.deepEqual(parseResponderIds(`${OWNER}, nope, ${MOD}, ${MOD}`), [OWNER, MOD]);
    assert.deepEqual(
        pingIdsForTicket({ user_id: OWNER, responder_ids: `${OWNER},${MOD}`, assigned_mod_id: OWNER }),
        [MOD]
    );
    assert.equal(addResponderId(MOD, 'not-an-id'), MOD);
});
