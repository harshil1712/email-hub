export interface Executor {
  execute(code: string, providersOrFns: unknown, options?: unknown): Promise<{
    result: unknown;
    error?: string;
    logs?: string[];
  }>;
}

export class DynamicWorkerExecutor {
  constructor(_options: unknown) {}
  async execute(): Promise<{ result: unknown; error: string }> {
    return { result: null, error: "DynamicWorkerExecutor is unavailable in Node tests" };
  }
}

export function truncateResult(value: unknown): unknown {
  return value;
}
