import { ConnectError } from "./errors.js";
import {
  KIWI_TOKEN_PERMISSIONS,
  permissionsSchema,
  type PermissionLevel,
  type PermissionName,
  type Permissions,
} from "./types.js";

const RANK: Readonly<Record<PermissionLevel, number>> = Object.freeze({ read: 1, write: 2 });

function isPermissionName(name: string): name is PermissionName {
  return Object.hasOwn(KIWI_TOKEN_PERMISSIONS, name);
}

/**
 * The permissions a token is minted with: the App's own set when none are asked for,
 * otherwise exactly what was asked, refused if any exceeds the App's set.
 */
export function narrowPermissions(requested: Permissions | undefined): Permissions {
  if (requested === undefined) return { ...KIWI_TOKEN_PERMISSIONS };
  const out: Partial<Record<PermissionName, PermissionLevel>> = {};
  for (const [name, level] of Object.entries(requested)) {
    if (level === undefined) continue;
    if (!isPermissionName(name) || RANK[level] > RANK[KIWI_TOKEN_PERMISSIONS[name]]) {
      throw new ConnectError(
        "forbidden",
        `the permission ${name}:${level} is not a token permission of the App`,
      );
    }
    out[name] = level;
  }
  if (Object.keys(out).length === 0) {
    throw new ConnectError("invalid_request", "a token needs at least one permission");
  }
  return permissionsSchema.parse(out);
}
