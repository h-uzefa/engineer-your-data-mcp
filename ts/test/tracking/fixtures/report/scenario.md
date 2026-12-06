## Tracking audit

**3 errors, 17 warnings, 6 info** · 24 call sites (16 distinct events, 4 unresolved) · 9 planned events · 9 observed events

| Severity | Rule | Findings |
|---|---|--:|
| error | Required property missing (`property_missing`) | 1 |
| error | Property type or value differs from the plan (`property_type_mismatch`) | 2 |
| warning | Event not in the tracking plan (`unplanned_event`) | 9 |
| warning | Deprecated event still sent (`deprecated_event_sent`) | 1 |
| warning | Planned event never sent (`planned_not_in_code`) | 1 |
| warning | Property not in the tracking plan (`property_unplanned`) | 1 |
| warning | Planned event never arrived (`planned_not_observed`) | 2 |
| warning | Arriving event not sent by any call site (`observed_not_in_code`) | 1 |
| warning | Property arrives with mixed or unexpected types (`observed_property_type_drift`) | 2 |
| info | Event name breaks the naming convention (`naming_convention`) | 2 |
| info | Event names that look like the same event (`near_duplicate_names`) | 1 |
| info | Call sites send different properties (`inconsistent_properties`) | 1 |
| info | Event name could not be resolved (`unresolved_event_name`) | 2 |

### Errors (3)

**Required property missing** (`property_missing`, 1)

- `Signed Up` requires `method`, but 1 call site does not send it. **Fix:** Add `method` (string) to these calls. (`web/src/pages/invite/accept.tsx:30`)

**Property type or value differs from the plan** (`property_type_mismatch`, 2)

- `count` on `Invite Sent` is sent as string (1 call site), but the plan expects a number. **Fix:** Send `count` as a number. (`web/src/features/team/invite.ts:40`)
- `method` on `Signed Up` is sent with a value the plan does not allow: `"sso"` (1 call site). Allowed: `"email"`, `"google"` and `"github"`. **Fix:** Use one of the allowed values, or add the new value to the plan for `method`. (`web/src/pages/signup.tsx:48`)

### Warnings (17)

**Event not in the tracking plan** (`unplanned_event`, 9)

- `Billing Updated` is sent from 1 call site but is not in the tracking plan. **Fix:** Add `Billing Updated` to the tracking plan, or remove the calls if the event is not needed. (`api/src/services/billing.ts:17`)
- `Search Performed` is sent from 3 call sites but is not in the tracking plan. **Fix:** Add `Search Performed` to the tracking plan, or remove the calls if the event is not needed. (`web/src/features/search/bar.tsx:11`, `web/src/features/search/page.tsx:31`, `web/src/features/search/page.tsx:44`)
- `Sign Up Completed` is sent from 1 call site but is not in the tracking plan. **Fix:** Add `Sign Up Completed` to the tracking plan, or remove the calls if the event is not needed. (`web/src/pages/onboarding.tsx:18`)
- `Signup Completed` is sent from 1 call site but is not in the tracking plan. **Fix:** Add `Signup Completed` to the tracking plan, or remove the calls if the event is not needed. (`web/src/pages/signup.tsx:60`)
- `api_key_created` is sent from 1 call site but is not in the tracking plan. **Fix:** Add `api_key_created` to the tracking plan, or remove the calls if the event is not needed. (`api/src/services/keys.ts:12`)
- `export_finished` is sent from 1 call site but is not in the tracking plan. **Fix:** Add `export_finished` to the tracking plan, or remove the calls if the event is not needed. (`api/src/jobs/export.ts:41`)
- `settings_saved` is sent from 1 call site but is not in the tracking plan. **Fix:** Add `settings_saved` to the tracking plan, or remove the calls if the event is not needed. (`web/src/features/settings/form.tsx:33`)
- `webhook_failed` is sent from 1 call site but is not in the tracking plan. **Fix:** Add `webhook_failed` to the tracking plan, or remove the calls if the event is not needed. (`api/src/jobs/webhooks.ts:88`)
- `workspace_deleted` is sent from 1 call site but is not in the tracking plan. **Fix:** Add `workspace_deleted` to the tracking plan, or remove the calls if the event is not needed. (`api/src/services/workspace.ts:64`)

**Deprecated event still sent** (`deprecated_event_sent`, 1)

- `Legacy Export Clicked` is deprecated in the tracking plan but still sent from 1 call site. **Fix:** Remove these calls, or mark `Legacy Export Clicked` active in the plan if it is still needed. (`web/src/features/export/menu.tsx:77`)

