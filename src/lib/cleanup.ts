/** Deletion of objects that are not synchronized anymore, and the protection against deleting too early */

/** No deletion during this time after the connection to Home Assistant was established */
export const DELETE_WARMUP_MS = 2 * 60 * 1000;
/** Number of complete snapshots in a row before objects are deleted */
export const MIN_STABLE_SNAPSHOTS_FOR_DELETE = 3;
/** Once a snapshot was accepted, a smaller one than this is regarded as incomplete */
const MIN_SNAPSHOT_SIZE = 50;
/** ... as is one with less than this share of the last accepted snapshot */
const MIN_SNAPSHOT_SHARE = 0.7;
/** A smaller snapshot that stays for this long is accepted as the new state of Home Assistant */
export const ACCEPT_SMALLER_AFTER_MS = 30 * 60 * 1000;
/** Smaller snapshots count as the same state if they differ by not more than this share */
const SAME_SIZE_TOLERANCE = 0.05;

export class DeleteGuard {
    private connectedSince = 0;
    private stableStreak = 0;
    private lastCount: number | null = null;
    private minSize = MIN_SNAPSHOT_SIZE;
    /** The smaller snapshot that is waiting to be accepted */
    private smaller: { count: number; since: number } | null = null;

    public connected(now: number = Date.now()): void {
        this.connectedSince = now;
        this.stableStreak = 0;
        this.smaller = null;
    }

    public disconnected(): void {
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
    public check(count: number, dataComplete: boolean, now: number = Date.now()): boolean {
        let stable =
            count > 0 &&
            (this.lastCount === null ||
                count >= Math.max(this.minSize, Math.floor(this.lastCount * MIN_SNAPSHOT_SHARE)));

        if (stable || !count || !dataComplete) {
            this.smaller = null;
        } else if (!this.smaller || Math.abs(count - this.smaller.count) > this.smaller.count * SAME_SIZE_TOLERANCE) {
            this.smaller = { count, since: now };
        } else if (now - this.smaller.since >= ACCEPT_SMALLER_AFTER_MS) {
            this.lastCount = count;
            this.minSize = Math.min(MIN_SNAPSHOT_SIZE, count);
            this.smaller = null;
            stable = true;
            // It was seen for long enough, no further confirmation needed
            this.stableStreak = MIN_STABLE_SNAPSHOTS_FOR_DELETE - 1;
        }

        this.stableStreak = stable ? this.stableStreak + 1 : 0;

        const allowed =
            stable &&
            dataComplete &&
            !!this.connectedSince &&
            now - this.connectedSince >= DELETE_WARMUP_MS &&
            this.stableStreak >= MIN_STABLE_SNAPSHOTS_FOR_DELETE;

        if (count > 0 && (allowed || this.lastCount === null)) {
            this.lastCount = count;
        }
        return allowed;
    }
}

/**
 * The existing objects under entities.* to delete, children before their parents. This includes
 * channels, folders and devices that become empty.
 *
 * @param namespace the instance, e.g. `hass.0`
 * @param existing all objects of the instance
 * @param expected the ids of the objects of this synchronization
 * @param keep returns true for objects that must be kept anyway (e.g. with custom settings)
 */
export function getObsoleteEntityObjectIds(
    namespace: string,
    existing: Record<string, ioBroker.Object>,
    expected: Set<string>,
    keep: (obj: ioBroker.Object) => boolean,
): string[] {
    const prefix = `${namespace}.entities.`;
    const keptIds = new Set<string>(expected);
    const candidates: string[] = [];

    for (const id of Object.keys(existing)) {
        if (!id.startsWith(prefix) || expected.has(id)) {
            continue;
        }
        if (keep(existing[id])) {
            keptIds.add(id);
        } else {
            candidates.push(id);
        }
    }

    // A parent stays as long as one of its children stays
    const keptParents = new Set<string>();
    for (const id of keptIds) {
        const parts = id.split('.');
        for (let i = parts.length - 1; i > 0; i--) {
            keptParents.add(parts.slice(0, i).join('.'));
        }
    }

    return candidates.filter(id => !keptParents.has(id)).sort((a, b) => b.length - a.length);
}
