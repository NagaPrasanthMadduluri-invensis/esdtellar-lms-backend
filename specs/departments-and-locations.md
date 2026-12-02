# Spec: Departments and Locations by id

> Status: **BUILT** (2026-12-01), not deployed. Ledger: BACKEND_STRUCTURE §10.71.
> Migrations: `0079_department_and_location_ids.sql`, `0080_user_hris_ids.sql`.

## 0. Decisions (owner, 2026-12-01)

| # | Decision |
|---|---|
| D1 | Departments become real records with an id, not free text. |
| D2 | People are linked to their Department and Location by id. |
| D3 | Department values are plain names (Sales, Technology ...). No type list (DIVISION, TEAM ...), no hierarchy. |
| D4 | Only these two. No HR sync and no other HRIS field. The ids exist so a later HRIS integration matches by id. |

## 1. Data model

- **`organization_departments`** (new): `id`, `public_id`, `organization_id`,
  `name`, `hub_id`, `remote_id`, `is_active`, `created_at`. Unique
  `(organization_id, lower(name))`, `(organization_id, id)`, and
  `(organization_id, hub_id)` where set.
- **`organization_locations`** (existing, 0031): gains `public_id`, `hub_id`,
  `remote_id`, and unique `(organization_id, id)`.
- **`users`**: gains `department_id` and `location_id`, composite FKs to
  `(organization_id, id)` of the two lists. `department` / `location` (names)
  stay as copies, written in the same statement as the id.
- **`users`** also gains `hub_id` and `remote_id` (0080): nullable, filled only
  for people synced from an HRMS; `hub_id` unique per organization when set.
- `hub_id` = the HRIS Hub's `id`, `remote_id` = the HR system's id. Reserved;
  nothing writes them yet.
- **Backfill:** every non-platform org gets the ten defaults (Sales, HR,
  Technology, Finance, Marketing, Operations, Legal, Customer Support,
  Product, Design); every department name already on a person is added
  (case-only variants merged into one); every person is linked by id.

## 2. Behaviour

- Departments are a third **Workforce list**, curated by the Platform admin in
  Tenant Directory > Edit, beside Locations and Job levels. Admins pick from it.
- Rename keeps the id; the name copy on every member is rewritten in the same
  transaction. Removing one deactivates it; people in it keep it.
- Add/Edit User, Bulk import (per row) and platform-created users all refuse a
  department that is not an active entry, exactly as Location already did.
- New tenants are seeded with the ten defaults.
- Nothing that reads the name (reports, leaderboard, assign-by-department,
  session audiences, AI insights) changed.

## 3. API

| Method | Path | Auth | Change |
|---|---|---|---|
| GET | `/api/admin/organization/options` | existing | adds `departments: [{ id, name, is_active }]` |
| GET | `/api/platform/organizations/:id/options` | platform admin | same addition |
| PUT | `/api/platform/organizations/:id/options/departments` | platform admin | **new**. `{ departments: [{ id?, name }] }`, whole set. 409 duplicate / rename onto another entry; 422 another org's id |
| POST/PUT | `/api/admin/users`, bulk, platform users | existing | `department` validated against the list (422 / failed row) and stored with its id |
| GET | `/api/admin/users/template` | existing | Valid Values sheet gains a Departments column |

## 4. Tests

- Unit: `server/src/modules/org-options/org-options.service.spec.ts`.
- API e2e: `server/test/users-seats.e2e-spec.ts` (Departments case, incl. cross-org id).
- Journey: `client/e2e/departments-admin.spec.mjs`.
