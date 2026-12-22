"use strict";
/** Deletion of objects that are not synchronized anymore, and the protection against deleting too early */
Object.defineProperty(exports, "__esModule", { value: true });
exports.DeleteGuard = exports.ACCEPT_SMALLER_AFTER_MS = exports.MIN_STABLE_SNAPSHOTS_FOR_DELETE = exports.DELETE_WARMUP_MS = void 0;
exports.getObsoleteEntityObjectIds = getObsoleteEntityObjectIds;
/** No deletion during this time after the connection to Home Assistant was established */
exports.DELETE_WARMUP_MS = 2 * 60 * 1000;
/** Number of complete snapshots in a row before objects are deleted */
exports.MIN_STABLE_SNAPSHOTS_FOR_DELETE = 3;
/** Once a snapshot was accepted, a smaller one than this is regarded as incomplete */
const MIN_SNAPSHOT_SIZE = 50;
/** ... as is one with less than this share of the last accepted snapshot */
const MIN_SNAPSHOT_SHARE = 0.7;
/** A smaller snapshot that stays for this long is accepted as the new state of Home Assistant */
exports.ACCEPT_SMALLER_AFTER_MS = 30 * 60 * 1000;
/** Smaller snapshots count as the same state if they differ by not more than this share */
const SAME_SIZE_TOLERANCE = 0.05;
class DeleteGuard {
    connectedSince = 0;
    stableStreak = 0;
    lastCount = null;
    minSize = MIN_SNAPSHOT_SIZE;
    /** The smaller snapshot that is waiting to be accepted */
    smaller = null;
    connected(now = Date.now()) {
        this.connectedSince = now;
        this.stableStreak = 0;
        this.smaller = null;
    }
    disconnected() {
        this.connectedSince = 0;
        this.stableStreak = 0;
        this.smaller = null;
    }
    /**
     * Has to be called once per synchronization.
     *
     * @param count number of entities that Home Assistant reported
     * @param dataComplete false if other data needed for the filter (labels) could not be read
     * @param now current time
     * @returns true if obsolete objects may be deleted
     */
    check(count, dataComplete, now = Date.now()) {
        let stable = count > 0 &&
            (this.lastCount === null ||
                count >= Math.max(this.minSize, Math.floor(this.lastCount * MIN_SNAPSHOT_SHARE)));
        if (stable || !count || !dataComplete) {
            this.smaller = null;
        }
        else if (!this.smaller || Math.abs(count - this.smaller.count) > this.smaller.count * SAME_SIZE_TOLERANCE) {
            this.smaller = { count, since: now };
        }
        else if (now - this.smaller.since >= exports.ACCEPT_SMALLER_AFTER_MS) {
            this.lastCount = count;
            this.minSize = Math.min(MIN_SNAPSHOT_SIZE, count);
            this.smaller = null;
            stable = true;
            // It was seen for long enough, no further confirmation needed
            this.stableStreak = exports.MIN_STABLE_SNAPSHOTS_FOR_DELETE - 1;
        }
        this.stableStreak = stable ? this.stableStreak + 1 : 0;
        const allowed = stable &&
            dataComplete &&
            !!this.connectedSince &&
            now - this.connectedSince >= exports.DELETE_WARMUP_MS &&
            this.stableStreak >= exports.MIN_STABLE_SNAPSHOTS_FOR_DELETE;
        if (count > 0 && (allowed || this.lastCount === null)) {
            this.lastCount = count;
        }
        return allowed;
    }
}
exports.DeleteGuard = DeleteGuard;
/**
 * The existing objects under entities.* to delete, children before their parents. This includes
 * channels, folders and devices that become empty.
 *
 * @param namespace the instance, e.g. `hass.0`
 * @param existing all objects of the instance
 * @param expected the ids of the objects of this synchronization
 * @param keep returns true for objects that must be kept anyway (e.g. with custom settings)
 */
function getObsoleteEntityObjectIds(namespace, existing, expected, keep) {
    const prefix = `${namespace}.entities.`;
    const keptIds = new Set(expected);
    const candidates = [];
    for (const id of Object.keys(existing)) {
        if (!id.startsWith(prefix) || expected.has(id)) {
            continue;
        }
        if (keep(existing[id])) {
            keptIds.add(id);
        }
        else {
            candidates.push(id);
        }
    }
    // A parent stays as long as one of its children stays
    const keptParents = new Set();
    for (const id of keptIds) {
        const parts = id.split('.');
        for (let i = parts.length - 1; i > 0; i--) {
            keptParents.add(parts.slice(0, i).join('.'));
        }
    }
    return candidates.filter(id => !keptParents.has(id)).sort((a, b) => b.length - a.length);
}
//# sourceMappingURL=cleanup.js.map