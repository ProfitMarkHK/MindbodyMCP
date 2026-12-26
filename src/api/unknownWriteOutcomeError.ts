export class UnknownWriteOutcomeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnknownWriteOutcomeError';
  }
}
