import { EmailHubClient } from "../src/lib/client";
import { resolveConfig } from "./config";
import {
  createToken,
  draft,
  exportBackup,
  listMailboxes,
  listProductDomains,
  listThreads,
  listTokens,
  markRead,
  revokeToken,
  search,
  sendCommand,
  showThread,
} from "./commands";

/**
 * Internal Email Hub CLI. Not published. Reuses the shared typed
 * `EmailHubClient` (and therefore the Hono API) for all operations; it never
 * re-implements email logic. `send` requires an interactive TTY `y`.
 *
 * Usage: npm run cli -- <command> [args...]
 */

interface Parsed {
  command: string;
  args: string[];
  flags: Record<string, string | undefined>;
}

export function parseArgs(argv: string[]): Parsed {
  const args: string[] = [];
  const flags: Record<string, string | undefined> = {};
  let command: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      const key = eq >= 0 ? arg.slice(0, eq) : arg;
      const value = eq >= 0 ? arg.slice(eq + 1) : argv[++i];
      flags[key] = value;
    } else if (command === undefined) {
      command = arg;
    } else {
      args.push(arg);
    }
  }
  return { command: command ?? "", args, flags };
}

function usage(): string {
  return `Usage: npm run cli -- <command> [args...] [flags...]

Commands:
  product-domains list
  mailboxes list [--product-domain <id>] [--mailbox <id>]
  threads list [--mailbox <id>] [--product-domain <id>] [--limit <n>]
  threads show <threadId>
  backup --output <path.ndjson>
  search --q <query> [--mailbox <id>] [--product-domain <id>] [--limit <n>]
  mark-read <threadId>
  mark-unread <threadId>
  draft <threadId> --based-on <contentRevision>
  send <threadId> --body <text> --based-on <contentRevision>
  tokens list
  tokens create --name <name> --scopes <scope[,scope...]> [--product-domain <id>] [--mailbox <id>] [--expires-at <epochSeconds>]
  tokens revoke <id>

Global flags:
  --base-url <url>   (or EMAIL_HUB_BASE_URL)
  --token <eh_...>   (or EMAIL_HUB_TOKEN)

Scopes: threads:read, threads:write, draft:create, send:approve, config:manage, tokens:manage, audit:read
`;
}

async function main(argv: string[]): Promise<void> {
  const { command, args, flags } = parseArgs(argv);
  const config = resolveConfig(flags);
  const client = new EmailHubClient({ baseUrl: config.baseUrl, token: config.token });

  switch (command) {
    case "product-domains": {
      const sub = args[0];
      if (sub === "list") return listProductDomains(client);
      break;
    }
    case "mailboxes": {
      const sub = args[0];
      if (sub === "list") return listMailboxes(client, flags);
      break;
    }
    case "threads": {
      const sub = args[0];
      if (sub === "list") return listThreads(client, flags);
      if (sub === "show") {
        const id = args[1];
        if (id) return showThread(client, id);
      }
      break;
    }
    case "backup": {
      const output = flags["--output"];
      if (!output) throw new Error("backup requires --output <path.ndjson>");
      return exportBackup(client, output);
    }
    case "search":
      return search(client, flags);
    case "mark-read": {
      const id = args[0];
      if (id) return markRead(client, id, true);
      break;
    }
    case "mark-unread": {
      const id = args[0];
      if (id) return markRead(client, id, false);
      break;
    }
    case "draft": {
      const id = args[0];
      const basedOn = Number(flags["--based-on"]);
      if (id && Number.isFinite(basedOn)) return draft(client, id, basedOn);
      throw new Error("draft requires <threadId> and --based-on <contentRevision>");
    }
    case "send": {
      const id = args[0];
      const body = flags["--body"];
      const basedOn = Number(flags["--based-on"]);
      if (id && body && Number.isFinite(basedOn)) {
        return sendCommand(client, {
          threadId: id,
          body,
          basedOn,
        });
      }
      throw new Error("send requires <threadId>, --body <text>, and --based-on <contentRevision>");
    }
    case "tokens": {
      const sub = args[0];
      if (sub === "list") return listTokens(client);
      if (sub === "create") return createToken(client, flags);
      if (sub === "revoke") {
        const id = args[1];
        if (id) return revokeToken(client, id);
      }
      break;
    }
    default:
      break;
  }
  process.stderr.write(usage());
  throw new Error(`Unknown or incomplete command: ${command || "(none)"}`);
}

// Error handling with concise operator-facing output. Never prints secrets.
async function run(): Promise<void> {
  try {
    await main(process.argv.slice(2));
  } catch (error) {
    if (error instanceof Error) {
      process.stderr.write(`Error: ${error.message}\n`);
    } else {
      process.stderr.write(`Error: ${String(error)}\n`);
    }
    process.exitCode = 1;
  }
}

void run();