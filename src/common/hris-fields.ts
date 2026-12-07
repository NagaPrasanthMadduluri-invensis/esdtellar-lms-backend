/**
 * The HR fields a HRIS Hub sync writes on a person, and the names an Admin's
 * edit locks (users.hris_locked_fields, 0092). Shared by the sync (modules/hris)
 * and the Admin edit (modules/users), so it lives here rather than in either.
 */
export const HRIS_FIELDS = [
  'first_name',
  'last_name',
  'email',
  'department',
  'location',
  'job_role',
  'employee_id',
  'manager',
] as const;
export type HrisField = (typeof HRIS_FIELDS)[number];
