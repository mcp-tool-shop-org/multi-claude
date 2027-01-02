import {
  CORE_ROLE_DEFINITIONS,
  resolveRoleDefinition,
} from '../types/roles.js';

/** Role-based tool permissions — makes role separation real in execution */

export type RoleToolProfile = {
  role: string;
  tools: string[];
  description: string;
};

export const ROLE_TOOL_PROFILES: Record<string, RoleToolProfile> = Object.fromEntries(
  Object.entries(CORE_ROLE_DEFINITIONS).map(([role, def]) => [
    role,
    {
      role: def.role,
      tools: [...def.tools],
      description: def.description,
    },
  ]),
);

export function getToolProfile(role: string): string[] {
  const def = resolveRoleDefinition(role);
  if (!def) {
    throw new Error(
      `Unknown worker role '${role}'. Allowed core roles: ${Object.keys(ROLE_TOOL_PROFILES).join(', ')} (or a registered Role-OS specialist role)`,
    );
  }
  return [...def.tools];
}
