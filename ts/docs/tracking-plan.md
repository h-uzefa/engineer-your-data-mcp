# Tracking plans

The tracking audit compares what the code sends with what the team planned. The plan is named in the audit config (`plan: { file, format? }`, relative to the config file), read by `loadPlan(file, format?)` in [`src/tracking/plan`](https://github.com/saratihq/engineer-your-data-mcp/blob/main/ts/src/tracking/plan/index.ts) and normalised into `PlannedEvent[]` (see [`src/tracking/types.ts`](https://github.com/saratihq/engineer-your-data-mcp/blob/main/ts/src/tracking/types.ts)). How the audit uses it is described in the [README](https://github.com/saratihq/engineer-your-data-mcp/blob/main/ts/README.md#tracking-audit).

Five formats are supported:

| Format id | What it is | Typical file |
|---|---|---|
| `yaml` | The canonical plan-as-code format described below | `tracking-plan.yaml` |
| `avo` (beta) | Avo tracking plan export, JSON Schema payload | `avo-export.json` |
| `segment-protocols` (beta) | Segment Protocols tracking plan rules (Public API) | `segment-rules.json` |
| `amplitude` (beta) | Amplitude Data tracking plan CSV export | `amplitude-events.csv` |
| `mixpanel-lexicon` (beta) | Mixpanel Lexicon CSV export, or the Lexicon Schemas API response | `lexicon.csv`, `lexicon-schemas.json` |

When the format is omitted it is detected from the file (see [Detection](#detection)). Each `PlannedEvent.source` is set to the format id.

The vendor importers are **beta**: each follows the vendor's documented export format and is tested against sample exports, not yet against many real workspaces. If an export is read wrongly, the YAML format is the dependable fallback.

## Plan-as-code (YAML)

Keep the plan next to the code, review changes to it in pull requests, and let CI fail when code and plan drift apart.

```yaml
# tracking-plan.yaml
events:
  - name: Signup Completed
    description: A user finished the signup form and verified their email.
    owner: growth
    destinations: [segment, mixpanel]
    properties:
      - name: plan
        type: string
        required: true
        enum: [free, pro, enterprise]
        description: Plan chosen at signup.
      - name: referrer
        type: string
        description: Where the user came from, if known.
      - name: invited
        type: boolean
        required: true

  - name: Workflow Created
    description: A workflow was saved for the first time.
    owner: editor-team
    properties:
      - name: workflow_id
        type: string
        required: true
      - name: node_count
        type: number
        required: true
      - name: node_types
        type: array
        description: Node types used, in canvas order.
      - name: template
        type: object

  - name: Workflow Shared
    status: deprecated
    description: Replaced by "Workflow Shared With User".
    owner: editor-team
    destinations: [segment]
    properties:
      - name: workflow_id
        type: string
        required: true
      - name: share_level
        type: number
        enum: [1, 2, 3]
```

### Events

| Key | Required | Default | Meaning |
|---|---|---|---|
| `name` | yes | | The event name exactly as the code sends it. Unique within the plan. |
| `description` | no | | What the event means and when it fires. |
| `owner` | no | | Team or person to ask about it. |
| `status` | no | `active` | `active` or `deprecated`. Keep retired events in the plan as `deprecated` instead of deleting them, so they stay distinguishable from events nobody planned. |
| `destinations` | no | `[]` | Destinations the event must reach, matching the keys of `destinations` in the audit config and the `destination` of observed sources (case-insensitive). Empty means every configured destination. |
| `properties` | no | `[]` | The event's properties, below. |

An active event is expected in code (`planned_not_in_code` when no scanned repo sends it, unless the config sets `planCoverage: partial` because the plan also covers apps outside the scanned repos) and in exported data (`planned_not_observed`). A deprecated event is reported when code still sends it or it still arrives (`deprecated_event_sent`).

### Properties

| Key | Required | Default | Meaning |
|---|---|---|---|
| `name` | yes | | Property name. Unique within the event. |
| `type` | no | unchecked | `string`, `number`, `boolean`, `object` or `array`. Leave it out to skip type checks. |
| `required` | no | `false` | Every call must send it. |
| `enum` | no | | Allowed values. Only for `string`, `number` and `boolean` properties, and each value must have the property's type. |
| `description` | no | | What the value means. |

Dates and timestamps are `string`: that is how they arrive in event data.

### Validation

The file is validated strictly, and every problem is reported at once with its line, the event and the field:

```text
tracking-plan.yaml is not a valid YAML tracking plan:
  tracking-plan.yaml:11: event "Signup Completed", property "plan": unknown key "requried" (allowed: name, type, required, enum, description)
  tracking-plan.yaml:24: event "Workflow Created", property "node_count": type: must be one of "string", "number", "boolean", "object", "array" (got "integer")
  tracking-plan.yaml:31: event "Workflow Created": name: duplicate event name "Workflow Created"
```

- **Unknown keys are errors.** A typo such as `requried: true` would otherwise silently make a property optional.
- Event names and property names must be unique (duplicate YAML keys are rejected too).
- Empty names, empty values (`description:` with nothing after it), wrong types and `enum` values that don't match `type` are errors.

YAML anchors and aliases work. The same structure written as JSON (`{"events": [...]}`) is also accepted as the `yaml` format, since JSON is valid YAML.

## Vendor exports

Vendor exports are read as they come, without editing. All of them are normalised the same way:

- **Types** map onto `string`, `number`, `boolean`, `object` and `array`: integers and floats are `number`, lists are `array`, dates are `string`. A nullable type such as `["string", "null"]` is `string`. `any`, real unions (`["string", "integer"]`) and unknown types are left unchecked rather than guessed.
- **`required`** is `false` unless the export says otherwise. A name in a JSON Schema `required` list that has no definition under `properties` is kept as a required property with an unchecked type.
- **Enums** are kept for scalar properties; `null` entries (nullable enums) are dropped. Values are converted to the property's type (`"1"` → `1` for a `number`); an enum with a value that doesn't fit the type is dropped rather than contradicting it.
- **Destination names** from the export are lower-cased (`Segment` → `segment`) to match config keys. Exports that don't say where an event goes give `[]` (all destinations).
- **Several entries with one name** (Avo event variants) are merged into one event that accepts what any of them sends: a property is required only if every entry requires it; its type and enum are kept only where the entries agree (enums are combined).

### Avo

Export with Avo's export API, `GET https://api.avo.app/workspaces/:workspaceId/branches/main/export/v1` (the default `payloadFormat=jsonSchema`), and save the response.

| Avo | Plan |
|---|---|
| `events[].name`, `description` | `name`, `description` |
| `events[].rules.properties.properties.properties` | `properties` |
| `events[].rules.properties.properties.required` | `required` |
| `events[].sources[].destinations[].id` → top-level `destinations[id].name` | `destinations` |
| Entries sharing a `name` (variants) | merged |

- Properties marked `isSystemProperty` are kept but never required: Avo attaches them to every event globally, not at the call site.
- `userProperties` and `groupProperties` belong to identify and group calls and are not event properties.
- Archived events aren't exported, so every event is `active`. Avo has no owner field in the export.
- The `snowplowSchemas` and `ndjson` payload formats are rejected with a hint to use the default.

### Segment Protocols

Fetch the rules with the Public API, `GET https://api.segmentapis.com/tracking-plans/{trackingPlanId}/rules` (for large plans, follow the pagination cursor and save every page's rules in one `{"rules": [...]}` list), and save the response `{"data": {"rules": [...]}}`. A plain `{"rules": [...]}` or a bare list of rules also works, as does a tracking plan from the retired Config API or Typewriter's `plan.json` (`{"rules": {"events": [...]}}`).

| Segment | Plan |
|---|---|
| `TRACK` rules' `key` | `name` |
| `jsonSchema.description` | `description` |
| `jsonSchema.properties.properties.properties` / `.required` | `properties` / `required` |
| `deprecatedAt` set | `status: deprecated` |

- Only `TRACK` rules become events; `IDENTIFY`, `GROUP`, `PAGE`, `SCREEN` and `COMMON` rules are skipped.
- When an event has several versions, the newest non-deprecated version is the plan.
- Protocols plans are per source, so `destinations` is `[]`.

### Amplitude Data

Export the tracking plan as CSV from **Data → Events** (download the event schema), or with `GET https://developer-api.amplitude.com/v1/projects/{project_id}/tracking-plan/export`. Columns follow Amplitude's [.CSV file schema reference](https://amplitude.com/docs/data/csv-import-export/file-schema), matched regardless of capitalisation and order; `Object Type`, `Object Name` and `Event Property Name` are required.

| Amplitude | Plan |
|---|---|
| Row with `Object Type` = `Event`: `Object Name`, `Object Description`, `Object Owner` | `name`, `description`, `owner` |
| `Event Activity` = `Inactive` | `status: deprecated` |
| Following rows: `Event Property Name`, `Property Description`, `Property Required` | property `name`, `description`, `required` |
| `Property Value Type` (`string`, `number`, `boolean`, `any`, `enum`, `const`) and `Property Is Array` | `type` (`any`, `enum` and `const` unchecked; arrays are `array`) |
| `Enum Values` (comma-separated), `Const Value` | `enum` |
| `Property Group Names` on an event row, and `Property Group` objects in the same file | the group's properties are added to the event |

- A property row belongs to the event (or property group) above it. Rows repeating the object name are read as more properties of the same object.
- Rows with `Action` = `Ignore` or `Remove` are left out; when such a row is an event or property group, its property rows go with it. In a downloaded file, `Ignore` marks events and properties that are unexpected (seen in the data but never planned), blocked or deleted; they are not part of the plan, so the audit reports them as unplanned when the code sends them.
- Values of `enum` and `const` properties are kept as strings (their type is unchecked). `Enum Values` on a `number` or `boolean` property are converted to that type; when one doesn't fit, the enum is dropped.

### Mixpanel Lexicon

Either format works:

- **CSV**: in Lexicon, click **Export** and choose *Events & Properties*; Mixpanel emails a link to the CSV. Each event row (`Entity Type` = `event`) is followed by its property rows (`Property Name`, `Property Type`, `Property Description`, `Property Required`). Rows for other entity types (user profiles) are skipped.
- **JSON**: the Lexicon Schemas API response, `GET https://mixpanel.com/api/app/projects/{projectId}/schemas` (`{"status": "ok", "results": [...]}`), or a schema upload body `{"entries": [...]}`. Only entries with `entityType` = `event` are read; properties and `required` come from `schemaJson`. This API only returns entities that have a schema; the CSV export includes everything in Lexicon.

| Mixpanel | Plan |
|---|---|
| Event dropped (`Event Dropped` / `metadata.com.mixpanel.dropped`) | `status: deprecated` |
| Property dropped | left out: Mixpanel discards it at ingestion |
| `contacts` and `teamContacts` (JSON only) | `owner` |
| `Property Type` `list`, `datetime` | `array`, `string` |

## Detection

Without an explicit format, `loadPlan` decides from the content, using the extension as a hint:

1. `.yaml` / `.yml` → `yaml`.
2. JSON content is recognised by shape: `results`/`entries` (or a bare list) of objects with `entityType` → `mixpanel-lexicon`; `data.rules`, `rules` (or a bare list) of objects with `jsonSchema`, or `rules.events` → `segment-protocols`; `events` together with Avo's top-level `sources`, `destinations`, `categories` or per-event `rules` → `avo`; any other `{"events": [...]}` → `yaml`.
3. A CSV header with `Entity Type` and `Entity Name` → `mixpanel-lexicon`; with `Object Type` or `Object Name` → `amplitude`.
4. Other text with a top-level `events:` key → `yaml`.

If none match, the error lists the supported formats; pass the format explicitly in that case.

## Files and encodings

Plans must be UTF-8. A byte-order mark (which spreadsheet apps add to CSV files) is ignored, and Windows (CRLF) line endings work in every format. UTF-16 (with or without a byte-order mark) and other encodings are rejected with a message asking to re-save as UTF-8, rather than read as garbled names. CSV fields may be quoted and contain commas, quotes and line breaks.

The plan must be a regular file: named pipes and devices are refused rather than read. `loadPlan` reads the path it is given and does no sandboxing of its own; a surface that takes the path from a user or a model (the MCP tools) resolves it through the workspace first.
