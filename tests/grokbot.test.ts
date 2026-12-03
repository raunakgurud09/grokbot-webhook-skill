// End-to-end tests: run the CLI as a subprocess against a local mock webhook,
// with GROKBOT_HOME pointed at a throwaway directory.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("../skills/grokbot-webhook/scripts/grokbot.ts", import.meta.url));
const KEY = "test-key-123";

type Result = { code: number | null; stdout: string; stderr: string };
type Received = { request_id: string; task: string; context: string; reply_command: string };

let server: http.Server;
let url: string;
let home: string;
const received: Received[] = [];

// Async on purpose: the mock server shares this process, so a sync spawn would deadlock.
function run(args: string[], stdin = ""): Promise<Result> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SCRIPT, ...args], {
      env: { ...process.env, GROKBOT_HOME: home, NODE_NO_WARNINGS: "1" },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d: Buffer) => (stdout += d.toString()));
    child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout: stdout.trim(), stderr: stderr.trim() }));
    child.stdin.end(stdin);
  });
}

const configure = (authLine: string, target = url): Promise<Result> => run(["setup"], `${target}\n${authLine}\n`);

before(async () => {
  server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk: Buffer) => (body += chunk.toString()));
    req.on("end", () => {
      if (req.headers.authorization !== `Bearer ${KEY}`) {
        res.writeHead(401).end("unauthorized");
        return;
      }
      received.push(JSON.parse(body) as Received);
      res.writeHead(200).end("ok");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/hook`;
});

after(() => server.close());

beforeEach(() => {
  home = fs.mkdtempSync(join(tmpdir(), "grokbot-test-"));
  received.length = 0;
});

test("status reports an unconfigured install", async () => {
  const res = await run(["status"]);
  assert.equal(res.code, 0);
  assert.match(res.stdout, /^Config: not set/);
});

test("send refuses to run before setup", async () => {
  const res = await run(["send", "--task", "x"]);
  assert.equal(res.code, 1);
  assert.match(res.stderr, /Not configured/);
});

test("setup stores a private config and accepts a bare key", async () => {
  const res = await configure(KEY);
  assert.equal(res.code, 0);
  const file = join(home, "config.json");
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), {
    url,
    header: "Authorization",
    key: `Bearer ${KEY}`,
  });
});

test("setup keeps a custom header as given", async () => {
  await configure("X-Api-Key: abc");
  const config = JSON.parse(fs.readFileSync(join(home, "config.json"), "utf8")) as { header: string; key: string };
  assert.deepEqual([config.header, config.key], ["X-Api-Key", "abc"]);
});

test("setup rejects a non-http URL", async () => {
  const res = await configure(KEY, "not-a-url");
  assert.equal(res.code, 1);
  assert.equal(fs.existsSync(join(home, "config.json")), false);
});

test("send, reply and wait round-trip an answer", async () => {
  await configure(`Authorization: Bearer ${KEY}`);
  const sent = await run(["send", "--task", "Reply with one word: pong", "--context", "plain"]);
  assert.equal(sent.code, 0);
  const rid = sent.stdout;
  assert.match(rid, /^[0-9a-f]{32}$/);

  const body = received[0];
  assert.ok(body);
  assert.equal(body.request_id, rid);
  assert.equal(body.task, "Reply with one word: pong");
  assert.equal(body.context, "plain");
  assert.ok(body.reply_command.endsWith(` reply ${rid}`));

  assert.match((await run(["status"])).stdout, new RegExp(`${rid}  waiting`));

  const replied = await run(["reply", rid], "pong\n");
  assert.equal(replied.code, 0);

  const waited = await run(["wait", rid, "--timeout", "5"]);
  assert.equal(waited.code, 0);
  assert.equal(waited.stdout, "pong");
  assert.doesNotMatch((await run(["status"])).stdout, new RegExp(rid));
});

test("wait times out without telling the agent to resend", async () => {
  await configure(KEY);
  const rid = (await run(["send", "--task", "slow"])).stdout;
  const res = await run(["wait", rid, "--timeout", "0.2"]);
  assert.equal(res.code, 1);
  assert.match(res.stderr, /Timed out.*Do not resend/);
  assert.ok(fs.existsSync(join(home, "pending", rid)), "request stays pending so a later wait can succeed");
});

test("a rejected key gives a setup hint and leaves nothing pending", async () => {
  await configure("Authorization: Bearer wrong-key");
  const res = await run(["send", "--task", "x"]);
  assert.equal(res.code, 1);
  assert.match(res.stderr, /HTTP 401.*run setup again/);
  assert.deepEqual(fs.readdirSync(join(home, "pending")), []);
});

test("a network failure never prints the key", async () => {
  await configure(KEY, "http://127.0.0.1:1/hook");
  const res = await run(["send", "--task", "x"]);
  assert.equal(res.code, 1);
  assert.match(res.stderr, /^Send failed/);
  assert.doesNotMatch(res.stderr + res.stdout, new RegExp(KEY));
});

test("reply rejects a request_id that was never sent", async () => {
  await configure(KEY);
  for (const rid of ["deadbeefdeadbeefdeadbeefdeadbeef", "../../etc/passwd"]) {
    const res = await run(["reply", rid], "injected");
    assert.equal(res.code, 1);
    assert.match(res.stderr, /Unknown request_id/);
  }
  assert.deepEqual(fs.readdirSync(join(home, "replies")), []);
});
