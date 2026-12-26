export const LATE_CANCEL_WINDOW_ENV = 'MINDBODY_LATE_CANCEL_WINDOW_HOURS';
export const LATE_CANCEL_RULES_ENV = 'MINDBODY_LATE_CANCEL_WINDOW_RULES';

export const LATE_CANCEL_WINDOW_UNKNOWN =
  `late cancel refused: the site's late-cancel window is unknown. Set ${LATE_CANCEL_WINDOW_ENV} ` +
  'to the number of hours before the start within which a cancellation counts as late, or cancel without lateCancel';

const RULE_ID_KEYS = ['serviceId', 'programId', 'sessionTypeId'] as const;
type RuleIdKey = (typeof RULE_ID_KEYS)[number];

export type LateCancelContext = Partial<Record<RuleIdKey, number>>;

export interface LateCancelRule extends LateCancelContext {
  hours: number;
}

export interface LateCancelConfig {
  rules: LateCancelRule[];
  defaultHours?: number;
}

export interface LateCancelWindow {
  hours: number;
  source: string;
}

function defaultWindowHours(env: NodeJS.ProcessEnv): { hours?: number } | { error: string } {
  const raw = env[LATE_CANCEL_WINDOW_ENV]?.trim();
  if (!raw) return {};
  const hours = Number(raw);
  if (Number.isFinite(hours) && hours > 0) return { hours };
  return {
    error:
      `late cancel refused: ${LATE_CANCEL_WINDOW_ENV} is invalid: ${JSON.stringify(raw)} is not a positive number of hours; ` +
      'fix it, or pass lateCancel: false',
  };
}

function invalid(detail: string): { error: string } {
  return { error: `late cancel refused: ${LATE_CANCEL_RULES_ENV} is invalid: ${detail}; fix it, or cancel without lateCancel` };
}

function describeEntry(entry: unknown): string {
  const text = JSON.stringify(entry) ?? String(entry);
  return text.length > 120 ? `${text.slice(0, 117)}...` : text;
}

function unknownRuleKey(record: Record<string, unknown>): string | undefined {
  return Object.keys(record).find((key) => key !== 'hours' && !(RULE_ID_KEYS as readonly string[]).includes(key));
}

function parseRulesJson(raw: string): { value: unknown } | { error: string } {
  try {
    return { value: JSON.parse(raw) };
  } catch (error: unknown) {
    return invalid(`not valid JSON (${error instanceof Error ? error.message : String(error)})`);
  }
}

function parseRuleIds(record: Record<string, unknown>, at: string): { ruleIds: LateCancelContext } | { error: string } {
  const ruleIds: LateCancelContext = {};
  for (const key of RULE_ID_KEYS) {
    if (!(key in record)) continue;
    const id = record[key];
    if (typeof id !== 'number' || !Number.isInteger(id) || id <= 0) {
      return invalid(`${at} needs "${key}" as a positive integer`);
    }
    ruleIds[key] = id;
  }
  if (!RULE_ID_KEYS.some((key) => ruleIds[key] !== undefined)) {
    return invalid(
      `${at} names no ${RULE_ID_KEYS.join(', ')}; a rule with no id would match everything, use ${LATE_CANCEL_WINDOW_ENV} instead`
    );
  }
  return { ruleIds };
}

function parseRule(entry: unknown, i: number): { rule: LateCancelRule } | { error: string } {
  const at = `rule ${i} ${describeEntry(entry)}`;
  if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return invalid(`${at} is not an object`);
  const record = entry as Record<string, unknown>;
  const unknownKey = unknownRuleKey(record);
  if (unknownKey) {
    return invalid(`${at} has unknown key "${unknownKey}" (allowed: ${RULE_ID_KEYS.join(', ')}, hours)`);
  }
  const hours = record.hours;
  if (typeof hours !== 'number' || !Number.isFinite(hours) || hours <= 0) {
    return invalid(`${at} needs "hours" as a positive number`);
  }
  const ids = parseRuleIds(record, at);
  if ('error' in ids) return ids;
  return { rule: { hours, ...ids.ruleIds } };
}

