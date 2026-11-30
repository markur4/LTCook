export const paseoDiagnosticRequestId: RegExp;
export function createPaseoDiagnosticForwarder(
  endpoint: string | undefined,
  token: string | undefined,
): (observation: object) => void;
export function createPaseoDaemonDiagnosticReporter(
  endpoint: string | undefined,
  token: string | undefined,
): {
  slowHandler(operation: string, durationMs: number, requestId?: string): void;
  sourceDelivery(): void;
  copilotMissing(provider: string, error: unknown, requested: boolean): void;
};
