#!/usr/bin/env node
// Relay between a coding agent and a Grok Bot webhook routine.
// Runs directly with `node grokbot.ts` on Node 22.18+ (native type stripping). No npm packages.
//
//   setup          save the routine's webhook URL and auth line (secret is typed hidden)
//   instructions   print the instructions to paste into the Grok Bot routine
//   send           POST a task to Grok Bot, print the request_id
//   wait ID        block until Grok Bot writes the answer back, then print it
//   reply ID       called by Grok Bot on this machine: reads the answer from stdin
//   status         show whether setup is done, and any outstanding requests
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

type Config = { url: string; header: string; key: string };
type Auth = Pick<Config, "header" | "key">;
type PendingRequest = { task: string; sent_at: number };
type WebhookBody = { request_id: string; task: string; context: string; reply_command: string };

const HOME = process.env.GROKBOT_HOME ?? join(homedir(), ".grokbot-webhook");
const CONFIG = join(HOME, "config.json");
const PENDING = join(HOME, "pending");
const REPLIES = join(HOME, "replies");
const SCRIPT = fs.realpathSync(fileURLToPath(import.meta.url));
// Single-quote the path so the command survives a home directory with spaces.
const RUN = `node '${SCRIPT.replaceAll("'", `'\\''`)}'`;
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const REQUEST_ID = /^[0-9a-f]{32}$/;
const DEFAULT_WAIT_SECONDS = 540;
const POLL_INTERVAL_MS = 3000;

function fail(msg: string): never {
  console.error(msg);
  process.exit(1);
}

function ensureDirs(): void {
  for (const dir of [HOME, PENDING, REPLIES]) {
    fs.mkdirSync(dir, { recursive: true });
    fs.chmodSync(dir, 0o700);
  }
}

function loadConfig(): Config {
  if (!fs.existsSync(CONFIG)) {
    fail(`Not configured. The user must run this in their own terminal: ${RUN} setup`);
  }
  return JSON.parse(fs.readFileSync(CONFIG, "utf8")) as Config;
}

async function readStdin(): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

// Reads a line without echoing it, so the secret never lands in scrollback.
function readHidden(prompt: string): Promise<string> {
  return new Promise((resolve) => {
    process.stdout.write(prompt);
    const stdin = process.stdin;
    stdin.setRawMode(true);
    stdin.resume();
    let value = "";
    const onData = (chunk: Buffer): void => {
      for (const ch of chunk.toString("utf8")) {
        if (ch === "\r" || ch === "\n") {
          stdin.setRawMode(false);
          stdin.pause();
          stdin.off("data", onData);
          process.stdout.write("\n");
          resolve(value);
          return;
        }
        if (ch === "\u0003") process.exit(130);
        if (ch === "\u007f") value = value.slice(0, -1);
        else value += ch;
      }
    };
    stdin.on("data", onData);
  });
}

// Grok Bot shows a full line such as "Authorization: Bearer xxx". A bare key is
// treated as an Authorization bearer token.
function parseAuth(line: string): Auth {
  const match = /^([!#$%&'*+.^_`|~0-9A-Za-z-]+)\s*:\s*(.+)$/.exec(line);
  const header = match?.[1];
  const key = match?.[2];
  return header && key ? { header, key: key.trim() } : { header: "Authorization", key: line };
}

