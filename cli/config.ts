/**
 * CLI configuration. Reads the Worker origin and bearer token from environment
 * variables (or `--base-url` / `--token` flags). The token is used only for
 * `Authorization` headers and is never printed except in the one-time create
 * response.
 */

export interface CliConfig {
  baseUrl: string;
  token: string | undefined;
}

export function resolveConfig(flags: Record<string, string | undefined>): CliConfig {
  const baseUrl = flags["--base-url"] ?? process.env.EMAIL_HUB_BASE_URL ?? "";
  const token = flags["--token"] ?? process.env.EMAIL_HUB_TOKEN;
  if (!baseUrl) {
    throw new Error(
      "EMAIL_HUB_BASE_URL is required (set it in the environment or pass --base-url)",
    );
  }
  return { baseUrl, token };
}