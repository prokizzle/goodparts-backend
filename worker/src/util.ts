/** Strip trailing "(ROLE)" suffixes the model sometimes appends to a part name. */
const ROLES = ["PROTECTOR", "EXILE", "FIREFIGHTER", "MANAGER", "SELF", "UNKNOWN"];

export function stripRoleSuffix(name: string): string {
  let cleaned = name;
  for (let i = 0; i < 10; i++) {
    const before = cleaned;
    for (const role of ROLES) {
      cleaned = cleaned.replace(new RegExp(`\\s*\\(${role}\\)\\s*`, "gi"), "");
    }
    if (cleaned === before) break;
  }
  return cleaned.trim();
}

/** Lowercase + non-alphanumeric → underscore. Returns "" for non-canonicalizable names. */
export function canonicalize(name: string): string {
  return stripRoleSuffix(name)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}
