import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { Miniflare, convertV4MiniflareOptions, Response as MockResponse } from "miniflare";

let serial = 100000000000000000n;
const id = () => String(++serial);
const [guild, staff, app, panel, user, forum] = Array.from({ length: 6 }, id);
const member = { user: { id: user }, roles: [], permissions: "0" };
const operator = { ...member, roles: [staff] };
const pair = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
const publicKey = Buffer.from(await crypto.subtle.exportKey("raw", pair.publicKey)).toString("hex");
const command = (name, raw = "", actor = operator) => ({
  type: 2,
  member: actor,
  data: {
    name: "팀",
    options: [{ name, options: [{ name: "이름", value: raw }] }],
  },
});
const click = (message, team, action = "join") => ({
  type: 3,
  member,
  channel_id: panel,
  message: { id: message },
  data: { custom_id: "team:" + action + ":" + team },
});
async function until(check) {
  for (let n = 0; n < 200; n++) {
    if (await check()) return;
    await sleep(15);
  }
  assert.fail("비동기 작업 시간 초과: " + String(check));
}

async function fixture(t, intercept = () => undefined) {
  const roles = [{ id: staff, name: "운영진", permissions: "8" }];
  const channels = [
    { id: panel, name: "공지", type: 0 },
    { id: forum, name: "기존 포럼", type: 15 },
  ];
  const boards = new Map(),
    assigned = new Set(),
    feedback = [],
    calls = [];
  const faults = new Map();
  const json = (obj, status = 200) =>
    new MockResponse(JSON.stringify(obj), {
      status,
      headers: { "Content-Type": "application/json" },
    });
  const mf = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      scriptPath: ".wrangler/build/index.js",
      compatibilityDate: "2026-06-01",
      d1Databases: ["DB"],
      bindings: {
        DISCORD_PUBLIC_KEY: publicKey,
        DISCORD_APPLICATION_ID: app,
        DISCORD_BOT_TOKEN: "fake",
        GUILD_ID: guild,
        STAFF_ROLE_ID: staff,
        PANEL_CHANNEL_ID: panel,
      },
      async outboundService(req) {
        const url = new URL(req.url);
        assert.equal(url.origin, "https://discord.com");
        const path = url.pathname.replace(/^\/api\/v10/, "");
        const method = req.method;
        const body = JSON.parse((await req.text()) || "null");
        const call = { method, path, body, at: Date.now() };
        calls.push(call);
        if (path.startsWith("/webhooks/")) {
          assert.equal(req.headers.get("Authorization"), null);
          feedback.push(body.content);
          return json({});
        }
        assert.equal(req.headers.get("Authorization"), "Bot fake");
        const override = await intercept(call);
        if (override?.status)
          return MockResponse.json(override.body ?? {}, {
            status: override.status,
            headers: override.headers,
          });
        if (faults.has(body?.name)) {
          const status = faults.get(body.name);
          faults.delete(body.name);
          return json({ code: 50013, retry_after: 0.02 }, status);
        }
        for (const [kind, values] of [
          ["roles", roles],
          ["channels", channels],
        ]) {
          if (path !== "/guilds/" + guild + "/" + kind) continue;
          if (method === "GET") return json(values);
          if (method === "POST") {
            const record = { ...body, id: id() };
            values.push(record);
            return MockResponse.json(record, { status: 201, headers: override?.headers });
          }
        }
        const base = "/channels/" + panel + "/messages";
        if (path === base && method === "POST") {
          const mid = id();
          boards.set(mid, body);
          return json({ id: mid });
        }
        if (path.startsWith(base + "/") && method === "PATCH") {
          const mid = path.split("/").at(-1);
          if (!boards.has(mid)) return json({ code: 10008 }, 404);
          boards.set(mid, body);
          return json({ id: mid });
        }
        if (path.startsWith("/guilds/" + guild + "/members/" + user + "/roles/")) {
          const rid = path.split("/").at(-1);
          if (method === "PUT") assigned.add(rid);
          else if (method === "DELETE") assigned.delete(rid);
          else assert.fail("unexpected role operation");
          return new MockResponse(null, { status: 204 });
        }
        return json({ code: 400 }, 400);
      },
    }),
  );

  t.after(() => mf.dispose());
  const db = await mf.getD1Database("DB");
  const migration = readdirSync("migrations")
    .filter((name) => name.endsWith(".sql"))
    .sort()
    .map((name) => readFileSync("migrations/" + name, "utf8"))
    .join("\n");
  await db.batch(
    migration
      .split(";")
      .filter((s) => s.trim())
      .map((sql) => db.prepare(sql)),
  );
  const rows = async () => (await db.prepare("SELECT * FROM teams ORDER BY id").all()).results;
  const idle = async () => !(await db.prepare("SELECT * FROM leases").first());
  const settled = async () =>
    until(async () => (await idle()) && (await rows()).every((r) => r.error || r.slot !== null));
  const cron = async () => {
    const worker = await mf.getWorker();
    await worker.scheduled({ cron: "* * * * *" });
  };
  async function send(payload, { invalid = false, age = 0 } = {}) {
    const body = JSON.stringify({
      id: id(),
      application_id: app,
      token: "testing",
      guild_id: guild,
      ...payload,
    });
    const ts = String(Math.floor(Date.now() / 1000) - age);
    const sig = await crypto.subtle.sign("Ed25519", pair.privateKey, Buffer.from(ts + body));
    const res = await mf.dispatchFetch("https://local.test/interactions", {
      method: "POST",
      body: body + (invalid ? " " : ""),
      headers: {
        "X-Signature-Timestamp": ts,
        "X-Signature-Ed25519": Buffer.from(sig).toString("hex"),
      },
    });
    if (res.status !== 200) return res.status;
    return res.json();
  }
  const act = async (payload) => {
    const n = feedback.length;
    assert.deepEqual(await send(payload), { type: 5, data: { flags: 64 } });
    await until(() => feedback.length > n);
    return feedback.at(-1);
  };
  return {
    db,
    roles,
    channels,
    boards,
    assigned,
    feedback,
    calls,
    faults,
    rows,
    idle,
    settled,
    cron,
    send,
    act,
  };
}

export { fixture, until, click, command, id, member, guild, staff, app, forum };
