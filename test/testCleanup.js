const { expect } = require('chai');
const {
    DeleteGuard,
    getObsoleteEntityObjectIds,
    ACCEPT_SMALLER_AFTER_MS,
    DELETE_WARMUP_MS,
} = require('../build/lib/cleanup');

describe('DeleteGuard', () => {
    const later = DELETE_WARMUP_MS + 1000;
    const connected = () => {
        const guard = new DeleteGuard();
        guard.connected(1000);
        return guard;
    };

    it('needs the warmup time and three complete snapshots', () => {
        const guard = connected();
        expect(guard.check(100, true, 2000)).to.equal(false);
        expect(guard.check(100, true, later)).to.equal(false);
        expect(guard.check(100, true, later)).to.equal(true);
    });

    it('does not delete on a much smaller snapshot or without labels', () => {
        const guard = connected();
        guard.check(100, true, later);
        guard.check(100, true, later);
        expect(guard.check(100, false, later)).to.equal(false);
        expect(guard.check(69, true, later)).to.equal(false);
        expect(guard.check(100, true, later)).to.equal(false);
    });

    it('accepts a smaller snapshot that stays for 30 minutes', () => {
        const guard = connected();
        guard.check(100, true, later);
        expect(guard.check(40, true, later)).to.equal(false);
        expect(guard.check(41, true, later + ACCEPT_SMALLER_AFTER_MS - 1)).to.equal(false);
        expect(guard.check(40, true, later + ACCEPT_SMALLER_AFTER_MS)).to.equal(true);
        expect(guard.check(40, true, later + ACCEPT_SMALLER_AFTER_MS + 1)).to.equal(true);
    });

    it('restarts the 30 minutes while the number still changes', () => {
        const guard = connected();
        guard.check(100, true, later);
        guard.check(20, true, later);
        guard.check(40, true, later + ACCEPT_SMALLER_AFTER_MS / 2);
        expect(guard.check(40, true, later + ACCEPT_SMALLER_AFTER_MS)).to.equal(false);
    });

    it('starts again after a reconnect', () => {
        const guard = connected();
        guard.check(100, true, later);
        guard.check(100, true, later);
        guard.disconnected();
        expect(guard.check(100, true, later)).to.equal(false);
    });
});

describe('getObsoleteEntityObjectIds', () => {
    const obj = custom => ({ common: custom ? { custom: { 'history.0': {} } } : {} });
    const keep = o => !!o.common.custom;
    const e = 'hass.0.entities.sensor';

    it('deletes what is not expected, including emptied containers, children first', () => {
        const existing = { [`${e}.a`]: obj(), [`${e}.a.state`]: obj(), [`${e}.b`]: obj(), [`${e}.b.state`]: obj() };
        const ids = getObsoleteEntityObjectIds('hass.0', existing, new Set([`${e}.b`, `${e}.b.state`]), keep);
        expect(ids).to.deep.equal([`${e}.a.state`, `${e}.a`]);
    });

    it('keeps objects with custom settings, their channel and everything outside entities', () => {
        const existing = {
            'hass.0.host.synced_entities': obj(),
            [`${e}.a`]: obj(),
            [`${e}.a.state`]: obj(true),
            [`${e}.a.unit`]: obj(),
        };
        expect(getObsoleteEntityObjectIds('hass.0', existing, new Set(), keep)).to.deep.equal([`${e}.a.unit`]);
    });
});
