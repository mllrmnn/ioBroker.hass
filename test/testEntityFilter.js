const { expect } = require('chai');
const {
    buildEntityFilter,
    buildEntityLabels,
    isEntityIdExcluded,
    isObjectPathExcluded,
    splitPatterns,
    usesLabels,
} = require('../build/lib/entityFilter');

describe('entityFilter', () => {
    it('splits lines, commas and semicolons and ignores comments', () => {
        expect(splitPatterns('a;b, c\n# d, e\r\n\n f ')).to.deep.equal(['a', 'b', 'c', 'f']);
        expect(splitPatterns(undefined)).to.deep.equal([]);
    });

    it('allows everything without patterns', () => {
        const filter = buildEntityFilter({});
        expect(isEntityIdExcluded('sensor.a', filter)).to.equal(false);
        expect(usesLabels(filter)).to.equal(false);
    });

    it('reports invalid patterns and uses the others', () => {
        const filter = buildEntityFilter({ blacklist: '(;abc' });
        expect(filter.errors).to.have.length(1);
        expect(isEntityIdExcluded('sensor.abc', filter)).to.equal(true);
    });

    it('excludes with unanchored regular expressions', () => {
        const filter = buildEntityFilter({ blacklist: 'iob\n^switch\\.' });
        expect(isEntityIdExcluded('sensor.iob_x', filter)).to.equal(true);
        expect(isEntityIdExcluded('switch.a', filter)).to.equal(true);
        expect(isEntityIdExcluded('sensor.switch_a', filter)).to.equal(false);
    });

    it('combines the whitelists with OR', () => {
        const filter = buildEntityFilter({ whitelist: '^person\\.', labelWhitelist: '^sync$' });
        expect(isEntityIdExcluded('person.a', filter)).to.equal(false);
        expect(isEntityIdExcluded('light.a', filter, ['sync'])).to.equal(false);
        expect(isEntityIdExcluded('light.b', filter, ['other'])).to.equal(true);
    });

    it('lets the label blacklist exclude whitelisted entities', () => {
        const filter = buildEntityFilter({ whitelist: 'light', labelBlacklist: 'nosync' });
        expect(isEntityIdExcluded('light.a', filter, ['nosync'])).to.equal(true);
    });

    it('lets the label whitelist override entity blacklists unless switched off, but not path patterns', () => {
        const config = { blacklist: 'light\nentities\\..*\\.brightness', labelWhitelist: 'sync' };
        const on = buildEntityFilter(config);
        expect(isEntityIdExcluded('light.a', on, ['sync'])).to.equal(false);
        expect(isObjectPathExcluded('entities.light.a.brightness', on)).to.equal(true);
        const whole = buildEntityFilter({ blacklist: '^entities\\.light\\.', labelWhitelist: 'sync' });
        expect(isEntityIdExcluded('light.a', whole, ['sync'])).to.equal(true);

        const off = buildEntityFilter({ ...config, labelWhitelistOverridesBlacklist: false });
        expect(isEntityIdExcluded('light.a', off, ['sync'])).to.equal(true);
    });

    it('applies path patterns to single objects only', () => {
        const filter = buildEntityFilter({ blacklist: '^entities\\..*\\.device_class$\nbattery' });
        expect(isObjectPathExcluded('entities.sensor.a.device_class', filter)).to.equal(true);
        expect(isEntityIdExcluded('sensor.a', filter)).to.equal(false);
        expect(isObjectPathExcluded('entities.sensor.a.battery_level', filter)).to.equal(false);
    });

    it('maps label IDs and names to entities', () => {
        const labels = buildEntityLabels(
            [{ entity_id: 'light.a', labels: ['l1', 'l2'] }, { entity_id: 'light.b' }],
            [{ label_id: 'l1', name: 'Sync' }],
        );
        expect(labels.get('light.a')).to.deep.equal(['l1', 'Sync', 'l2']);
        expect(labels.has('light.b')).to.equal(false);
    });
});
