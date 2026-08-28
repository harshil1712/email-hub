#!/usr/bin/env node
import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";

const path = process.argv[2];
if (!path) throw new Error("Usage: node scripts/verify-backup.mjs <backup.ndjson>");

let manifest = false;
let domains = false;
let mailboxes = false;
let lineNumber = 0;
const attempts = new Map();
const completedThreads = new Set();

for await (const line of createInterface({ input: createReadStream(path), crlfDelay: Infinity })) {
  lineNumber += 1;
  if (!line.trim()) continue;
  let record;
  try {
    record = JSON.parse(line);
  } catch {
    throw new Error(`Invalid JSON on line ${lineNumber}`);
  }
  if (record.type === "manifest") {
    if (record.format !== "email-hub-export-v1") throw new Error("Unsupported backup format");
    manifest = true;
  } else if (record.type === "product-domains") {
    domains = Array.isArray(record.items);
  } else if (record.type === "mailboxes") {
    mailboxes = Array.isArray(record.items);
  } else if (record.type === "thread-begin") {
    attempts.set(record.attemptId, {
      threadId: record.threadId,
      revision: null,
      sequences: new Set(),
      pages: 0,
      deliveries: false,
    });
  } else if (record.type === "thread-page") {
    const attempt = attempts.get(record.attemptId);
    if (!attempt || attempt.threadId !== record.threadId) {
      throw new Error(`Orphaned thread page on line ${lineNumber}`);
    }
    if (!record.page || !Array.isArray(record.page.messages)) {
      throw new Error(`Malformed thread page on line ${lineNumber}`);
    }
    attempt.revision ??= record.page.contentRevision;
    if (attempt.revision !== record.page.contentRevision) {
      throw new Error(`Mixed content revisions for thread ${record.threadId}`);
    }
    for (const message of record.page.messages) {
      if (!Number.isInteger(message.threadSeq) || attempt.sequences.has(message.threadSeq)) {
        throw new Error(`Duplicate or invalid message sequence for thread ${record.threadId}`);
      }
      attempt.sequences.add(message.threadSeq);
    }
    attempt.pages += 1;
  } else if (record.type === "thread-deliveries") {
    const attempt = attempts.get(record.attemptId);
    if (!attempt || attempt.threadId !== record.threadId) {
      throw new Error(`Orphaned thread metadata on line ${lineNumber}`);
    }
    attempt.deliveries = record.value !== null && typeof record.value === "object";
  } else if (record.type === "thread-end") {
    const attempt = attempts.get(record.attemptId);
    if (
      !attempt ||
      attempt.threadId !== record.threadId ||
      attempt.pages === 0 ||
      !attempt.deliveries
    ) {
      throw new Error(`Incomplete thread end on line ${lineNumber}`);
    }
    if (attempt.revision !== record.contentRevision) {
      throw new Error(`Thread-end revision mismatch for thread ${record.threadId}`);
    }
    completedThreads.add(record.threadId);
  }
}

if (!manifest || !domains || !mailboxes) throw new Error("Backup header/configuration records are incomplete");
for (const attempt of attempts.values()) {
  if (!completedThreads.has(attempt.threadId)) {
    throw new Error(`No complete snapshot for thread ${attempt.threadId}`);
  }
}
console.log(`Backup verified: ${completedThreads.size} complete threads across ${lineNumber} records`);
