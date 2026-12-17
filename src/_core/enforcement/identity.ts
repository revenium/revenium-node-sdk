export function normalizeIdentityKey(value: string): string {
  return value.trim().toLowerCase();
}

// Callers reach this through untyped metadata, so a value that is not a
// string has to fall through rather than reach a string method and throw.
export function readableText(value: string | undefined): string | null {
  return typeof value === "string" && value.trim() !== "" ? value : null;
}
