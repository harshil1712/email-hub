import { EmailHubClient } from "../src/lib/client";

/**
 * Interactive TTY confirmation for outbound sends. Reads a single line from
 * stdin and returns true only on an exact `y` (or `yes`), case-insensitively.
 * Any other input aborts the send. There is deliberately no `--yes`/
 * non-interactive bypass: sending always requires a human at the terminal.
 *
 * `readInput` and `write` are injectable for tests (defaults read stdin and
 * write stdout respectively).
 */
export async function promptApproval(
  client: EmailHubClient,
  threadId: string,
  readInput: () => Promise<string> = readStdinLine,
  write: (text: string) => void = (text) => process.stdout.write(text),
): Promise<boolean> {
  const thread = await client.getThread(threadId);
  const latest = thread.messages[thread.messages.length - 1];
  write("\n");
  write("Approval required to send the following reply:\n");
  write("------------------------------------------------\n");
  write(`Thread     : ${thread.subject}\n`);
  write(`Mailbox    : ${thread.mailboxAddress} (${thread.mailboxName})\n`);
  write(`From       : ${thread.mailboxAddress}\n`);
  write(`To         : ${thread.participantAddress}${thread.participantName ? ` (${thread.participantName})` : ""}\n`);
  write(`Content rev: ${thread.contentRevision}\n`);
  write(`Latest msg : ${latest?.id ?? "none"}\n`);
  write("------------------------------------------------\n");
  write("Approve and send? (y/N) ");
  const line = (await readInput()).trim().toLowerCase();
  return line === "y" || line === "yes";
}

function readStdinLine(): Promise<string> {
  return new Promise((resolve) => {
    process.stdin.once("data", (chunk) => {
      resolve(String(chunk));
    });
  });
}