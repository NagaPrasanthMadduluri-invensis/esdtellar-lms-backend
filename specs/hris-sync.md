# Spec: HR sync from the HRIS Hub

> Status: **BUILT** (2026-12-02), not committed or deployed. Ledger: BACKEND_STRUCTURE §10.75.
> Migration: `0092_hris_connections.sql`. Builds on `departments-and-locations.md` (0079, 0080).

## Decisions (owner, 2026-12-02)

| # | Decision |
|---|---|
| Q1/Q15 | One HRIS Hub (address in server config). Each organization has its own Hub key and company, entered only by the Platform admin, stored encrypted. |
| Q2 | First run into a new test organization. |
| Q3 | Manual "Sync now" with a preview; nothing written until confirmed. Nightly later. |
| Q4 | Match by `hub_id`; a person without one is linked once by work email. |
| Q5 | Copy first/last name, work email, department, location, job title (Job role), employee number (Employee ID), manager. |
| Q6/Q10/Q11 | An Admin's change is never overwritten by HR, per field. The edit dialog shows it, with "Use HR value again". |
| Q7/Q12 | The sync never changes whether a person is active. HR leavers are listed as "Left in HR, still active here". |
| Q13 | PENDING (not started) is skipped until active in HR. LEAVE is synced like ACTIVE. |
| Q8 | New people up to the seat limit; the rest are listed. |
| Q9/Q14 | Welcome emails to newly created accounts only. |

## API

| Method | Path | Auth |
|---|---|---|
| GET | `/api/platform/organizations/:id/hris` | platform admin |
| PUT | `/api/platform/organizations/:id/hris` `{ hub_company_id, api_key? }` | platform admin (Hub must accept; 422 with the Hub's reason) |
| DELETE | `/api/platform/organizations/:id/hris` | platform admin |
| POST | `/api/platform/organizations/:id/hris/preview` | platform admin (writes nothing) |
| POST | `/api/platform/organizations/:id/hris/sync` | platform admin |
| DELETE | `/api/admin/users/:userId/hris-locks/:field` | `edit_employees` |

`:id` is the organization's public UUID or its integer id.

## Hub side (what the key needs)

In the Hub, Products & API keys: the key must be allowed the company, the Employees,
Departments and Locations data, and at least "basic" personal data (work email and names).

## Tests

- Unit: `server/src/modules/hris/hris-plan.spec.ts`.
- API e2e: `server/test/hris.e2e-spec.ts` (fake Hub in the spec).