**Planned event never sent** (`planned_not_in_code`, 1)

- `Report Downloaded` is in the tracking plan but no audited call site sends it. 3 call sites with unresolved event names may send it. **Fix:** Instrument `Report Downloaded`, or mark it deprecated in the plan if it is no longer needed.

**Property not in the tracking plan** (`property_unplanned`, 1)

- `Project Created` is sent with `projectName` from 1 call site, but the plan does not define it for this event. **Fix:** Add `projectName` to the plan for `Project Created`, or stop sending it. (`web/src/features/projects/create.ts:22`)

**Planned event never arrived** (`planned_not_observed`, 2)

- `Checkout Started` is planned for `mixpanel` but did not arrive in its exported data (2026-11-01 to 2026-11-30). It is sent from 1 call site. **Fix:** Check that the event reaches `mixpanel` (destination filters, consent, ad blockers), or remove `mixpanel` from its planned destinations. (`web/src/features/billing/checkout.ts:15`)
- `Report Downloaded` is planned for `mixpanel` but did not arrive in its exported data (2026-11-01 to 2026-11-30). No audited call site sends it either. **Fix:** Instrument `Report Downloaded` first, or mark it deprecated in the plan.

**Arriving event not sent by any call site** (`observed_not_in_code`, 1)

- `Old Onboarding Step` arrived at `mixpanel` (30 events, last seen 2026-11-30) but no audited call site sends it. 3 call sites with unresolved event names may send it. **Fix:** Add the repo that sends it to the audit, or stop sending it if it is obsolete.

**Property arrives with mixed or unexpected types** (`observed_property_type_drift`, 2)

- `project_id` is required on `Project Created` but is missing or null in 20% of its events at `mixpanel` (100 of 500). **Fix:** Send `project_id` with a value from every call site of `Project Created`; the plan marks it as required. (`web/src/features/projects/create.ts:22`)
- `plan` on `Signed Up` arrives at `mixpanel` as string in 1,040 events (96.3%) and number in 40 events (3.7%); the plan says string. **Fix:** Send `plan` as a string from every client, or change its type in the plan. (`web/src/pages/invite/accept.tsx:30`, `web/src/pages/signup.tsx:12`)

<details><summary><b>Info (6)</b></summary>

**Event name breaks the naming convention** (`naming_convention`, 2)

- `Billing Updated` does not follow snake_case, the style of 5 of 6 event names in `api`. **Fix:** Use `billing_updated` for new events; to rename an existing event, add an alias or a rename in the destination so its history is kept. (`api/src/services/billing.ts:17`)
- `settings_saved` does not follow Title Case, the style of 8 of 9 event names in `web`. **Fix:** Use `Settings Saved` for new events; to rename an existing event, add an alias or a rename in the destination so its history is kept. (`web/src/features/settings/form.tsx:33`)

**Event names that look like the same event** (`near_duplicate_names`, 1)

- `Sign Up Completed` (1 call site) and `Signup Completed` (1 call site) differ only in case, spacing or punctuation, so one event is likely tracked under 2 names. **Fix:** Use `Sign Up Completed` everywhere and rename `Signup Completed`, unless they really are different events; add an alias or a rename in the destination so the history of the old names is kept. (`web/src/pages/signup.tsx:60`)

**Call sites send different properties** (`inconsistent_properties`, 1)

- `Search Performed` is sent with 2 different property sets across 3 call sites: `query` and `results` (2 call sites); `query` (1 call site). **Fix:** Send the same properties from every call site (`results` differs), or use separate events if the calls mean different things. (`web/src/features/search/page.tsx:44`)

**Event name could not be resolved** (`unresolved_event_name`, 2)

- `EVENTS.TOUR_DONE` passed to `analytics.track` did not resolve to a string at 1 call site, so it is not checked. **Fix:** Define `EVENTS.TOUR_DONE` with a string value in an audited repo. If it comes from an installed package, list the package under `resolvePackages` in the audit config; if it comes from another repo, add that repo to the audit. (`web/src/features/tour/tour.ts:5`)
- The event name `eventName` passed to `trackEvent` could not be resolved at 2 call sites, so they are not checked. **Fix:** Pass a string literal, or a constant defined with a string value in an audited repo. (`web/src/lib/track.ts:14`, `web/src/lib/track.ts:21`)

</details>

<sub>Generated 2026-12-01T12:00:00Z by engineer-your-data.</sub>