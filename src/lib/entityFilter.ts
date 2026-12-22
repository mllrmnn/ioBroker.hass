/**
 * Regex filter for entities (by entity_id and by Home Assistant label).
 *
 * Blacklist patterns starting with `entities.` or `services.` (a leading `^` and `\.` are allowed too)
 * address object ids without instance prefix, so single datapoints and services can be excluded.
 */

/** Prefix of the object paths of entities */
export const OBJECT_PATH_PREFIX = 'entities.';

const PATH_PATTERN = /^\^?(entities|services)\\?\./;

export interface FilterConfig {
    whitelist?: string;
    blacklist?: string;
    labelWhitelist?: string;
    labelBlacklist?: string;
    labelWhitelistOverridesBlacklist?: boolean;
}

export interface EntityFilter {
    whitelist: RegExp[];
    blacklist: RegExp[];
    /** Blacklist patterns for object ids without instance prefix */
    pathBlacklist: RegExp[];
    labelWhitelist: RegExp[];
    labelBlacklist: RegExp[];
    labelWhitelistOverridesBlacklist: boolean;
    /** Messages about patterns that are no valid regular expressions */
    errors: string[];
}

/** Labels (IDs and names) by entity_id */
export type EntityLabels = Map<string, string[]>;

/** Splits the configured list: one pattern per line, or separated by comma or semicolon */
export function splitPatterns(value: string | undefined): string[] {
    return String(value || '')
        .split(/\r?\n/)
        .filter(line => !line.trim().startsWith('#'))
        .flatMap(line => line.split(/[,;]/))
        .map(entry => entry.trim())
        .filter(entry => !!entry);
}

export function buildEntityFilter(config: FilterConfig): EntityFilter {
    const errors: string[] = [];
    const compile = (value: string | undefined, name: string): RegExp[] => {
        const result: RegExp[] = [];
        for (const entry of splitPatterns(value)) {
            try {
                result.push(new RegExp(entry));
            } catch (err) {
                errors.push(`Invalid ${name} regex "${entry}": ${(err as Error).message}`);
            }
        }
        return result;
    };
    const blacklist = compile(config.blacklist, 'blacklist');

    return {
        whitelist: compile(config.whitelist, 'whitelist'),
        blacklist: blacklist.filter(regex => !PATH_PATTERN.test(regex.source)),
        pathBlacklist: blacklist.filter(regex => PATH_PATTERN.test(regex.source)),
        labelWhitelist: compile(config.labelWhitelist, 'labelWhitelist'),
        labelBlacklist: compile(config.labelBlacklist, 'labelBlacklist'),
        labelWhitelistOverridesBlacklist: config.labelWhitelistOverridesBlacklist !== false,
        errors,
    };
}

/** True if the labels of the entities have to be read from Home Assistant */
export function usesLabels(filter: EntityFilter): boolean {
    return !!(filter.labelWhitelist.length || filter.labelBlacklist.length);
}

const matches = (patterns: RegExp[], value: string): boolean => patterns.some(regex => regex.test(value));

const matchesLabel = (patterns: RegExp[], labels: string[]): boolean => labels.some(label => matches(patterns, label));

/** True if a label whitelist match of this entity switches the blacklists off */
function isOverridden(filter: EntityFilter, labels: string[]): boolean {
    return filter.labelWhitelistOverridesBlacklist && matchesLabel(filter.labelWhitelist, labels);
}

/**
 * The whitelists are combined with OR (both empty: everything is allowed), every blacklist match excludes.
 */
export function isEntityIdExcluded(entityId: string, filter: EntityFilter, labels: string[] = []): boolean {
    const hasWhitelist = filter.whitelist.length > 0 || filter.labelWhitelist.length > 0;
    if (hasWhitelist && !matches(filter.whitelist, entityId) && !matchesLabel(filter.labelWhitelist, labels)) {
        return true;
    }
    // Path patterns name objects explicitly, so a label does not override them
    if (matches(filter.pathBlacklist, `${OBJECT_PATH_PREFIX}${entityId}`)) {
        return true;
    }
    if (isOverridden(filter, labels)) {
        return false;
    }
    return matches(filter.blacklist, entityId) || matchesLabel(filter.labelBlacklist, labels);
}

/**
 * Returns true if a single object (state, attribute or service) is excluded.
 * The path is the object id without instance prefix, e.g. `entities.sensor.foo.device_class`.
 */
export function isObjectPathExcluded(path: string, filter: EntityFilter): boolean {
    return matches(filter.pathBlacklist, path);
}

/** Builds the labels of the entities from the entity and label registry of Home Assistant */
export function buildEntityLabels(entityRegistry: unknown, labelRegistry: unknown): EntityLabels {
    const names = new Map<string, string>();
    for (const label of Array.isArray(labelRegistry) ? labelRegistry : []) {
        if (label?.label_id && label.name) {
            names.set(label.label_id, label.name);
        }
    }

    const result: EntityLabels = new Map();
    for (const entity of Array.isArray(entityRegistry) ? entityRegistry : []) {
        if (typeof entity?.entity_id !== 'string' || !Array.isArray(entity.labels)) {
            continue;
        }
        const labels: string[] = [];
        for (const id of entity.labels) {
            labels.push(id);
            const name = names.get(id);
            if (name) {
                labels.push(name);
            }
        }
        result.set(entity.entity_id, labels);
    }
    return result;
}
