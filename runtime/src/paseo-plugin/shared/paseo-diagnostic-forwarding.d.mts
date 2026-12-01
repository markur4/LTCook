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
  instructionBudget(message: unknown, threadId?: unknown): void;
  sourceDelivery(): void;
  copilotMissing(provider: string, error: unknown, requested: boolean, workspaceId?: unknown): void;
  copilotLaunched(provider: string, workspaceId?: unknown): void;
};