export function lateCancelConfig(env: NodeJS.ProcessEnv = process.env): { config: LateCancelConfig } | { error: string } {
  const defaultWindow = defaultWindowHours(env);
  if ('error' in defaultWindow) return defaultWindow;
  const defaultHours = defaultWindow.hours;
  const raw = env[LATE_CANCEL_RULES_ENV]?.trim();
  if (!raw) return { config: { rules: [], defaultHours } };

  const parsed = parseRulesJson(raw);
  if ('error' in parsed) return parsed;
  if (!Array.isArray(parsed.value)) return invalid('it must be a JSON array of rules');

  const rules: LateCancelRule[] = [];
  for (const [i, entry] of parsed.value.entries()) {
    const rule = parseRule(entry, i);
    if ('error' in rule) return rule;
    rules.push(rule.rule);
  }
  return { config: { rules, defaultHours } };
}

export function lateCancelConfigRefusal(loaded: { config: LateCancelConfig } | { error: string }): string | null {
  if ('error' in loaded) return loaded.error;
  const { rules, defaultHours } = loaded.config;
  return rules.length === 0 && defaultHours === undefined ? LATE_CANCEL_WINDOW_UNKNOWN : null;
}

function idsOf(source: LateCancelContext): string {
  return RULE_ID_KEYS.filter((key) => source[key] !== undefined).map((key) => `${key} ${source[key]}`).join(', ');
}

export function resolveLateCancelWindow(
  context: LateCancelContext,
  config: LateCancelConfig
): { window: LateCancelWindow } | { refusal: string; unmatched?: true } {
  for (const [i, rule] of config.rules.entries()) {
    const keys = RULE_ID_KEYS.filter((key) => rule[key] !== undefined);
    if (keys.some((key) => context[key] !== undefined && context[key] !== rule[key])) continue;
    const unknown = keys.find((key) => context[key] === undefined);
    if (unknown) {
      return {
        refusal:
          `late cancel refused: cannot tell whether ${LATE_CANCEL_RULES_ENV}[${i}] (${idsOf(rule)}) applies, ` +
          `because the booking's ${unknown} is not known; pass lateCancel: false to cancel normally`,
      };
    }
    return { window: { hours: rule.hours, source: `${LATE_CANCEL_RULES_ENV}[${i}] (${idsOf(rule)})` } };
  }
  if (config.defaultHours !== undefined) return { window: { hours: config.defaultHours, source: LATE_CANCEL_WINDOW_ENV } };
  const ids = idsOf(context);
  return {
    unmatched: true,
    refusal:
      `late cancel refused: the booking${ids ? ` (${ids})` : ''} matches no rule in ${LATE_CANCEL_RULES_ENV} ` +
      `and ${LATE_CANCEL_WINDOW_ENV} is unset; add a rule or a default, or cancel without lateCancel`,
  };
}

export function lateCancelWindowRefusal(
  startMs: number,
  nowMs: number,
  windowHours: number,
  source: string = LATE_CANCEL_WINDOW_ENV
): string | null {
  if (startMs - nowMs <= windowHours * 3_600_000) return null;
  if (source === LATE_CANCEL_WINDOW_ENV) {
    return `late cancel refused: it starts more than ${windowHours} hour(s) from now, outside the site's late-cancel window; cancel without lateCancel`;
  }
  return `late cancel refused: it starts more than ${windowHours} hour(s) from now, outside the late-cancel window of ${source}; cancel without lateCancel`;
}

export function lateCancelRefusalFor(
  context: LateCancelContext,
  config: LateCancelConfig,
  startMs: number,
  nowMs: number
): string | null {
  const resolved = resolveLateCancelWindow(context, config);
  if ('refusal' in resolved) return resolved.refusal;
  return lateCancelWindowRefusal(startMs, nowMs, resolved.window.hours, resolved.window.source);
}

export function rulesNeed(config: LateCancelConfig, key: RuleIdKey): boolean {
  return config.rules.some((rule) => rule[key] !== undefined);
}

export function positiveIdOrUndefined(value: unknown): number | undefined {
  const id = Number(value);
  return value !== null && value !== undefined && value !== '' && Number.isInteger(id) && id > 0 ? id : undefined;
}

export function classLateCancelContext(cls: any, visit?: any): LateCancelContext {
  return {
    serviceId: positiveIdOrUndefined(visit?.ProductId),
    programId: positiveIdOrUndefined(cls?.ClassDescription?.Program?.Id),
    sessionTypeId: positiveIdOrUndefined(cls?.ClassDescription?.SessionType?.Id),
  };
}
