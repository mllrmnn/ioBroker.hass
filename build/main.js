"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const adapter_core_1 = require("@iobroker/adapter-core");
const hass_1 = __importDefault(require("./lib/hass"));
const entityFilter_1 = require("./lib/entityFilter");
const cleanup_1 = require("./lib/cleanup");
const objectSync_1 = require("./lib/objectSync");
const services_1 = require("./lib/services");
const devices_1 = require("./lib/devices");
const knownAttributes = {
    azimuth: { write: false, read: true, unit: '°' },
    elevation: { write: false, read: true, unit: '°' },
};
const mapTypes = {
    string: 'string',
    number: 'number',
    object: 'mixed',
    boolean: 'boolean',
};
const skipServices = ['persistent_notification'];
/** Time until the next synchronization if obsolete objects could not be deleted yet */
const SYNC_RETRY_MS = 15000;
function getRoleForState(entity) {
    const domain = entity.domain || entity.entity_id.split('.')[0];
    const state = entity.state;
    switch (domain) {
        case 'light':
            return 'switch';
        case 'switch':
            return 'switch';
        case 'binary_sensor':
            return 'sensor.binary';
        case 'sensor':
            if (typeof state === 'number' || !isNaN(parseFloat(String(state)))) {
                if (entity.attributes?.unit_of_measurement) {
                    const unit = entity.attributes.unit_of_measurement;
                    if (unit === '°C' || unit === '°F' || unit === 'K') {
                        return 'value.temperature';
                    }
                    if (unit === '%') {
                        return 'value.humidity';
                    }
                    if (unit === 'hPa' || unit === 'mbar') {
                        return 'value.pressure';
                    }
                    if (unit === 'W' || unit === 'kW') {
                        return 'value.power';
                    }
                    if (unit === 'V') {
                        return 'value.voltage';
                    }
                    if (unit === 'A') {
                        return 'value.current';
                    }
                    if (unit.indexOf('m/s') !== -1 || unit.indexOf('km/h') !== -1) {
                        return 'value.speed';
                    }
                }
                return 'value';
            }
            return 'text';
        case 'climate':
            return 'thermostat';
        case 'cover':
            return 'blind';
        case 'lock':
            return 'state';
        case 'input_boolean':
            return 'switch';
        case 'input_number':
            return 'level';
        case 'input_text':
            return 'text';
        case 'input_select':
            return 'text';
        case 'media_player':
            return 'media.state';
        case 'device_tracker':
            return 'state';
        case 'scene':
            return 'button';
        case 'script':
            return 'button';
        case 'automation':
            return 'switch';
        case 'vacuum':
            return 'state';
        case 'weather':
            return 'weather';
        default:
            if (state === 'on' || state === 'off') {
                return 'switch';
            }
            if (typeof state === 'number' || !isNaN(parseFloat(String(state)))) {
                return 'value';
            }
            if (typeof state === 'boolean') {
                return 'indicator';
            }
            return 'state';
    }
}
function getRoleForAttribute(attr, value, type) {
    const attrLower = attr.toLowerCase();
    if (attrLower.includes('temperature')) {
        return 'value.temperature';
    }
    if (attrLower.includes('humidity')) {
        return 'value.humidity';
    }
    if (attrLower.includes('pressure')) {
        return 'value.pressure';
    }
    if (attrLower === 'brightness' || attrLower === 'current_position') {
        return 'level.dimmer';
    }
    if (attrLower === 'rgb_color' || attrLower === 'xy_color') {
        return 'level.color.rgb';
    }
    if (attrLower === 'color_temp') {
        return 'level.color.temperature';
    }
    if (attrLower === 'battery_level' || attrLower === 'battery') {
        return 'value.battery';
    }
    if (attrLower === 'locked') {
        return 'indicator';
    }
    if (attrLower === 'volume_level') {
        return 'level.volume';
    }
    if (attrLower === 'position') {
        return 'level';
    }
    if (attrLower === 'speed' || attrLower === 'percentage') {
        return 'level';
    }
    if (attrLower === 'mode' || attrLower === 'preset_mode') {
        return 'text';
    }
    switch (type) {
        case 'number':
            return 'value';
        case 'boolean':
            return 'indicator';
        case 'string':
            return 'text';
        case 'object':
        case 'mixed':
        case 'array':
            return 'json';
        default:
            return 'state';
    }
}
/** True if the object holds user configuration like common.custom (history/influxdb/sql adapter settings) */
function hasCustomConfig(obj) {
    const custom = obj?.common?.custom;
    return !!custom && Object.keys(custom).length > 0;
}
class HassAdapter extends adapter_core_1.Adapter {
    hassConnected = false;
    hass = null;
    hassObjects = {};
    /** device_id by entity_id (only with the option groupByDevice), updated with every synchronization */
    entityDevices = new Map();
    /** Devices of Home Assistant by device_id (only with the option groupByDevice) */
    devices = new Map();
    /** True once the objects of the other structure (option groupByDevice switched) were deleted */
    structureChecked = false;
    delayTimeout = null;
    syncDebounceTimeout = null;
    stopped = false;
    entityFilter = (0, entityFilter_1.buildEntityFilter)({});
    /** Labels by entity_id (only with label filters), updated with every synchronization */
    entityLabels = new Map();
    /** False if the labels could not be read in the current synchronization */
    labelsComplete = true;
    deleteGuard = new cleanup_1.DeleteGuard();
    retryTimeout = null;
    /** Synchronized entity_ids for host.synced_entities */
    syncedEntityIds = [];
    initialSyncCompleted = false;
    /** Number of synchronizations running (from the get_states request until the states are written) */
    syncsRunning = 0;
    /** Latest state_changed event per entity_id, received while a synchronization was running */
    pendingStateChanges = new Map();
    constructor(options = {}) {
        super({
            ...options,
            name: 'hass',
            ready: () => this.main(),
            unload: callback => this.onUnload(callback),
            stateChange: (id, state) => this.onStateChange(id, state),
        });
    }
    /**
     * Marks the start of a synchronization. Must be called before get_states is sent: from
     * then on the snapshot can be older than live events, which therefore are buffered.
     */
    beginSync() {
        this.syncsRunning++;
    }
    /** Marks the end of a synchronization and applies the buffered events once none is running */
    async endSync() {
        this.syncsRunning = Math.max(0, this.syncsRunning - 1);
        if (!this.syncsRunning && !this.stopped) {
            await this.replayPendingStateChanges();
        }
    }
    /** The ID of the channel of an entity, below its device if the option groupByDevice is on */
    getEntityChannelId(entityId) {
        return (0, devices_1.getEntityChannelId)(this.namespace, entityId, this.config.groupByDevice ? this.entityDevices.get(entityId) : undefined, this.FORBIDDEN_CHARS);
    }
    readRegistry(read) {
        return new Promise((resolve, reject) => this.hass[read]((err, result) => (err ? reject(new Error(String(err))) : resolve(result))));
    }
    /**
     * Reads the entity and device registry of Home Assistant if the option groupByDevice is on.
     * Returns false if they cannot be read: the synchronization must then be aborted, otherwise
     * the objects of the grouped entities would be moved or deleted.
     */
    async loadDeviceRegistries() {
        await this.loadEntityLabels();
        if (!this.config.groupByDevice) {
            return true;
        }
        try {
            const entityRegistry = await this.readRegistry('getEntityRegistry');
            const deviceRegistry = await this.readRegistry('getDeviceRegistry');
            const maps = (0, devices_1.buildDeviceMaps)(entityRegistry, deviceRegistry);
            this.entityDevices = maps.entityDevices;
            this.devices = maps.devices;
            return true;
        }
        catch (err) {
            if (!this.stopped) {
                this.log.warn(`Cannot read the entity or device registry of Home Assistant (check the rights of the token): ${err.message}. Synchronization skipped.`);
            }
            return false;
        }
    }
    /**
     * Reads the labels of the entities if there are label filters. If that fails, the labels of the
     * last synchronization are used and nothing is deleted.
     */
    async loadEntityLabels() {
        this.labelsComplete = true;
        if (!(0, entityFilter_1.usesLabels)(this.entityFilter)) {
            return;
        }
        try {
            const entityRegistry = await this.readRegistry('getEntityRegistry');
            const labelRegistry = await this.readRegistry('getLabelRegistry');
            this.entityLabels = (0, entityFilter_1.buildEntityLabels)(entityRegistry, labelRegistry);
        }
        catch (err) {
            this.labelsComplete = false;
            if (!this.stopped) {
                this.log.warn(`Cannot read the labels of Home Assistant: ${err.message}`);
            }
        }
    }
    scheduleSyncRetry() {
        if (this.retryTimeout || this.stopped) {
            return;
        }
        this.retryTimeout = setTimeout(() => {
            this.retryTimeout = null;
            if (!this.stopped && this.hassConnected) {
                this.debouncedSync();
            }
        }, SYNC_RETRY_MS);
    }
    debouncedSync(callback) {
        if (this.syncDebounceTimeout) {
            clearTimeout(this.syncDebounceTimeout);
        }
        this.syncDebounceTimeout = setTimeout(() => {
            this.syncDebounceTimeout = null;
            if (this.stopped) {
                return;
            }
            this.beginSync();
            this.hass.getStates((err, states) => {
                if (this.stopped || err) {
                    if (err) {
                        this.log.error(`Cannot read states during resync: ${err}`);
                        this.scheduleSyncRetry();
                    }
                    void this.endSync();
                    return;
                }
                this.hass.getServices(async (err, services) => {
                    if (this.stopped || err) {
                        if (err) {
                            this.log.error(`Cannot read services during resync: ${err}`);
                            this.scheduleSyncRetry();
                        }
                        await this.endSync();
                        return;
                    }
                    if (!(await this.loadDeviceRegistries()) || this.stopped) {
                        await this.endSync();
                        return;
                    }
                    try {
                        await this.parseStates(states, services);
                    }
                    catch (err) {
                        if (!this.stopped) {
                            this.log.error(`Cannot synchronize states: ${err}`);
                        }
                    }
                    finally {
                        await this.endSync();
                    }
                    if (this.stopped) {
                        return;
                    }
                    callback?.();
                });
            });
        }, 3000);
    }
    isEntityExcluded(entityId) {
        return (0, entityFilter_1.isEntityIdExcluded)(entityId, this.entityFilter, this.entityLabels.get(entityId));
    }
    isObjectIdExcluded(id) {
        const path = id.startsWith(`${this.namespace}.`) ? id.substring(this.namespace.length + 1) : id;
        return (0, entityFilter_1.isObjectPathExcluded)(path, this.entityFilter);
    }
    onStateChange(id, state) {
        if (!state || state.ack) {
            return;
        }
        if (!this.hassConnected) {
            this.log.warn(`Cannot send command to "${id}", because not connected`);
            return;
        }
        if (!this.hassObjects[id]) {
            return;
        }
        if (!this.hassObjects[id].common.write) {
            this.log.warn(`Object ${id} is not writable!`);
            return;
        }
        if (id.startsWith(`${this.namespace}.${services_1.SERVICES_FOLDER}.`)) {
            this.callServiceObject(id, state);
            return;
        }
        // Handle boolean state toggle
        if (id.endsWith('.state_boolean')) {
            const entityId = this.hassObjects[id].native.entity_id;
            const domain = entityId
                ? entityId.split('.')[0]
                : this.hassObjects[id].native.domain || this.hassObjects[id].native.type;
            const service = state.val ? 'turn_on' : 'turn_off';
            this.log.debug(`Processing boolean state change for ${id}`);
            this.log.debug(`Domain: ${domain}, Entity: ${this.hassObjects[id].native.entity_id}, Service: ${service}, Value: ${state.val}`);
            if (domain) {
                const serviceData = { entity_id: this.hassObjects[id].native.entity_id };
                this.hass.callService(service, domain, serviceData, {}, err => {
                    if (err) {
                        this.log.error(`Cannot control ${id}: ${err}`);
                    }
                    else {
                        this.log.debug(`Successfully sent command to HASS for ${id}`);
                    }
                });
                return;
            }
            this.log.warn(`No domain found for ${id}`);
        }
        const serviceData = {};
        const fields = this.hassObjects[id].native.fields;
        const target = {};
        let requestFields = {};
        if (typeof state.val === 'string') {
            state.val = state.val.trim();
            if (state.val.startsWith('{') && state.val.endsWith('}')) {
                try {
                    requestFields = JSON.parse(state.val) || {};
                }
                catch (err) {
                    this.log.info(`Ignore data for service call ${id} is no valid JSON: ${err.message}`);
                    requestFields = {};
                }
            }
        }
        // If a non-JSON value was set, and we only have one relevant field, use this field as value
        if (fields && !Object.keys(requestFields).length) {
            const fieldList = Object.keys(fields);
            if (fieldList.length === 1 && fieldList[0] !== 'entity_id') {
                requestFields[fieldList[0]] = state.val;
            }
            else if (fieldList.length === 2 && fields.entity_id) {
                requestFields[fieldList[1 - fieldList.indexOf('entity_id')]] = state.val;
            }
        }
        this.log.debug(`Prepare service call for ${id} with (mapped) request parameters ${JSON.stringify(requestFields)} from value: ${JSON.stringify(state.val)}`);
        if (fields) {
            for (const field in fields) {
                if (!Object.prototype.hasOwnProperty.call(fields, field)) {
                    continue;
                }
                if (field === 'entity_id') {
                    target.entity_id = this.hassObjects[id].native.entity_id;
                }
                else if (requestFields[field] !== undefined) {
                    serviceData[field] = requestFields[field];
                }
            }
        }
        const noFields = Object.keys(serviceData).length === 0;
        const fieldKeys = fields ? Object.keys(fields).filter(f => f !== 'entity_id') : [];
        serviceData.entity_id = this.hassObjects[id].native.entity_id;
        this.log.debug(`Send to HASS for service ${this.hassObjects[id].native.attr} with ${this.hassObjects[id].native.domain || this.hassObjects[id].native.type} and data ${JSON.stringify(serviceData)}`);
        this.hass.callService(this.hassObjects[id].native.attr, this.hassObjects[id].native.domain || this.hassObjects[id].native.type, serviceData, target, err => {
            if (err) {
                this.log.error(`Cannot control ${id}: ${err}`);
            }
            if (err && noFields && fieldKeys.length) {
                this.log.warn(`Please make sure to provide a stringified JSON as value to set relevant fields! Please refer to the Readme for details!`);
                this.log.warn(`Allowed field keys are: ${fieldKeys.join(', ')}`);
            }
        });
    }
    onUnload(callback) {
        this.stopped = true;
        this.pendingStateChanges.clear();
        if (this.delayTimeout) {
            clearTimeout(this.delayTimeout);
            this.delayTimeout = null;
        }
        if (this.syncDebounceTimeout) {
            clearTimeout(this.syncDebounceTimeout);
            this.syncDebounceTimeout = null;
        }
        if (this.retryTimeout) {
            clearTimeout(this.retryTimeout);
            this.retryTimeout = null;
        }
        this.hass?.close();
        callback?.();
    }
    async syncStates(states) {
        if (states?.length) {
            for (const state of states) {
                if (this.stopped) {
                    break;
                }
                const id = state.id;
                delete state.id;
                if (!this.hassObjects[id]) {
                    this.log.debug(`Skip state sync for "${id}": object does not exist`);
                    continue;
                }
                try {
                    await this.setForeignStateAsync(id, state);
                }
                catch (err) {
                    if (!this.stopped) {
                        this.log.error(err.toString());
                    }
                }
            }
        }
    }
    async syncObjects(objects) {
        const stats = { newCount: 0, updatedCount: 0 };
        /** Name of the entity used by an older version, by entity_id (see getLegacyHassName) */
        const legacyHassNames = new Map();
        if (objects?.length) {
            for (const obj of objects) {
                if (this.stopped) {
                    break;
                }
                try {
                    const oldObj = await this.getForeignObjectAsync(obj._id);
                    if (!oldObj) {
                        this.log.debug(`Create "${obj._id}": ${JSON.stringify(obj.common)}`);
                        this.hassObjects[obj._id] = obj;
                        await this.setForeignObjectAsync(obj._id, obj);
                        stats.newCount++;
                    }
                    else {
                        this.hassObjects[obj._id] = oldObj;
                        let legacyHassName;
                        const entityId = obj.native?.entity_id;
                        if (entityId &&
                            typeof obj.native.hassName === 'string' &&
                            typeof oldObj.native?.hassName !== 'string' &&
                            oldObj.common?.name !== obj.common.name) {
                            // Written by an older version, which did not store the name of the entity. Read it
                            // once per entity, before the first object of the entity is renamed.
                            if (!legacyHassNames.has(entityId)) {
                                legacyHassNames.set(entityId, (0, objectSync_1.getLegacyHassName)(await this.getForeignObjectAsync(`${this.getEntityChannelId(entityId)}.state`)));
                            }
                            legacyHassName = legacyHassNames.get(entityId);
                        }
                        if ((0, objectSync_1.applyHassObject)(obj, oldObj, legacyHassName)) {
                            this.log.debug(`Update "${obj._id}": ${JSON.stringify(oldObj.common)}`);
                            await this.setForeignObjectAsync(obj._id, oldObj);
                            stats.updatedCount++;
                        }
                    }
                }
                catch (err) {
                    delete this.hassObjects[obj._id];
                    if (!this.stopped) {
                        this.log.error(err.toString());
                    }
                }
            }
        }
        return stats;
    }
    /**
     * Deletes the state_boolean objects that versions before 2.4 created for every entity, of entities
     * that are not on/off (e.g. sensor). Only entities that HASS reported in this sync are checked, so an
     * incomplete entity list (e.g. while HASS starts) deletes nothing.
     */
    /**
     * Deletes the service objects that are not created anymore: all of them if the option is off,
     * otherwise those of services that HASS does not report anymore or that are excluded. Domains
     * that HASS did not report (e.g. while it starts) are kept, and so are objects with custom settings.
     */
    async deleteObsoleteServiceObjects(expected, reportedDomains) {
        if (this.stopped) {
            return 0;
        }
        const folderId = `${this.namespace}.${services_1.SERVICES_FOLDER}`;
        let existing;
        try {
            // Without a type, js-controller returns only states
            existing = {
                ...(await this.getForeignObjectsAsync(`${folderId}.*`, 'channel')),
                ...(await this.getForeignObjectsAsync(`${folderId}.*`, 'state')),
            };
            const folder = await this.getForeignObjectAsync(folderId);
            if (folder) {
                existing[folderId] = folder;
            }
        }
        catch (err) {
            if (!this.stopped) {
                this.log.warn(`Cannot read the service objects: ${err}`);
            }
            return 0;
        }
        let deletedCount = 0;
        for (const id of (0, services_1.getObsoleteServiceObjectIds)(this.namespace, existing, expected, reportedDomains, obj => hasCustomConfig(obj))) {
            if (this.stopped) {
                break;
            }
            try {
                await this.delForeignObjectAsync(id);
                delete this.hassObjects[id];
                deletedCount++;
            }
            catch (err) {
                if (!this.stopped) {
                    this.log.error(`Error deleting object ${id}: ${err}`);
                }
            }
        }
        return deletedCount;
    }
    /** Calls the service of a service object (services.<domain>.<service>) with the written value */
    callServiceObject(id, state) {
        const { domain, service, fields, response } = this.hassObjects[id].native;
        const call = (0, services_1.buildServiceCall)(state.val, fields);
        if ('error' in call) {
            this.log.warn(`Cannot call ${domain}.${service}: ${call.error}`);
            return;
        }
        this.log.debug(`Call ${domain}.${service} with data ${JSON.stringify(call.data)} and target ${JSON.stringify(call.target || {})}`);
        this.hass.callService(service, domain, call.data, call.target || {}, (err, result) => {
            if (this.stopped) {
                return;
            }
            if (err) {
                this.log.error(`Cannot call ${domain}.${service}: ${err}`);
                const fieldKeys = Object.keys(fields || {});
                if (fieldKeys.length) {
                    this.log.warn(`Write a JSON string with the service data, e.g. {"${fieldKeys[0]}": ..., "target": {"entity_id": "..."}}. Allowed field keys are: ${fieldKeys.join(', ')}`);
                }
                return;
            }
            if (response && result?.response !== undefined) {
                // The data returned by the service, e.g. the forecast of weather.get_forecasts
                this.setForeignStateAsync(id, { val: JSON.stringify(result.response), ack: true }).catch(e => !this.stopped && this.log.warn(`Cannot write the response of ${domain}.${service}: ${e}`));
            }
        }, !!response);
    }
    async deleteObsoleteBooleanStates(noBooleanStateIds) {
        if (!noBooleanStateIds.size || this.stopped) {
            return 0;
        }
        let existing;
        try {
            existing = await this.getForeignObjectsAsync(`${this.namespace}.entities.*.state_boolean`, 'state');
        }
        catch (err) {
            if (!this.stopped) {
                this.log.warn(`Cannot read the state_boolean objects: ${err}`);
            }
            return 0;
        }
        let deletedCount = 0;
        for (const id of Object.keys(existing)) {
            if (this.stopped) {
                break;
            }
            if (!noBooleanStateIds.has(id)) {
                continue;
            }
            if (hasCustomConfig(existing[id])) {
                this.log.debug(`Keeping "${id}": object holds custom adapter configuration`);
                continue;
            }
            try {
                await this.delForeignObjectAsync(id);
                delete this.hassObjects[id];
                deletedCount++;
            }
            catch (err) {
                if (!this.stopped) {
                    this.log.error(`Error deleting object ${id}: ${err}`);
                }
            }
        }
        return deletedCount;
    }
    /**
     * Deletes once after the start the objects under entities.* that are in the other structure,
     * e.g. after the option groupByDevice was switched. The objects are recognized by native.entity_id,
     * so this is not limited by the DeleteGuard.
     */
    async deleteObjectsOfOtherStructure() {
        if (this.structureChecked || this.stopped) {
            return 0;
        }
        let existing;
        try {
            existing = await this.getAdapterObjectsAsync();
        }
        catch (err) {
            if (!this.stopped) {
                this.log.warn(`Cannot read the objects of the instance: ${err}`);
            }
            return 0;
        }
        const { ids, keptEntityIds } = (0, devices_1.getMisplacedEntityObjectIds)(this.namespace, existing, entityId => this.getEntityChannelId(entityId), new Set(this.config.groupByDevice ? this.entityDevices.values() : []), obj => hasCustomConfig(obj));
        for (const entityId of keptEntityIds) {
            this.log.info(`Keeping the objects of "${entityId}" in the old structure: they hold custom adapter configuration (history/influxdb/sql). Delete them manually after moving the settings.`);
        }
        let deletedCount = 0;
        for (const id of ids) {
            if (this.stopped) {
                return deletedCount;
            }
            try {
                await this.delForeignObjectAsync(id);
                delete this.hassObjects[id];
                deletedCount++;
            }
            catch (err) {
                if (!this.stopped) {
                    this.log.error(`Error deleting object ${id}: ${err}`);
                }
            }
        }
        if (deletedCount) {
            this.log.info(`Deleted ${deletedCount} object(s) of the previous structure under entities.`);
        }
        this.structureChecked = true;
        return deletedCount;
    }
    /** Deletes the objects under entities.* that are not synchronized anymore, keeping custom settings */
    async deleteObsoleteEntityObjects(expected) {
        if (this.stopped) {
            return 0;
        }
        let existing;
        try {
            existing = await this.getAdapterObjectsAsync();
        }
        catch (err) {
            if (!this.stopped) {
                this.log.warn(`Cannot read the objects of the instance: ${err}`);
            }
            return 0;
        }
        let deletedCount = 0;
        for (const id of (0, cleanup_1.getObsoleteEntityObjectIds)(this.namespace, existing, expected, hasCustomConfig)) {
            if (this.stopped) {
                break;
            }
            try {
                await this.delForeignObjectAsync(id);
                delete this.hassObjects[id];
                deletedCount++;
            }
            catch (err) {
                if (!this.stopped) {
                    this.log.error(`Error deleting object ${id}: ${err}`);
                }
            }
        }
        return deletedCount;
    }
    /** Writes or removes the JSON states host.all_entities and host.synced_entities */
    async updateHostStates(entities) {
        const hostStates = [
            {
                id: 'host.all_entities',
                name: 'All Home Assistant entities as JSON',
                enabled: this.config.exposeAllEntitiesJson,
                ids: entities.filter(entity => entity?.entity_id).map(entity => entity.entity_id),
            },
            {
                id: 'host.synced_entities',
                name: 'Synced Home Assistant entities as JSON',
                enabled: this.config.exposeSyncedEntitiesJson,
                ids: this.syncedEntityIds,
            },
        ];
        try {
            for (const { id, name, enabled, ids } of hostStates) {
                if (!enabled) {
                    if (await this.getObjectAsync(id)) {
                        await this.delObjectAsync(id);
                    }
                    continue;
                }
                await this.setObjectNotExistsAsync('host', { type: 'channel', common: { name: 'Host' }, native: {} });
                await this.setObjectNotExistsAsync(id, {
                    type: 'state',
                    common: { name, role: 'json', type: 'string', read: true, write: false },
                    native: {},
                });
                await this.setStateChangedAsync(id, { val: JSON.stringify([...ids].sort()), ack: true });
            }
            if (!hostStates.some(state => state.enabled) && (await this.getObjectAsync('host'))) {
                await this.delObjectAsync('host');
            }
        }
        catch (err) {
            if (!this.stopped) {
                this.log.warn(`Cannot write the host states: ${err}`);
            }
        }
    }
    async parseStates(entities, services) {
        const objs = [];
        const states = [];
        const expectedObjects = new Set();
        let excludedCount = 0;
        let excludedObjectCount = 0;
        const excludedIds = [];
        /** state_boolean objects of entities that are not on/off (reported by HASS in this sync) */
        const noBooleanStateIds = new Set();
        for (let e = 0; e < entities.length; e++) {
            const entity = entities[e];
            if (!entity) {
                continue;
            }
            if (this.isEntityExcluded(entity.entity_id)) {
                excludedCount++;
                if (this.config.verboseFilterLog && !this.initialSyncCompleted) {
                    excludedIds.push(entity.entity_id);
                }
                continue;
            }
            const name = (0, objectSync_1.getHassName)(entity);
            const desc = entity.attributes?.attribution || undefined;
            const serviceType = entity.entity_id.split('.')[0];
            const channelId = this.getEntityChannelId(entity.entity_id);
            expectedObjects.add(channelId);
            const deviceId = this.config.groupByDevice ? this.entityDevices.get(entity.entity_id) : undefined;
            if (deviceId) {
                const deviceObjectId = `${this.namespace}.entities.${(0, devices_1.getDeviceKey)(deviceId, this.FORBIDDEN_CHARS)}`;
                if (!expectedObjects.has(deviceObjectId)) {
                    expectedObjects.add(deviceObjectId);
                    const device = this.devices.get(deviceId) || { name: deviceId };
                    const deviceObj = {
                        _id: deviceObjectId,
                        type: 'device',
                        common: {
                            name: device.name,
                        },
                        native: {
                            device_id: deviceId,
                            hassName: device.name,
                        },
                    };
                    if (device.manufacturer) {
                        deviceObj.native.manufacturer = device.manufacturer;
                    }
                    if (device.model) {
                        deviceObj.native.model = device.model;
                    }
                    objs.push(deviceObj);
                }
            }
            const channel = {
                _id: channelId,
                common: {
                    name,
                },
                type: 'channel',
                native: {
                    object_id: entity.object_id,
                    entity_id: entity.entity_id,
                    hassName: name,
                },
            };
            if (desc) {
                channel.common.desc = desc;
            }
            objs.push(channel);
            const lc = entity.last_changed ? new Date(entity.last_changed).getTime() : undefined;
            const ts = entity.last_updated ? new Date(entity.last_updated).getTime() : undefined;
            if (entity.state !== undefined) {
                const stateId = `${channelId}.state`;
                if (this.isObjectIdExcluded(stateId)) {
                    excludedObjectCount++;
                }
                else {
                    expectedObjects.add(stateId);
                    const obj = {
                        _id: stateId,
                        type: 'state',
                        common: {
                            name: `${name} STATE`,
                            type: typeof entity.state,
                            role: getRoleForState(entity),
                            read: true,
                            write: false,
                        },
                        native: {
                            object_id: entity.object_id,
                            domain: entity.domain,
                            entity_id: entity.entity_id,
                            hassName: name,
                        },
                    };
                    if (entity.attributes?.unit_of_measurement) {
                        obj.common.unit = entity.attributes.unit_of_measurement;
                    }
                    objs.push(obj);
                    let val = entity.state;
                    if ((typeof val === 'object' && val !== null) || Array.isArray(val)) {
                        val = JSON.stringify(val);
                    }
                    states.push({ id: obj._id, lc, ts, val, ack: true });
                }
                // Boolean state for entities that are on/off: switchable if the domain has turn_on/turn_off.
                // Other entities get none, an existing one of an older version is deleted.
                const booleanKind = (0, objectSync_1.getBooleanStateKind)(serviceType, services);
                const boolStateId = `${channelId}.state_boolean`;
                if (!booleanKind) {
                    noBooleanStateIds.add(boolStateId);
                }
                else if (this.isObjectIdExcluded(boolStateId)) {
                    excludedObjectCount++;
                }
                else {
                    expectedObjects.add(boolStateId);
                    const booleanObj = {
                        _id: boolStateId,
                        type: 'state',
                        common: {
                            name: `${name} STATE_BOOLEAN`,
                            type: 'boolean',
                            read: true,
                            write: booleanKind === 'switch',
                            role: booleanKind === 'switch'
                                ? 'switch'
                                : (0, objectSync_1.getBooleanSensorRole)(entity.attributes?.device_class),
                        },
                        native: {
                            object_id: entity.object_id,
                            domain: entity.domain,
                            entity_id: entity.entity_id,
                            attr: 'state',
                            type: entity.domain,
                            hassName: name,
                        },
                    };
                    objs.push(booleanObj);
                    states.push({
                        id: boolStateId,
                        lc: lc || Date.now(),
                        ts: ts || Date.now(),
                        val: (0, objectSync_1.toBooleanState)(entity.state),
                        ack: true,
                    });
                }
            }
            if (entity.attributes) {
                for (const attr in entity.attributes) {
                    if (!Object.prototype.hasOwnProperty.call(entity.attributes, attr) ||
                        attr === 'friendly_name' ||
                        attr === 'unit_of_measurement' ||
                        attr === 'icon' ||
                        !attr.length) {
                        continue;
                    }
                    let common;
                    if (knownAttributes[attr]) {
                        common = { ...knownAttributes[attr] };
                    }
                    else {
                        common = {};
                    }
                    const attrId = attr.replace(this.FORBIDDEN_CHARS, '_').replace(/\.+$/, '_');
                    const fullAttrId = `${channelId}.${attrId}`;
                    if (this.isObjectIdExcluded(fullAttrId)) {
                        excludedObjectCount++;
                        continue;
                    }
                    expectedObjects.add(fullAttrId);
                    const obj = {
                        _id: fullAttrId,
                        type: 'state',
                        common,
                        native: {
                            object_id: entity.object_id,
                            domain: entity.domain,
                            entity_id: entity.entity_id,
                            attr,
                            hassName: name,
                        },
                    };
                    common.name ||= `${name} ${attr.replace(/_/g, ' ')}`;
                    common.read ??= true;
                    common.write ??= false;
                    common.type ??= mapTypes[typeof entity.attributes[attr]];
                    common.role ??= getRoleForAttribute(attr, entity.attributes[attr], common.type);
                    objs.push(obj);
                    let val = entity.attributes[attr];
                    if ((typeof val === 'object' && val !== null) || Array.isArray(val)) {
                        val = JSON.stringify(val);
                    }
                    states.push({ id: obj._id, lc, ts, val, ack: true });
                }
            }
            if (services[serviceType] && !skipServices.includes(serviceType)) {
                const service = services[serviceType];
                for (const s in service) {
                    if (Object.prototype.hasOwnProperty.call(service, s)) {
                        const serviceId = `${channelId}.${s}`;
                        if (this.isObjectIdExcluded(serviceId)) {
                            excludedObjectCount++;
                            continue;
                        }
                        expectedObjects.add(serviceId);
                        const obj = {
                            _id: serviceId,
                            type: 'state',
                            common: {
                                name: entity.entity_id,
                                desc: service[s].description,
                                read: false,
                                write: true,
                                type: 'mixed',
                                role: 'button',
                            },
                            native: {
                                object_id: entity.object_id,
                                domain: entity.domain,
                                fields: service[s].fields,
                                entity_id: entity.entity_id,
                                attr: s,
                                type: serviceType,
                            },
                        };
                        objs.push(obj);
                    }
                }
            }
        }
        // Objects for all services (also of integrations, e.g. dreame_vacuum.vacuum_clean_segment)
        const serviceObjects = this.config.serviceObjects
            ? (0, services_1.getServiceObjects)(this.namespace, services, id => {
                const excluded = this.isObjectIdExcluded(id);
                if (excluded) {
                    excludedObjectCount++;
                }
                return excluded;
            })
            : [];
        objs.push(...serviceObjects);
        const canDelete = this.deleteGuard.check(entities.length, this.labelsComplete);
        let deletedCount = (await this.deleteObjectsOfOtherStructure()) +
            (await this.deleteObsoleteBooleanStates(noBooleanStateIds)) +
            (await this.deleteObsoleteServiceObjects(new Set(serviceObjects.map(obj => obj._id)), this.config.serviceObjects ? new Set(Object.keys(services)) : null));
        if (this.stopped) {
            return;
        }
        const syncStats = await this.syncObjects(objs);
        if (this.stopped) {
            return;
        }
        await this.syncStates(states);
        if (this.stopped) {
            return;
        }
        if (canDelete) {
            deletedCount += await this.deleteObsoleteEntityObjects(expectedObjects);
        }
        else {
            this.log.debug(`Not deleting obsolete objects yet (entities=${entities.length}, labels complete=${this.labelsComplete})`);
            this.scheduleSyncRetry();
        }
        // With an incomplete snapshot the list of the synchronized entities is not reduced
        if (canDelete || !this.syncedEntityIds.length) {
            this.syncedEntityIds = entities
                .filter(entity => entity && !this.isEntityExcluded(entity.entity_id))
                .map(entity => entity.entity_id);
        }
        await this.updateHostStates(entities);
        if (this.stopped) {
            return;
        }
        if (syncStats.newCount > 0 || deletedCount > 0) {
            const changes = [];
            if (syncStats.newCount > 0) {
                changes.push(`${syncStats.newCount} created`);
            }
            if (deletedCount > 0) {
                changes.push(`${deletedCount} deleted`);
            }
            this.log.info(`Synchronization completed: ${changes.join(', ')}`);
        }
        if (excludedCount > 0) {
            this.log.info(`Entity filter excluded ${excludedCount} entit${excludedCount === 1 ? 'y' : 'ies'} from sync`);
        }
        if (excludedObjectCount > 0) {
            this.log.info(`Entity filter excluded ${excludedObjectCount} single object${excludedObjectCount === 1 ? '' : 's'} from sync`);
        }
        if (excludedIds.length > 0) {
            for (const id of excludedIds) {
                this.log.info(`Entity filter excluded: ${id}`);
            }
        }
        this.initialSyncCompleted = true;
    }
    /**
     * Applies the state changes buffered while a synchronization was running. A sync can take
     * minutes on large installations. Applying these events right away would let the older
     * get_states snapshot overwrite them, and dropping them would leave rarely changing states
     * (e.g. door contacts) outdated until their next change.
     * Only the latest event per entity is kept. It is at least as new as the snapshot, so
     * replaying it never writes an older value.
     */
    async replayPendingStateChanges() {
        if (!this.pendingStateChanges.size) {
            return;
        }
        this.log.debug(`Applying ${this.pendingStateChanges.size} state change(s) received during synchronization`);
        // Each entry is removed before it is applied. A live event arriving meanwhile removes
        // its entity from the map, so it is never overwritten by an older buffered one.
        for (const [entityId, entity] of this.pendingStateChanges) {
            if (this.syncsRunning || this.stopped) {
                // A new sync started: keep the rest buffered, it is replayed when that one ends
                break;
            }
            this.pendingStateChanges.delete(entityId);
            try {
                await this.onHassStateChanged(entity);
            }
            catch (err) {
                if (!this.stopped) {
                    this.log.error(`Cannot apply state change for ${entityId}: ${err}`);
                }
            }
        }
    }
    /**
     * Renames the objects of an entity that was renamed in HASS, keeping names changed in ioBroker.
     * Only the objects of this entity are changed (no synchronization): the name of some entities
     * changes with every state change (e.g. templates in the name).
     */
    async renameEntityObjects(channelObjectId, hassName) {
        this.log.debug(`${channelObjectId} was renamed in HASS to "${hassName}"`);
        const ids = Object.keys(this.hassObjects).filter(id => id === channelObjectId || id.startsWith(`${channelObjectId}.`));
        for (const id of ids) {
            if (this.stopped) {
                return;
            }
            try {
                // Read it again: it may have been changed in ioBroker since the synchronization
                const obj = await this.getForeignObjectAsync(id);
                if (!obj) {
                    delete this.hassObjects[id];
                    continue;
                }
                const parts = (0, objectSync_1.getRenamedParts)(obj, hassName);
                if (parts) {
                    await this.extendForeignObjectAsync(id, parts);
                    if (parts.common) {
                        obj.common.name = parts.common.name;
                    }
                    obj.native.hassName = hassName;
                }
                this.hassObjects[id] = obj;
            }
            catch (err) {
                if (!this.stopped) {
                    this.log.error(`Cannot rename ${id}: ${err}`);
                }
            }
        }
    }
    async onHassStateChanged(entity) {
        if (this.isEntityExcluded(entity.entity_id)) {
            this.log.debug(`Entity filter: ignored state_changed for ${entity.entity_id}`);
            return;
        }
        const channelObjectId = this.getEntityChannelId(entity.entity_id);
        const id = `${channelObjectId.substring(this.namespace.length + 1)}.`;
        const lc = entity.last_changed ? new Date(entity.last_changed).getTime() : undefined;
        const ts = entity.last_updated ? new Date(entity.last_updated).getTime() : undefined;
        const name = (0, objectSync_1.getHassName)(entity);
        // Channels without native.hassName were written by an older version and get it with the next sync
        const knownName = this.hassObjects[channelObjectId]?.native?.hassName;
        if (typeof knownName === 'string' && knownName !== name) {
            await this.renameEntityObjects(channelObjectId, name);
        }
        if (entity.state !== undefined) {
            const stateObjectId = `${this.namespace}.${id}state`;
            if (this.isObjectIdExcluded(stateObjectId)) {
                this.log.debug(`Entity filter: ignored state_changed for ${id}state`);
            }
            else if (this.hassObjects[stateObjectId]) {
                await this.setStateAsync(`${id}state`, { val: entity.state, ack: true, lc, ts });
            }
            else {
                this.log.info(`State changed for unknown object ${id}state. Triggering synchronization to resync the objects.`);
                this.debouncedSync();
            }
            // Update boolean state
            const booleanObjectId = `${this.namespace}.${id}state_boolean`;
            if (this.isObjectIdExcluded(booleanObjectId)) {
                this.log.debug(`Entity filter: ignored state_changed for ${id}state_boolean`);
            }
            else if (this.hassObjects[booleanObjectId]) {
                await this.setStateAsync(`${id}state_boolean`, {
                    val: (0, objectSync_1.toBooleanState)(entity.state),
                    ack: true,
                    lc: lc || Date.now(),
                    ts: ts || Date.now(),
                });
            }
        }
        if (entity.attributes) {
            // Attributes belong to the entity channel. Do not check the `state` object here:
            // it may be excluded by an object path pattern, and every attribute update would
            // then trigger a full resync.
            for (const attr in entity.attributes) {
                if (!Object.prototype.hasOwnProperty.call(entity.attributes, attr) ||
                    attr === 'friendly_name' ||
                    attr === 'unit_of_measurement' ||
                    attr === 'icon' ||
                    !attr.length) {
                    continue;
                }
                let val = entity.attributes[attr];
                if ((typeof val === 'object' && val !== null) || Array.isArray(val)) {
                    val = JSON.stringify(val);
                }
                const attrId = attr.replace(this.FORBIDDEN_CHARS, '_').replace(/\.+$/, '_');
                const fullAttrId = `${this.namespace}.${id}${attrId}`;
                if (this.isObjectIdExcluded(fullAttrId)) {
                    this.log.debug(`Entity filter: ignored state_changed for ${id}${attrId}`);
                    continue;
                }
                if (this.hassObjects[channelObjectId]) {
                    if (!this.hassObjects[fullAttrId]) {
                        // Attribute appeared after initial sync — create object dynamically
                        const common = {
                            ...knownAttributes[attr],
                            // Same name and native as the synchronization gives it, so it is not changed there
                            name: `${name} ${attr.replace(/_/g, ' ')}`,
                            read: true,
                            write: false,
                            role: 'state',
                            type: mapTypes[typeof entity.attributes[attr]] ?? 'mixed',
                        };
                        const newObj = {
                            _id: fullAttrId,
                            type: 'state',
                            common,
                            native: { entity_id: entity.entity_id, attr, hassName: name },
                        };
                        this.log.debug(`Creating missing attribute object ${fullAttrId}`);
                        await this.setForeignObjectAsync(fullAttrId, newObj);
                        this.hassObjects[fullAttrId] = newObj;
                    }
                    await this.setStateAsync(id + attrId, { val, ack: true, lc, ts });
                }
                else {
                    this.log.info(`State changed for unknown object ${id + attrId}. Triggering synchronization to resync the objects.`);
                    this.debouncedSync();
                }
            }
        }
    }
    async main() {
        this.config.host ||= '127.0.0.1';
        this.config.port = parseInt(String(this.config.port), 10) || 8123;
        this.entityFilter = (0, entityFilter_1.buildEntityFilter)(this.config);
        for (const error of this.entityFilter.errors) {
            this.log.warn(error);
        }
        const { whitelist, blacklist, pathBlacklist, labelWhitelist, labelBlacklist } = this.entityFilter;
        this.log.info(`Entity filter: whitelist=${whitelist.length}, blacklist=${blacklist.length + pathBlacklist.length}, labelWhitelist=${labelWhitelist.length}, labelBlacklist=${labelBlacklist.length}`);
        await this.setStateAsync('info.connection', false, true);
        this.hass = new hass_1.default(this.config, this.log);
        this.hass.on('error', err => this.log.error(err));
        this.hass.on('state_changed', async (entity) => {
            if (this.stopped) {
                return;
            }
            this.log.debug(`HASS-Message: State Changed: ${JSON.stringify(entity)}`);
            if (!entity || typeof entity.entity_id !== 'string') {
                return;
            }
            if (!this.initialSyncCompleted || this.syncsRunning) {
                // A sync is running: its snapshot would overwrite this newer value, and objects
                // may still be created. Keep the latest change per entity and apply it afterward.
                this.log.debug(`Deferring state_changed for ${entity.entity_id} until synchronization completed`);
                this.pendingStateChanges.set(entity.entity_id, entity);
                return;
            }
            // This live event supersedes a buffered one that was not replayed yet
            this.pendingStateChanges.delete(entity.entity_id);
            try {
                await this.onHassStateChanged(entity);
            }
            catch (err) {
                if (!this.stopped) {
                    this.log.error(`Cannot apply state change for ${entity.entity_id}: ${err}`);
                }
            }
        });
        this.hass.on('registry_updated', (eventType) => {
            // Entities moved to another device, devices renamed, ...
            if (this.stopped || !this.config.groupByDevice || !this.initialSyncCompleted) {
                return;
            }
            this.log.debug(`HASS-Message: ${eventType}. Triggering synchronization.`);
            this.debouncedSync();
        });
        this.hass.on('connected', () => {
            if (!this.hassConnected) {
                this.log.debug('Connected');
                this.hassConnected = true;
                this.deleteGuard.connected();
                this.setStateAsync('info.connection', true, true).catch(err => {
                    if (!this.stopped) {
                        this.log.warn(`Cannot set connection state: ${err}`);
                    }
                });
                // Events received from now on may be older or newer than the coming snapshot
                this.beginSync();
                this.hass.getConfig(err => {
                    if (err) {
                        this.log.error(`Cannot read config: ${err}`);
                        void this.endSync();
                        return;
                    }
                    this.delayTimeout = setTimeout(() => {
                        this.delayTimeout = null;
                        if (this.stopped) {
                            void this.endSync();
                            return;
                        }
                        this.hass.getStates((err, states) => {
                            if (this.stopped || err) {
                                if (err) {
                                    this.log.error(`Cannot read states: ${err}`);
                                }
                                void this.endSync();
                                return;
                            }
                            this.delayTimeout = setTimeout(() => {
                                this.delayTimeout = null;
                                if (this.stopped) {
                                    void this.endSync();
                                    return;
                                }
                                this.hass.getServices(async (err, services) => {
                                    if (this.stopped || err) {
                                        if (err) {
                                            this.log.error(`Cannot read services: ${err}`);
                                        }
                                        await this.endSync();
                                        return;
                                    }
                                    if (!(await this.loadDeviceRegistries()) || this.stopped) {
                                        await this.endSync();
                                        return;
                                    }
                                    try {
                                        await this.parseStates(states, services);
                                    }
                                    catch (err) {
                                        if (!this.stopped) {
                                            this.log.error(`Cannot synchronize states: ${err}`);
                                        }
                                    }
                                    finally {
                                        await this.endSync();
                                    }
                                    if (this.stopped) {
                                        return;
                                    }
                                    this.log.info('Initialization completed');
                                    try {
                                        await this.subscribeStatesAsync('*');
                                    }
                                    catch (err) {
                                        if (!this.stopped) {
                                            this.log.error(`Cannot subscribe states: ${err}`);
                                        }
                                    }
                                });
                            }, 100);
                        });
                    }, 100);
                });
            }
        });
        this.hass.on('disconnected', () => {
            if (this.hassConnected) {
                this.log.debug('Disconnected');
                this.hassConnected = false;
                this.deleteGuard.disconnected();
                this.setStateAsync('info.connection', false, true).catch(err => {
                    if (!this.stopped) {
                        this.log.warn(`Cannot set connection state: ${err}`);
                    }
                });
            }
        });
        this.hass.connect();
    }
}
exports.default = HassAdapter;
if (require.main !== module) {
    // Export the constructor in compact mode
    module.exports = (options) => new HassAdapter(options);
}
else {
    // otherwise start the instance directly
    (() => new HassAdapter())();
}
//# sourceMappingURL=main.js.map