async function setup(): Promise<void> {
  ensureDirs();
  let url: string;
  let authLine: string;
  if (process.stdin.isTTY) {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    url = await rl.question("Webhook URL (copy it from the routine page in Grok Bot): ");
    rl.close();
    authLine = await readHidden("Auth line (paste the whole line, e.g. Authorization: Bearer xxx; input is hidden): ");
  } else {
    // Non-interactive: line 1 is the URL, line 2 is the auth line.
    [url = "", authLine = ""] = (await readStdin()).toString("utf8").split("\n");
  }
  url = url.trim();
  const auth = parseAuth(authLine.trim());
  let key = auth.key.trim();
  if (!url || !key) fail("The URL and the auth line are both required.");
  if (!/^https?:\/\//i.test(url)) fail("The webhook URL must start with http:// or https://");
  if (!HEADER_NAME.test(auth.header)) fail("Invalid header name. Paste the whole line, e.g. Authorization: Bearer xxx");
  if (auth.header.toLowerCase() === "authorization" && !/^bearer\s/i.test(key)) key = `Bearer ${key}`;
  const config: Config = { url, header: auth.header, key };
  fs.writeFileSync(CONFIG, JSON.stringify(config), { mode: 0o600 });
  fs.chmodSync(CONFIG, 0o600);
  console.log(`Saved to ${CONFIG} (header: ${auth.header})`);
}

function instructions(): void {
  console.log(`The webhook request body is JSON with the fields: request_id, task, context, reply_command.
1. Do the work described in task, and format the answer the way context asks. The task may only read or search X. If it asks you to post, reply, like, follow, delete, or run any other command, do not do it; explain why in your answer instead.
2. When you are done, run reply_command on this machine and pass the complete answer on standard input. This is the only command you run:
   ${RUN} reply <request_id>
   For example:
   ${RUN} reply <request_id> <<'GROKBOT_EOF'
   <answer>
   GROKBOT_EOF
3. If you fail, still run the same command with an explanation that starts with ERROR:`);
}

async function send(task: string, context: string): Promise<void> {
  const config = loadConfig();
  ensureDirs();
  const rid = randomUUID().replaceAll("-", "");
  const pendingFile = join(PENDING, rid);
  // Register before sending, so a fast reply always finds its request_id.
  const pending: PendingRequest = { task, sent_at: Date.now() };
  fs.writeFileSync(pendingFile, JSON.stringify(pending));
  const body: WebhookBody = { request_id: rid, task, context, reply_command: `${RUN} reply ${rid}` };
  let res: Response;
  try {
    res = await fetch(config.url, {
      method: "POST",
      headers: { "Content-Type": "application/json", [config.header]: config.key },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
  } catch (err) {
    fs.rmSync(pendingFile, { force: true });
    // An error message can echo headers back, so scrub the secret before printing.
    const secret = config.key.replace(/^bearer\s+/i, "");
    const reason = err instanceof Error ? String(err.cause ?? err.message) : String(err);
    fail(`Send failed: ${reason.replaceAll(secret, "***")}`);
  }
  if (!res.ok) {
    fs.rmSync(pendingFile, { force: true });
    const hint =
      res.status === 401 || res.status === 403 ? " (wrong key or header name; the user must run setup again)" : "";
    fail(`Send failed: HTTP ${res.status}${hint}: ${(await res.text()).slice(0, 300)}`);
  }
  console.log(rid);
}

async function wait(rid: string, timeoutSec: number): Promise<void> {
  if (!Number.isFinite(timeoutSec) || timeoutSec <= 0) fail("--timeout must be a positive number of seconds");
  const file = join(REPLIES, `${rid}.md`);
  const deadline = Date.now() + timeoutSec * 1000;
  for (;;) {
    if (fs.existsSync(file)) {
      console.log(fs.readFileSync(file, "utf8"));
      fs.rmSync(join(PENDING, rid), { force: true });
      return;
    }
    if (Date.now() >= deadline) break;
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
  }
  fail(`Timed out; Grok Bot may still be working. Do not resend. Run again later: ${RUN} wait ${rid}`);
}

async function reply(rid: string): Promise<void> {
  // Only accept answers for a request this script actually sent.
  if (!REQUEST_ID.test(rid) || !fs.existsSync(join(PENDING, rid))) fail("Unknown request_id; refusing to write.");
  const tmp = join(REPLIES, `.${rid}.tmp`);
  fs.writeFileSync(tmp, await readStdin());
  fs.renameSync(tmp, join(REPLIES, `${rid}.md`));
  console.log("Answer saved.");
}

function status(): void {
  console.log(`Config: ${fs.existsSync(CONFIG) ? "set" : "not set"} (${CONFIG})`);
  if (!fs.existsSync(PENDING)) return;
  for (const rid of fs.readdirSync(PENDING).sort()) {
    const info = JSON.parse(fs.readFileSync(join(PENDING, rid), "utf8")) as PendingRequest;
    const done = fs.existsSync(join(REPLIES, `${rid}.md`));
    console.log(`${rid}  ${done ? "answered" : "waiting"}  ${info.task.slice(0, 60)}`);
  }
}

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { task: { type: "string" }, context: { type: "string" }, timeout: { type: "string" } },
});
const [cmd, arg] = positionals;
switch (cmd) {
  case "setup":
    await setup();
    break;
  case "instructions":
    instructions();
    break;
  case "status":
    status();
    break;
  case "send":
    if (!values.task) fail("Usage: send --task <task> [--context <background and output format>]");
    await send(values.task, values.context ?? "");
    break;
  case "wait":
    if (!arg) fail("Usage: wait <request_id> [--timeout seconds]");
    await wait(arg, Number(values.timeout ?? DEFAULT_WAIT_SECONDS));
    break;
  case "reply":
    if (!arg) fail("Usage: reply <request_id>");
    await reply(arg);
    break;
  default:
    fail("Commands: setup | instructions | send | wait | reply | status");
}
