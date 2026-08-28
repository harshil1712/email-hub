import { z } from "zod";

export function createCodeTool(options: {
  tools: Record<string, { execute?: (args: unknown, options: unknown) => Promise<unknown> }>;
  executor: {
    execute(code: string, providers: unknown): Promise<{ result: unknown; error?: string; logs?: string[] }>;
  };
  description?: string;
}) {
  const fns = Object.fromEntries(Object.entries(options.tools).map(([name, definition]) => [
    name,
    (args: unknown) => definition.execute?.(args, { toolCallId: "test", messages: [], context: {} }),
  ]));
  const types = Object.keys(options.tools).join("\n");
  return {
    description: options.description?.replace("{{types}}", types),
    inputSchema: z.object({ code: z.string() }),
    async execute({ code }: { code: string }) {
      const output = await options.executor.execute(code, [{ name: "codemode", fns }]);
      if (output.error) throw new Error(output.error);
      return output.logs ? { result: output.result, logs: output.logs } : { result: output.result };
    },
  };
}
