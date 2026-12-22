# Sync filtering and cleanup

## Filter fields

| Setting | Matches |
|---|---|
| Entity whitelist | `entity_id` |
| Entity blacklist | `entity_id`, or object paths (see below) |
| Label whitelist | label ID or name of the entity |
| Label blacklist | label ID or name of the entity |
| Label whitelist overrides blacklists | on by default |

All lists are regular expressions, one per line or separated by comma or semicolon (so a pattern cannot
contain these characters). Expressions are not anchored: `iob` matches `sensor.iob_x`. Lines starting
with `#` are comments.

- Whitelists are combined with OR. If both are empty, every entity is allowed.
- Every blacklist match excludes the entity.
- With the override switched on, an entity matched by the label whitelist ignores the entity and label blacklist.
  Lines starting with `entities.` or `services.` always apply.
- Only labels assigned to the entity itself count, not those of its device or area.
- A changed label takes effect with the next synchronization, at the latest after a restart of the adapter.

## Single objects and services

Blacklist lines starting with `entities.` or `services.` (`^` and `\.` are allowed) are matched against the
object id without instance prefix:

```
^entities\..*\.device_class$
^services\.notify\.
```

## Cleanup

Objects under `entities.*` that are not synchronized anymore (filtered, or removed in Home Assistant) are
deleted, together with emptied channels. Objects with custom settings (history, influxdb, sql) are kept.

Nothing is deleted until the adapter has been connected for 2 minutes and received 3 complete snapshots in
a row. A snapshot is complete if it has at least 70 % of the entities of the last accepted one, and at least
50 entities, and if the labels could be read. Until then the adapter synchronizes again every 15 seconds.

If Home Assistant keeps reporting a smaller number (within 5 %) for 30 minutes, it is accepted as the new
state: the obsolete objects are deleted and the repeated synchronization stops. This also applies to
installations with fewer than 50 entities. **Note:** if Home Assistant is only partly loaded for longer than
that, the objects of the missing entities are deleted.

## JSON states

- `host.all_entities`: all entity_ids of Home Assistant (off by default)
- `host.synced_entities`: the entity_ids that pass the filters (on by default)
