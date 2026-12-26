export interface CancellationIdRules {
  parameter: string;
  noun: string;
  maximum: number;
}

export interface RejectedId {
  id: number;
  reason: string;
}

export function cancellationIdRejections(clientId: unknown, ids: unknown, rules: CancellationIdRules): RejectedId[] {
  const { parameter, noun, maximum } = rules;
  if (typeof clientId !== 'string' || clientId.trim() === '') {
    return [{ id: -1, reason: 'clientId must be a non-empty string' }];
  }
  if (!Array.isArray(ids) || ids.length === 0) {
    return [{ id: -1, reason: `${parameter} must be a non-empty array` }];
  }
  if (ids.length > maximum) {
    return [{
      id: -1,
      reason: `at most ${maximum} ${noun}s may be cancelled per request (got ${ids.length}); nothing was cancelled`,
    }];
  }

  const rejected: RejectedId[] = [];
  const seen = new Set<number>();
  for (const id of ids) {
    const rejection = idRejection(id, seen, noun);
    if (rejection) rejected.push(rejection);
  }
  return rejected;
}

function idRejection(id: unknown, seen: Set<number>, noun: string): RejectedId | null {
  if (typeof id !== 'number' || !Number.isInteger(id) || id <= 0) {
    return {
      id: typeof id === 'number' && Number.isFinite(id) ? id : -1,
      reason: `${noun} id ${JSON.stringify(id)} is not a positive integer`,
    };
  }
  if (seen.has(id)) return { id, reason: `duplicate ${noun} id in request` };
  seen.add(id);
  return null;
}
