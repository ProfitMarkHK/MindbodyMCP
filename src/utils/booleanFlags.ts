export function nonBooleanFlagRefusal(flags: Record<string, unknown>): string | undefined {
  const invalid = Object.entries(flags).filter(([, value]) => value !== undefined && typeof value !== 'boolean');
  return invalid.length > 0
    ? invalid.map(([name, value]) => `${name} ${JSON.stringify(value)} is not a boolean`).join('; ')
    : undefined;
}
