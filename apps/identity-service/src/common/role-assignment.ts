/**
 * Which roles a user may assign when creating another user.
 *
 * Without this, any caller allowed to run CreateUser (e.g. MANAGER) could
 * create an ADMIN and escalate their own privileges.
 */
export const ASSIGNABLE_ROLES = ['ADMIN', 'MANAGER', 'ACCOUNTANT', 'STAFF'] as const;
export type AssignableRole = (typeof ASSIGNABLE_ROLES)[number];

const ROLES_GRANTABLE_BY: Record<string, readonly AssignableRole[]> = {
  ADMIN: ASSIGNABLE_ROLES,
  MANAGER: ['ACCOUNTANT', 'STAFF'],
};

export function isAssignableRole(role: unknown): role is AssignableRole {
  return typeof role === 'string' && (ASSIGNABLE_ROLES as readonly string[]).includes(role);
}

/** Any other actor role (e.g. STAFF granted CreateUser by a template) may only create STAFF. */
export function canAssignRole(actorRole: string | null | undefined, targetRole: AssignableRole): boolean {
  const grantable = ROLES_GRANTABLE_BY[actorRole ?? ''] ?? ['STAFF'];
  return grantable.includes(targetRole);
}
